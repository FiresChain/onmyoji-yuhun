import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, disposePinia, setActivePinia, type Pinia } from "pinia";
import { createHash } from "node:crypto";
import { YuhunWorkflow, filterShareFromDraft, type TeamCalculationReportDTO, type YuhunFilterShare } from "../../src/browser.js";
import { createBuiltinPresetRules } from "../../src/builtin-preset.js";
import { defaultRetentionStrategies } from "../../src/retention-strategies.js";
import type { YuhunFilterDraftGroup } from "../../src/types.js";
import type { StoredWorkbenchSessionV1, WorkbenchSessionV1 } from "./persistence.js";
import { useWorkbenchStore } from "./store.js";
import { exportPlanFile, parsePlanFile, type SavedPlan } from "./plan-library.js";

const persistence = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn(), plans: vi.fn(), putPlan: vi.fn(), deletePlan: vi.fn() }));
const api = vi.hoisted(() => ({ decode: vi.fn(), encode: vi.fn() }));
vi.mock("./persistence.js", async importOriginal => ({
  ...await importOriginal<typeof import("./persistence.js")>(),
  loadWorkbenchSession: persistence.load,
  saveWorkbenchSession: persistence.save,
  loadSavedPlans: persistence.plans,
  persistSavedPlan: persistence.putPlan,
  deleteSavedPlan: persistence.deletePlan
}));
vi.mock("./onmyoji-api.js", async importOriginal => ({
  ...await importOriginal<typeof import("./onmyoji-api.js")>(),
  decodeYuhunCode: api.decode,
  encodeYuhunDraft: api.encode
}));
// Keep real analysis and preview behavior, replacing only the Worker transport.
vi.mock("./worker/client.js", async importOriginal => {
  const actual = await importOriginal<typeof import("./worker/client.js")>();
  const { YuhunWorkflow } = await import("../../src/browser.js");
  return { ...actual, WorkflowClient: class {
    workflow = new YuhunWorkflow();
    importSnapshot(buffer: ArrayBuffer) { return this.workflow.importSnapshot(JSON.parse(new TextDecoder().decode(buffer)), createHash("sha256").update(new Uint8Array(buffer)).digest("hex")); }
    analyze = (...args: Parameters<YuhunWorkflow["analyze"]>) => this.workflow.analyze(...args);
    queryInventory = (...args: Parameters<YuhunWorkflow["queryInventory"]>) => this.workflow.queryInventory(...args);
    queryYuhunDetails = (...args: Parameters<YuhunWorkflow["queryYuhunDetails"]>) => this.workflow.queryYuhunDetails(...args);
    queryDecisions = (...args: Parameters<YuhunWorkflow["queryDecisions"]>) => this.workflow.queryDecisions(...args);
    queryYuhunDecisions = (...args: Parameters<YuhunWorkflow["queryYuhunDecisions"]>) => this.workflow.queryYuhunDecisions(...args);
    queryYuhunDecisionFacets = () => this.workflow.queryYuhunDecisionFacets();
    generatePlan = (...args: Parameters<YuhunWorkflow["generatePlan"]>) => this.workflow.generatePlan(...args);
    buildImportChecklist = () => this.workflow.buildImportChecklist();
    getGateState = () => this.workflow.getGateState();
    resetTeamCalculations() {}
    comparePlans = (...args: Parameters<YuhunWorkflow["comparePlans"]>) => this.workflow.comparePlans(...args);
  } };
});

const headerHex = "12".repeat(16);
const policy = { id: "test", confirmed: true, protectedSuitIds: [], retainInitialCountsBelowFour: false, retainedMainStats: [], retainedIntrinsicStats: [], fourLineSubStatCombinations: [] };
let saved: StoredWorkbenchSessionV1;
let savedLibrary: SavedPlan[];
let pinia: Pinia;
function newStore() {
  if (pinia) disposePinia(pinia);
  vi.clearAllTimers();
  pinia = createPinia();
  setActivePinia(pinia);
  return useWorkbenchStore();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  savedLibrary = [];
  persistence.plans.mockImplementation(async () => structuredClone(savedLibrary));
  persistence.putPlan.mockImplementation(async (plan: SavedPlan) => { savedLibrary = [...savedLibrary.filter(entry => entry.id !== plan.id), structuredClone(plan)]; });
  persistence.deletePlan.mockImplementation(async (id: string) => { savedLibrary = savedLibrary.filter(entry => entry.id !== id); });
  const json = { version: "test", timestamp: "test", data: { hero_equips: [{ id: "synthetic", equip_id: 1, suit_id: 300010, pos: 1, quality: 6, level: 0, born: 0, lock: false, garbage: false, base_attr: { type: "HpRate", value: .1 }, attrs: [], random_attrs: [], random_attr_rates: [], single_attrs: [] }] } };
  const original = json.data.hero_equips[0]!;
  json.data.hero_equips = [
    ...Array.from({ length: 501 }, (_, i) => ({ ...original, id: `drop-${i}` })),
    ...Array.from({ length: 5499 }, (_, i) => ({ ...original, id: `locked-${i}`, lock: true, level: 3 }))
  ];
  const snapshotBuffer = new TextEncoder().encode(JSON.stringify(json)).buffer;
  const workflow = new YuhunWorkflow();
  const snapshotSummary = workflow.importSnapshot(json, createHash("sha256").update(new Uint8Array(snapshotBuffer)).digest("hex"));
  const analysis = workflow.analyze({ templateIds: [], riskTier: "tier1", defaultDisposition: "discard" });
  saved = { snapshotBuffer, session: {
    schemaVersion: 1, kind: "onmyoji-yuhun-workbench-session", containsAccountDerivedData: true, doNotCommit: true,
    savedAt: "test", snapshotSha256: snapshotSummary.sha256, snapshotSummary,
    settings: { templateIds: [], riskTier: "tier1", defaultDisposition: "discard", budgetPerTenThousand: 1, staticPolicy: policy, existingFilterCode: "" },
    teamTargets: [], presetRules: [], inventory: null, analysis, decisions: null, teamCalculations: [],
    plan: null, simulation: null, checklist: null, actuals: {}, gateState: {}, viewState: null
  } };
  persistence.load.mockImplementation(async () => structuredClone(saved));
  persistence.save.mockImplementation(async (session: WorkbenchSessionV1) => { saved = { ...saved, session: structuredClone(session) }; });
  const shares = new Map<string, YuhunFilterShare>([["source", filterShareFromDraft({ headerHex, planKind: "discard", groups: [] })]]);
  api.decode.mockImplementation(async (code: string) => shares.get(code));
  api.encode.mockImplementation(async draft => {
    const share = filterShareFromDraft({ ...draft, headerHex: draft.id ?? draft.headerHex ?? headerHex });
    const yuhunCode = `synthetic-${shares.size}`;
    shares.set(yuhunCode, share);
    return { yuhunCode, share };
  });
});
afterEach(() => { disposePinia(pinia); vi.clearAllTimers(); vi.useRealTimers(); });

function legacyEquippedReport() {
  const json = JSON.parse(new TextDecoder().decode(saved.snapshotBuffer));
  for (let index = 0; index < 12; index++) {
    const item = json.data.hero_equips[index];
    item.pos = index % 6;
    item.level = 15;
    item.base_attr = { type: "Attack", value: 486 };
    item.attrs = item.random_attrs = [{ type: "Speed", value: 3 + index }, { type: "CritRate", value: .1 }];
  }
  const snapshotBuffer = new TextEncoder().encode(JSON.stringify(json)).buffer;
  const workflow = new YuhunWorkflow();
  const snapshotSummary = workflow.importSnapshot(json, createHash("sha256").update(new Uint8Array(snapshotBuffer)).digest("hex"));
  // Inventory order differs from equipment order. Both shikigami use pieces
  // with identical suit/slot metadata but different substats.
  const reservedYuhunIds = Array.from({ length: 12 }, (_, index) => `drop-${(index + 6) % 12}`);
  const details = new Map(workflow.queryYuhunDetails(reservedYuhunIds).map(item => [item.yuhunId, item]));
  const expected = reservedYuhunIds.map(id => details.get(id)!);
  const pieces = expected.map(({ yuhunId, mainValue, subStats, intrinsicStats, ...piece }) => piece);
  const report: TeamCalculationReportDTO = {
    id: "legacy", label: "旧计算结果", scope: "ordered-dynamic-bounds", successfulCount: 2, unsupportedCount: 0, reservedYuhunIds,
    entities: [0, 1, 2].map(entityIndex => ({
      entityIndex, shikigamiId: 591, shikigamiName: "雪御前", metricId: 1, metricName: "伤害输出",
      status: entityIndex === 1 ? "no-match" : "success", message: "", score: entityIndex === 1 ? null : 20478.02, panel: null,
      pieces: entityIndex === 1 ? [] : pieces.slice(entityIndex === 0 ? 0 : 6, entityIndex === 0 ? 6 : 12),
      exact: false, candidateCount: 12, candidateCombinations: 64, evaluatedCombinations: 64, constraints: [], targetScoreRaw: null
    }))
  };
  saved = { snapshotBuffer, session: { ...saved.session, snapshotSummary, snapshotSha256: snapshotSummary.sha256, teamCalculations: [report] } };
  return { report, expected };
}

describe("equipped yuhun session compatibility", () => {
  it("restores pre-ID equipment stats in reservation order without changing calculation results", async () => {
    const { report, expected } = legacyEquippedReport();
    const store = newStore();
    await store.restoreLocalSession();
    expect(store.error).toBeNull();
    expect(store.teamCalculations[0]?.entities.flatMap(entity => entity.pieces)).toEqual(expected);
    expect(store.teamCalculations[0]?.entities.map(({ pieces, ...entity }) => entity)).toEqual(report.entities.map(({ pieces, ...entity }) => entity));
    expect(report.entities[0]?.pieces[0]?.mainValue).toBeUndefined();
  });

  it("fills missing substats when an existing piece already has its ID and main value", async () => {
    const { report, expected } = legacyEquippedReport();
    saved = { ...saved, session: { ...saved.session, teamCalculations: [{ ...report, reservedYuhunIds: [], entities: report.entities.map(entity => ({
      ...entity,
      pieces: entity.pieces.map(piece => {
        const detail = expected[(entity.entityIndex === 0 ? 0 : 6) + piece.position - 1]!;
        return { ...piece, yuhunId: detail.yuhunId, mainValue: detail.mainValue };
      })
    })) }] } };
    const store = newStore();
    await store.restoreLocalSession();
    expect(store.error).toBeNull();
    expect(store.teamCalculations[0]?.entities.flatMap(entity => entity.pieces)).toEqual(expected);
  });

  it("does not guess equipment from same-suit inventory when the reservation mapping is incomplete", async () => {
    const { report } = legacyEquippedReport();
    const incomplete = { ...report, reservedYuhunIds: report.reservedYuhunIds!.slice(1) };
    saved = { ...saved, session: { ...saved.session, teamCalculations: [incomplete] } };
    const store = newStore();
    await store.restoreLocalSession();
    expect(store.error).toBeNull();
    expect(store.teamCalculations).toEqual([incomplete]);
  });
});

describe("dual-code session persistence", () => {
  it("saves both imported codes as one plan and compares their combined discard and rescue behavior", async () => {
    const json = JSON.parse(new TextDecoder().decode(saved.snapshotBuffer));
    for (const item of json.data.hero_equips.slice(0, 100)) item.garbage = true;
    for (const item of json.data.hero_equips.slice(0, 200)) item.level = 15;
    const snapshotBuffer = new TextEncoder().encode(JSON.stringify(json)).buffer;
    const snapshotSummary = new YuhunWorkflow().importSnapshot(json, createHash("sha256").update(new Uint8Array(snapshotBuffer)).digest("hex"));
    saved = { snapshotBuffer, session: { ...saved.session, snapshotSummary, snapshotSha256: snapshotSummary.sha256, analysis: null } };
    const store = newStore();
    await store.restoreLocalSession();
    const unchanged = await store.importSavedPlan({ name: "原始状态", discardCode: null, rescueCode: null }, true);
    api.decode.mockResolvedValueOnce(filterShareFromDraft({ headerHex, planKind: "discard", groups: [{ name: "六星", criteria: { stars: [6] } }] }));
    api.decode.mockResolvedValueOnce(filterShareFromDraft({ headerHex, planKind: "enhance", groups: [{ name: "满级", criteria: { levelRanges: ["15"] } }] }));
    const imported = await store.importSavedPlan({ name: "双码方案", discardCode: " discard\n", rescueCode: " rescue\n" });
    expect(imported.discardCode).toBe("discard");
    expect(imported.rescueCode).toBe("rescue");
    store.comparisonBaseId = unchanged.id;
    store.comparisonNextId = imported.id;
    const result = await store.compareSavedPlans({});
    expect(result.total).toBe(401);
    expect(result.counts["extra-discard"]).toBe(301);
    expect(result.counts["extra-retain"]).toBe(100);
    expect(result.rows.every(row => !row.locked)).toBe(true);
    expect(api.decode).toHaveBeenCalledTimes(2);
    const restored = newStore();
    await restored.loadPlanLibrary();
    expect(restored.savedPlans).toHaveLength(2);
    expect(restored.savedPlans.find(plan => plan.id === imported.id)).toEqual(imported);
  });
  it("does not save either code when the imported pair has mismatched user IDs", async () => {
    const store = newStore();
    api.decode.mockResolvedValueOnce(filterShareFromDraft({ headerHex, planKind: "discard", groups: [{ name: "六星", criteria: { stars: [6] } }] }));
    api.decode.mockResolvedValueOnce(filterShareFromDraft({ headerHex: "34".repeat(16), planKind: "enhance", groups: [{ name: "满级", criteria: { levelRanges: ["15"] } }] }));
    await expect(store.importSavedPlan({ name: "无效组合", discardCode: "discard", rescueCode: "rescue" })).rejects.toThrow("用户 ID 不一致");
    expect(persistence.putPlan).not.toHaveBeenCalled();
    expect(store.savedPlans).toEqual([]);
    expect(savedLibrary).toEqual([]);
    expect(store.planLibraryBusy).toBe(false);
  });
  it("saves plans independently, imports exported codes, compares, renames and deletes", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    await store.generatePlan();
    const entry = await store.saveCurrentPlan("基准");
    const file = parsePlanFile(exportPlanFile(entry));
    const imported = await store.importSavedPlan(file);
    expect(imported.criteria).toEqual(entry.criteria);
    const result = await store.compareSavedPlans({});
    expect(result.total).toBe(0);
    expect(result.counts["both-discard"]).toBe(501);
    expect(result.counts["both-retain"]).toBe(5499);
    store.setDesiredFreeSlots(0);
    expect(store.plan).toBeNull();
    await store.generatePlan();
    const empty = await store.saveCurrentPlan("全部保留");
    expect(empty.criteria.discard).toEqual([]);
    const diff = await store.compareSavedPlans({});
    expect(diff.counts["extra-retain"]).toBe(501);
    await store.renameSavedPlan(entry.id, "原方案");
    const restored = newStore();
    await restored.restoreLocalSession();
    await restored.loadPlanLibrary();
    expect(restored.savedPlans).toHaveLength(3);
    expect(restored.savedPlans.find(plan => plan.id === entry.id)?.name).toBe("原方案");
    restored.comparisonBaseId = entry.id;
    restored.comparisonNextId = imported.id;
    await restored.removeSavedPlan(imported.id);
    expect(restored.comparisonBaseId).toBe(entry.id);
    expect(restored.comparisonNextId).toBe("");
    expect(savedLibrary).toHaveLength(2);
  });
  it("keeps the library unchanged when storage or imported code validation fails", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    await store.generatePlan();
    persistence.putPlan.mockRejectedValueOnce(new Error("存储失败"));
    await expect(store.saveCurrentPlan("未保存")).rejects.toThrow("存储失败");
    expect(store.savedPlans).toEqual([]);
    expect(store.planLibraryBusy).toBe(false);
    const wrong = filterShareFromDraft({ headerHex, planKind: "enhance", groups: [{ name: "test", criteria: {} }] });
    api.decode.mockResolvedValueOnce(wrong);
    await expect(store.importSavedPlan({ name: "类型错误", discardCode: "bad", rescueCode: null })).rejects.toThrow("类型不正确");
    expect(store.savedPlans).toEqual([]);
    expect(() => parsePlanFile({ schemaVersion: 2, kind: "onmyoji-yuhun-plan" })).toThrow("格式无效");
  });
  it("saves the imported user ID across stores and sends it to the encoder", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    await store.generatePlan();
    const analysis = store.analysis;
    await store.importYuhunUserId("source");
    expect(store.yuhunUserId).toBe(headerHex);
    expect(store.analysis).toBe(analysis);
    expect(store.plan).toBeNull();
    expect(saved.session.plan).toBeNull();
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.yuhunUserId).toBe(headerHex);
    await restored.generatePlan();
    expect(restored.error).toBeNull();
    expect(api.encode.mock.lastCall?.[0].id).toBe(headerHex);
    expect(restored.copyAllowed).toBe(true);
    api.encode.mockImplementationOnce(async draft => ({
      yuhunCode: "wrong-id", share: filterShareFromDraft({ ...draft, headerHex: "34".repeat(16) })
    }));
    await restored.generatePlan();
    expect(restored.error?.message).toContain("ID 与设置不一致");
    expect(restored.copyAllowed).toBe(false);
  });
  it("rejects an invalid ID without replacing the saved ID or completed plan", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    await store.importYuhunUserId("source");
    await store.generatePlan();
    const plan = store.plan;
    api.decode.mockResolvedValueOnce({ headerHex: "invalid" });
    await expect(store.importYuhunUserId("invalid-code")).rejects.toThrow("有效");
    expect(store.yuhunUserId).toBe(headerHex);
    expect(store.plan).toBe(plan);
    expect(store.busy).toBeNull();
  });
  it("preserves manual view preferences and resets to all scenes and smart selection", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    const catalog = [{ id: "custom-d", label: "domain", categories: [{ id: "custom-c", label: "category", scenes: [{ id: "custom-s1", label: "one" }, { id: "custom-s2", label: "two" }] }] }];
    store.setTargetViewState(catalog, [], "custom-s1", catalog, "manual", 2);
    await vi.advanceTimersByTimeAsync(150);
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.targetViewState?.selectedSceneIds).toEqual([]);
    expect(restored.targetViewState?.teamSelectionMode).toBe("manual");
    expect(restored.targetViewState?.smartDifficultyDecreaseCount).toBe(2);
    restored.targetCatalog = catalog;
    await restored.generatePlan();
    restored.resetTeamCalculations();
    expect(restored.analysis).toBeNull();
    expect(restored.plan).toBeNull();
    expect(restored.targetViewState?.selectedSceneIds).toEqual(["custom-s1", "custom-s2"]);
    expect(restored.targetViewState?.teamSelectionMode).toBe("smart");
    expect(restored.targetViewState?.smartDifficultyDecreaseCount).toBe("auto");
  });
  it("defaults to 500, persists the capacity target and clears only the generated plan on changes", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    expect(store.desiredFreeSlots).toBe(500);
    expect(store.desiredFreeSlotsMaximum).toBe(500);
    expect(store.requiredReleaseForTarget).toBe(500);
    await store.generatePlan();
    const analysis = store.analysis;
    store.actuals = { "discard-normal:0": "501" };
    store.setDesiredFreeSlots(300);
    expect(store.analysis).toBe(analysis);
    expect(store.plan).toBeNull();
    expect(store.actuals).toEqual({});
    expect(store.copyAllowed).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(saved.session.settings.desiredFreeSlots).toBe(300);
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.desiredFreeSlots).toBe(300);
    restored.setDesiredFreeSlots(2000);
    expect(restored.desiredFreeSlots).toBe(500);
    restored.setDesiredFreeSlots(0);
    await restored.generatePlan();
    expect(restored.plan?.desiredFreeSlotsReached).toBe(true);
    expect(restored.plan?.discardCode).toBeNull();
  });
  it("optimizes the future reserve through encoding and restores the same verified plan", async () => {
    const json = JSON.parse(new TextDecoder().decode(saved.snapshotBuffer));
    const original = json.data.hero_equips[0];
    json.data.hero_equips = Array.from({ length: 6_000 }, (_, index) => ({
      ...original, id: String(index), pos: index % 3,
      base_attr: { type: ["Attack", "HpRate", "Defense"][index % 3], value: 1 },
      level: index < 900 ? 0 : 3, lock: index >= 900
    }));
    const snapshotBuffer = new TextEncoder().encode(JSON.stringify(json)).buffer;
    const sha = createHash("sha256").update(new Uint8Array(snapshotBuffer)).digest("hex");
    const snapshotSummary = new YuhunWorkflow().importSnapshot(json, sha);
    saved = { snapshotBuffer, session: { ...saved.session, snapshotSha256: sha, snapshotSummary } };
    const store = newStore();
    await store.restoreLocalSession();
    store.setDesiredFreeSlots(200);
    await store.generatePlan();
    const baseline = store.plan!.capacityForecast!;
    expect(baseline.firstFullDrops).toBe(300);
    await store.generatePlan(500);
    expect(store.error).toBeNull();
    expect(store.plan?.longTermGoal).toMatchObject({ plannedDrops: 500, reached: true, reserve: 200, previousPlan: "none", baselineFreeSlots: 300 });
    expect(store.plan?.capacityForecast?.reserveLossDrops?.p10).toBeGreaterThan(500);
    expect(store.plan?.desiredFreeSlots).toBe(200);
    expect(store.plan?.retentionImpact?.affectedItems).toEqual([]);
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.plan?.capacityForecast).toEqual(store.plan?.capacityForecast);
    expect(restored.plan?.longTermGoal).toEqual(store.plan?.longTermGoal);
    await restored.generatePlan();
    expect(restored.plan?.capacityForecast).toEqual(baseline);
    expect(restored.plan?.longTermGoal).toBeUndefined();
  });
  it("replays the previous codes after a same-account refresh and separates other accounts", async () => {
    const json = JSON.parse(new TextDecoder().decode(saved.snapshotBuffer));
    json.data.player = { id: 42, server_id: 7 };
    const bytes = () => new TextEncoder().encode(JSON.stringify(json)).buffer;
    const sha = createHash("sha256").update(new Uint8Array(bytes())).digest("hex");
    const snapshotSummary = new YuhunWorkflow().importSnapshot(json, sha);
    saved = { snapshotBuffer: bytes(), session: { ...saved.session, snapshotSha256: sha, snapshotSummary } };
    const store = newStore();
    await store.restoreLocalSession();
    store.setDesiredFreeSlots(300);
    store.setRetainedImpactPercent(1);
    await store.generatePlan(100, 200, 5);
    const first = store.plan;
    expect(first?.discardCode).toBeTruthy();
    expect(first?.longTermGoal?.reached).toBe(true);
    expect(first?.retentionImpact?.affectedItems).toEqual([]);
    const restored = newStore();
    await restored.restoreLocalSession();
    const file = () => ({ arrayBuffer: async () => bytes() }) as File;
    json.data.hero_equips.push({ ...json.data.hero_equips[0], id: "later-drop" });
    await restored.importSnapshot(file());
    expect(restored.plan).toBeNull();
    expect(restored.previousLongTerm?.horizon).toBe(100);
    expect(restored.desiredFreeSlots).toBe(300);
    expect(restored.retainedImpactPercent).toBe(1);
    await restored.runAnalysis();
    api.encode.mockClear();
    await restored.generatePlan(100, 200, 5);
    expect(restored.error).toBeNull();
    expect(restored.plan?.longTermGoal?.previousPlan).toBe("reused");
    expect(restored.plan?.discardCode).toBe(first?.discardCode);
    expect(restored.plan?.capacityForecast?.sourceSampleSize).toBe(first!.capacityForecast!.sourceSampleSize + 1);
    expect(api.encode).not.toHaveBeenCalled();
    expect(api.decode).toHaveBeenCalledWith(first!.discardCode);
    json.data.player.server_id = 8;
    await restored.importSnapshot(file());
    expect(restored.previousLongTerm).toBeUndefined();
    expect(restored.retainedImpactPercent).toBe(0);
  });
  function savedReviewShares(id = headerHex, risky = false): void {
    const groups: YuhunFilterDraftGroup[] = [
      { name: "库中原弃置", criteria: { types: ["招财猫"], positions: [2], stars: [6], levelRanges: ["0-2"], mainStats: ["hpPercent"], subStatCounts: ["lessThan2"], subStats: [{ stat: "speed", requirement: "exclude" }] } }
    ];
    if (risky) groups.push({ name: "误伤速度", criteria: { types: ["针女"], stars: [6], levelRanges: ["0-2"], subStats: [{ stat: "speed", requirement: "include" }] } });
    const discard = filterShareFromDraft({ headerHex: id, planKind: "discard", groups });
    const rescue = filterShareFromDraft({ headerHex: id, planKind: "enhance", groups: [{ name: "库中原捞回", criteria: { types: ["火灵"], stars: [6], levelRanges: ["0-2"] } }] });
    const decode = api.decode.getMockImplementation()!;
    api.decode.mockImplementation(code => code === "library-d" ? Promise.resolve(discard) : code === "library-e" ? Promise.resolve(rescue) : decode(code));
  }

  it("reviews a saved imported pair from its original code text with no previous long-term run", async () => {
    savedReviewShares();
    const store = newStore();
    await store.restoreLocalSession();
    const library = await store.importSavedPlan({ name: "正在用的方案", discardCode: "library-d", rescueCode: "library-e" });
    // Only the actual codec output can establish the saved group names and conditions.
    savedLibrary = [{ ...library, criteria: { discard: [], rescue: [] } }];
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.previousLongTerm).toBeUndefined();
    api.decode.mockClear();
    await restored.generatePlan(100, 200, 5, library.id);
    expect(restored.error).toBeNull();
    expect(restored.copyAllowed).toBe(true);
    expect(restored.plan).toMatchObject({ discardCode: "library-d", rescueCode: "library-e", longTermGoal: { previousPlan: "reused", reached: true } });
    expect(restored.plan?.groups.map(group => group.name)).toEqual(expect.arrayContaining(["库中原弃置", "库中原捞回"]));
    expect(api.decode.mock.calls).toEqual([["library-d"], ["library-e"]]);
    expect(api.encode).not.toHaveBeenCalled();
    await restored.generatePlan(100, 200, 5, library.id);
    expect(api.decode).toHaveBeenCalledTimes(2);
  });

  it.each(["future-risk", "other-account", "preset-prefix"] as const)("replaces a saved pair when review finds %s", async (failure) => {
    savedReviewShares(failure === "other-account" ? "34".repeat(16) : headerHex, failure === "future-risk");
    const store = newStore();
    await store.restoreLocalSession();
    await store.importYuhunUserId("source");
    if (failure === "preset-prefix") {
      store.savePresetRule({ pool: "discard", label: "当前预设", suits: ["三味"], positions: [], mainStats: [], requiredSubStats: [], subStatCounts: [] });
      await store.runAnalysis();
    }
    const library = await store.importSavedPlan({ name: "待复核方案", discardCode: "library-d", rescueCode: "library-e" });
    await store.generatePlan(100, 200, 5, library.id);
    expect(store.error).toBeNull();
    expect(store.copyAllowed).toBe(true);
    expect(store.plan?.longTermGoal?.previousPlan).toBe("replaced");
    expect(store.plan?.discardCode).toMatch(/^synthetic-/);
    expect(store.plan?.rescueCode).not.toBe("library-e");
    expect(store.plan?.groups.some(group => group.name === "误伤速度")).toBe(false);
    if (failure === "other-account") expect(store.notice).toContain("用户 ID 与设置不一致");
    expect(api.encode.mock.calls.every(([draft]) => draft.id === headerHex)).toBe(true);
  });
  it("keeps a temporary decoder failure separate from a failed safety review", async () => {
    savedReviewShares();
    const store = newStore();
    await store.restoreLocalSession();
    const library = await store.importSavedPlan({ name: "待复核方案", discardCode: "library-d", rescueCode: "library-e" });
    const restored = newStore();
    await restored.restoreLocalSession();
    api.decode.mockRejectedValueOnce(new Error("429 request for private code library-d"));
    await restored.generatePlan(100, 200, 5, library.id);
    expect(restored.error?.message).toContain("请求过于频繁");
    expect(restored.error?.message).not.toContain("library-d");
    expect(restored.plan).toBeNull();
    expect(api.encode).not.toHaveBeenCalled();
    await restored.generatePlan(100, 200, 5, library.id);
    expect(restored.error).toBeNull();
    expect(restored.plan?.discardCode).toBe("library-d");
  });
  it("reads actual yyx equipment and blocks a conflicting preset even without any team calculation", async () => {
    const json = JSON.parse(new TextDecoder().decode(saved.snapshotBuffer));
    json.data.heroes = [{ equips: ["drop-0"] }];
    const buffer = new TextEncoder().encode(JSON.stringify(json)).buffer;
    const sha = createHash("sha256").update(new Uint8Array(buffer)).digest("hex");
    const summary = new YuhunWorkflow().importSnapshot(json, sha);
    saved = { snapshotBuffer: buffer, session: { ...saved.session, snapshotSha256: sha, snapshotSummary: summary } };
    const store = newStore();
    await store.restoreLocalSession();
    store.savePresetRule({ pool: "discard", label: "清理二号位", suits: [], positions: [2], mainStats: [], requiredSubStats: [], subStatCounts: [] });
    await store.runAnalysis();
    await store.generatePlan(100, 200);
    expect(store.plan?.protectedPresetConflictCount).toBe(1);
    expect(store.plan?.discardCode).toBeNull();
    expect(api.encode).not.toHaveBeenCalled();
    expect(store.plan?.presetConflicts).toMatchObject([{ row: 1, position: 2, matchedRuleNames: ["清理二号位"] }]);
    expect(store.copyAllowed).toBe(false);
    expect(store.previousLongTerm).toBeUndefined();
    json.data.hero_equips.push(json.data.hero_equips[0]);
    await store.importSnapshot({ arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(json)).buffer } as File);
    expect(store.error?.message).toContain("重复的御魂 ID");
    expect(store.snapshot?.sha256).toBe(sha);
  });
  it("invalidates pre-protection copy permissions on restore", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    await store.generatePlan();
    const { protectedPresetConflictCount, ...legacy } = saved.session.plan!;
    expect(protectedPresetConflictCount).toBe(0);
    saved = { ...saved, session: { ...saved.session, plan: legacy } };
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.copyAllowed).toBe(false);
    expect(restored.plan).toBeNull();
  });
  it("persists strategy changes atomically and refreshes analysis from existing team reports", async () => {
    legacyEquippedReport();
    const store = newStore();
    await store.restoreLocalSession();
    expect(store.retentionStrategies).toEqual(defaultRetentionStrategies());
    const teamCalculations = store.teamCalculations;
    const analysis = store.analysis;
    await store.generatePlan();
    const plan = store.plan;
    expect(plan).not.toBeNull();
    expect(await store.setRetentionStrategies(defaultRetentionStrategies())).toBe(true);
    expect(store.plan).toBe(plan);
    expect(store.analysis).toBe(analysis);

    const expected = [
      { id: "direct-improvement", enabled: true },
      { id: "new-substat", enabled: true },
      { id: "equivalent-suit", enabled: false }
    ] as const;
    expect(await store.setRetentionStrategies(expected)).toBe(true);
    expect(store.teamCalculations).toBe(teamCalculations);
    expect(store.analysis).not.toBeNull();
    expect(store.analysis).not.toBe(analysis);
    expect(store.plan).toBeNull();
    expect(store.copyAllowed).toBe(false);
    expect(saved.session.settings.retentionStrategies).toEqual(expected);
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.retentionStrategies).toEqual(expected);
    expect(restored.teamCalculations).toEqual(teamCalculations);
    expect(restored.analysis).not.toBeNull();
    await restored.generatePlan();
    expect(restored.plan?.strategyRetention?.strategies.map(strategy => strategy.id)).toEqual(expected.map(strategy => strategy.id));
  });
  it("retries strategy analysis after a failed update without restoring old codes", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    await store.generatePlan();
    expect(store.copyAllowed).toBe(true);
    const analyze = vi.spyOn(YuhunWorkflow.prototype, "analyze").mockImplementationOnce(() => {
      throw new Error("更新分析失败");
    });
    const settings = defaultRetentionStrategies().map(entry => ({ ...entry, enabled: false }));
    try {
      expect(await store.setRetentionStrategies(settings)).toBe(false);
      expect(store.error?.message).toBe("更新分析失败");
      expect(store.analysis).toBeNull();
      expect(store.copyAllowed).toBe(false);
      expect(await store.setRetentionStrategies(settings)).toBe(true);
      expect(analyze).toHaveBeenCalledTimes(2);
      expect(store.analysis).not.toBeNull();
      expect(store.error).toBeNull();
      expect(store.plan).toBeNull();
    } finally {
      analyze.mockRestore();
    }
  });
  it("invalidates old percentage-based codes while keeping the restored analysis", async () => {
    const first = newStore();
    await first.restoreLocalSession();
    await first.generatePlan();
    expect(first.copyAllowed).toBe(true);
    const { retentionStrategies: _removed, ...legacySettings } = saved.session.settings;
    saved = { ...saved, session: { ...saved.session, settings: { ...legacySettings, retainedImpactPercent: 12.5 } } };
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.retentionStrategies).toEqual(defaultRetentionStrategies());
    expect(restored.retainedImpactPercent).toBe(12.5);
    expect(restored.analysis).not.toBeNull();
    expect(restored.plan).toBeNull();
    expect(restored.copyAllowed).toBe(false);
  });
  it("persists the percentage cap, passes it to generation and restores a verified capped plan", async () => {
    const first = newStore();
    await first.restoreLocalSession();
    expect(first.retainedImpactPercent).toBe(0);
    const analysis = first.analysis;
    await first.generatePlan();
    expect(first.copyAllowed).toBe(true);
    first.setRetainedImpactPercent(12.54);
    expect(first.retainedImpactPercent).toBe(12.5);
    expect(first.analysis).toBe(analysis);
    expect(first.plan).toBeNull();
    expect(first.copyAllowed).toBe(false);
    await vi.advanceTimersByTimeAsync(150);
    expect(saved.session.settings.retainedImpactPercent).toBe(12.5);
    await first.generatePlan();
    expect(first.plan?.retentionImpact?.percent).toBe(12.5);
    expect(first.plan?.strategyRetention).toBeDefined();
    expect(first.plan?.presetRulesPreserved).toBe(true);
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.retainedImpactPercent).toBe(12.5);
    expect(restored.plan?.retentionImpact?.percent).toBe(12.5);
    expect(restored.plan?.presetRulesPreserved).toBe(true);
    expect(restored.copyAllowed).toBe(true);
    saved = { ...saved, session: { ...saved.session, settings: { ...saved.session.settings, retainedImpactPercent: 2.5 } } };
    const changed = newStore();
    await changed.restoreLocalSession();
    expect(changed.retainedImpactPercent).toBe(2.5);
    expect(changed.plan).toBeNull();
    expect(changed.copyAllowed).toBe(false);
  });
  it("discards an unbounded priority plan on session restore", async () => {
    const first = newStore();
    await first.restoreLocalSession();
    await first.generatePlan();
    const { retentionImpact: _removed, ...unboundedPlan } = saved.session.plan!;
    const { retainedImpactPercent: _absent, ...settings } = saved.session.settings;
    expect(unboundedPlan.strategyRetention).toBeDefined();
    saved = { ...saved, session: { ...saved.session, settings, plan: unboundedPlan } };
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.retainedImpactPercent).toBe(0);
    expect(restored.plan).toBeNull();
    expect(restored.copyAllowed).toBe(false);
  });
  it("requires regenerating saved plans from before presets were preserved", async () => {
    const first = newStore();
    await first.restoreLocalSession();
    await first.generatePlan();
    expect(first.copyAllowed).toBe(true);
    const { presetRulesPreserved: _removed, ...rewrittenPlan } = saved.session.plan!;
    expect(rewrittenPlan.retentionImpact).toBeDefined();
    expect(rewrittenPlan.strategyRetention).toBeDefined();
    saved = { ...saved, session: { ...saved.session, plan: rewrittenPlan } };
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.analysis).not.toBeNull();
    expect(restored.plan).toBeNull();
    expect(restored.copyAllowed).toBe(false);
    expect(restored.notice).toContain("重新生成双码");
  });
  it("verifies saved preset prefixes against the current enabled criteria", async () => {
    const first = newStore();
    await first.restoreLocalSession();
    first.savePresetRule({ pool: "discard", label: "本地弃置", suits: ["招财猫"], positions: [], mainStats: [], requiredSubStats: [], subStatCounts: [] });
    expect(await first.setRetentionStrategies(first.retentionStrategies)).toBe(true);
    await first.generatePlan();
    expect(first.copyAllowed).toBe(true);
    const verified = newStore();
    await verified.restoreLocalSession();
    expect(verified.copyAllowed).toBe(true);
    const plan = saved.session.plan!;
    const prefix = plan.groups.find(group => group.code === "D" && group.index === 0)!;
    expect(prefix.name).toBe("本地弃置");
    expect(prefix.criteria?.positions).toEqual([]);
    const groups = plan.groups.map(group => group === prefix ? { ...group, criteria: { ...group.criteria!, positions: [6] } } : group);
    saved = { ...saved, session: { ...saved.session, plan: { ...plan, groups } } };
    const mismatched = newStore();
    await mismatched.restoreLocalSession();
    expect(mismatched.analysis).not.toBeNull();
    expect(mismatched.plan).toBeNull();
    expect(mismatched.copyAllowed).toBe(false);
  });
  it("does not restore copy permission when the cleanup and impact counts disagree", async () => {
    const first = newStore();
    await first.restoreLocalSession();
    await first.generatePlan();
    expect(first.copyAllowed).toBe(true);
    const plan = saved.session.plan!;
    saved = { ...saved, session: {
      ...saved.session,
      plan: { ...plan, cleanupComparison: {
        ...plan.cleanupComparison!,
        extraCleanupCount: plan.cleanupComparison!.extraCleanupCount + 1
      } }
    } };
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.plan).toBeNull();
    expect(restored.copyAllowed).toBe(false);
  });
  it("adds missing preset rules without replacing edited or custom rules", async () => {
    const first = newStore();
    await first.restoreLocalSession();
    expect(first.presetRules).toHaveLength(0);
    first.savePresetRule({ pool: "discard", label: "本地规则", suits: [], positions: [3], mainStats: [], requiredSubStats: [], subStatCounts: [] });
    first.applyBuiltinPreset();
    const builtIn = createBuiltinPresetRules()[0]!;
    const rule = first.presetRules.find(item => item.id === builtIn.id)!;
    first.savePresetRule({ ...rule, label: "已编辑的预设规则" }, rule.id);
    first.setPresetRuleEnabled(rule.id, false);
    first.applyBuiltinPreset();
    expect(first.presetRules).toHaveLength(19);
    expect(first.presetRules.find(item => item.id === rule.id)).toMatchObject({ label: "已编辑的预设规则", enabled: false });
    expect(first.presetRules.filter(item => item.source !== undefined)).toEqual([]);
    expect(first.presetRules.some(item => item.label === "本地规则")).toBe(true);
    expect(first.builtinPresetMissingCount).toBe(0);
    await vi.advanceTimersByTimeAsync(150);
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.presetRules).toEqual(first.presetRules);
  });
  it("makes startup and route guards await the same restoration", async () => {
    const store = newStore();
    let finishLoad!: (value: StoredWorkbenchSessionV1) => void;
    persistence.load.mockImplementationOnce(() => new Promise(resolve => { finishLoad = resolve; }));
    const startup = store.restoreLocalSession();
    const navigation = store.restoreLocalSession();
    let navigated = false;
    void navigation.then(() => { navigated = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(navigated).toBe(false);
    expect(store.restoreCompleted).toBe(false);
    finishLoad(structuredClone(saved));
    await Promise.all([startup, navigation]);
    expect(store.restoreCompleted).toBe(true);
    expect(store.snapshot).not.toBeNull();
    expect(store.analysis).not.toBeNull();
    expect(persistence.load).toHaveBeenCalledTimes(1);
  });
  it("saves completed generation and restores codes, gates, criteria and hits without codec calls", async () => {
    const first = newStore();
    await first.restoreLocalSession();
    await first.generatePlan();
    expect(first.error).toBeNull();
    expect(first.plan?.discardCode).toBeTruthy();
    expect(api.encode.mock.calls[0]![0]).not.toHaveProperty("headerHex");
    expect(api.encode.mock.calls[0]![0]).not.toHaveProperty("id");
    expect(api.decode).not.toHaveBeenCalled();
    expect(first.copyAllowed).toBe(true);
    expect(saved.session.plan).toEqual(first.plan);
    expect(saved.session.gateState).toEqual(first.gateState);
    const plan = saved.session.plan;
    const checklist = saved.session.checklist;
    saved = { ...saved, session: { ...saved.session, actuals: { "discard-normal:0": "1" } } };
    api.decode.mockClear(); api.encode.mockClear();
    const restored = newStore();
    await restored.restoreLocalSession();
    expect(restored.error).toBeNull();
    expect(restored.plan).toEqual(plan);
    expect(restored.checklist).toEqual(checklist);
    expect(restored.actuals).toEqual({ "discard-normal:0": "1" });
    expect(restored.copyAllowed).toBe(true);
    const hits = await restored.queryPreviewYuhun("D", 0, "normal");
    expect(hits.total).toBe(restored.plan!.groups[0]!.expected);
    expect(hits.rows[0]?.suit).toBe("招财猫");
    expect(api.decode).not.toHaveBeenCalled(); expect(api.encode).not.toHaveBeenCalled();
    restored.invalidateHeader();
    await vi.advanceTimersByTimeAsync(150);
    expect(saved.session.plan).toBeNull();
    expect(restored.copyAllowed).toBe(false);
  });
  it("rejects incorrect round-trip criteria returned by encode without an extra decode request", async () => {
    const store = newStore();
    await store.restoreLocalSession();
    api.encode.mockImplementationOnce(async draft => ({
      yuhunCode: "incorrect-criteria",
      share: filterShareFromDraft({ ...draft, headerHex, groups: [] })
    }));
    await store.generatePlan();
    expect(store.error?.message).toContain("编码往返不一致");
    expect(store.plan).toBeNull();
    expect(store.copyAllowed).toBe(false);
    expect(api.decode).not.toHaveBeenCalled();
  });

  it("preserves a blocked copy gate and invalidates the restored plan on rule changes", async () => {
    const first = newStore(); await first.restoreLocalSession(); await first.generatePlan();
    saved = { ...saved, session: { ...saved.session, gateState: { ...saved.session.gateState, roundtripValid: false } } };
    const restored = newStore(); await restored.restoreLocalSession();
    expect(restored.plan).not.toBeNull(); expect(restored.copyAllowed).toBe(false);
    restored.savePresetRule({ pool: "discard", label: "新规则", suits: [], positions: [2], mainStats: [], requiredSubStats: [], subStatCounts: [] });
    await vi.advanceTimersByTimeAsync(150);
    expect(saved.session.plan).toBeNull(); expect(saved.session.checklist).toBeNull();
  });

  it("does not restore a plan against a mismatched snapshot", async () => {
    const first = newStore(); await first.restoreLocalSession(); await first.generatePlan();
    saved = { ...saved, session: { ...saved.session, snapshotSha256: "f".repeat(64) } };
    const restored = newStore(); await restored.restoreLocalSession();
    expect(restored.error?.message).toContain("快照校验失败");
    expect(restored.plan).toBeNull(); expect(restored.copyAllowed).toBe(false);
  });
});
