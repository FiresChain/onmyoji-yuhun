import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDecisionPlan, DecisionPlanReuseError } from "./decision-plan.js";
import { buildFutureValueProtection, validateFutureValueProtection } from "./future-value-protection.js";
import { filterShareFromDraft, previewDualFilterShares, DEFAULT_STATIC_RETENTION_POLICY } from "./rules.js";
import { YuhunWorkflow } from "./workflow.js";
import { YUHUN_TYPES } from "./mappings.js";
import { calculateCleanupQuota, maximumDesiredFreeSlots, normalizeDesiredFreeSlots } from "./capacity.js";
import { buildCapacityDropProfile, forecastCapacity } from "./capacity-forecast.js";
import { defaultRetentionStrategies } from "./retention-strategies.js";
import { calculateTeamTargetBatch, type ManualShikigamiCalculationInput, type TeamCalculationPotentialEvidenceDTO, type TeamCalculationReportDTO } from "./team-calculation.js";
import { buildYuhunDecisionRows, type AnalysisRuleInput } from "./yuhun-decision.js";
import { createBuiltinPresetRules } from "./builtin-preset.js";
import type { FilterCriteriaDraft } from "./types.js";
import type { YyxYuhun } from "./yyx.js";

const header = "00".repeat(16);
test("ID-only drafts preview the same suit conditions as the encoder", () => {
  const share = (criteria: { types?: string[]; typeIds?: number[] }) => filterShareFromDraft({ headerHex: header, planKind: "discard", groups: [{ name: "测试", criteria }] });
  assert.deepEqual(share({ typeIds: [300006], types: ["狂骨"] }), share({ types: ["涅槃火"] }));
  assert.deepEqual(share({ typeIds: [], types: ["狂骨"] }), share({ types: [] }));
  assert.throws(() => share({ typeIds: [999] }), /未知御魂套装 ID/);
});
const item = (id: string, changes: Partial<YyxYuhun> = {}): YyxYuhun => ({ id, name: "招财猫", suitId: 300010, position: 2, level: 0, star: 6, mainStat: "speed", mainValue: 12, subStats: { speed: 2.4, crit: .03 }, intrinsicStats: {}, initialSubStats: { speed: 2.4, crit: .03 }, born: 0, lock: false, garbage: false, ...changes });
const routineDrop = (id: string, changes: Partial<YyxYuhun> = {}) => item(id, { mainStat: "hpPercent", mainValue: .1, subStats: { attack: 20 }, initialSubStats: { attack: 20 }, ...changes });
function run(items: YyxYuhun[], wanted: string[]) {
  const plan = buildDecisionPlan(items, new Set(wanted), header);
  assert.ok((plan.discardDraft?.groups.length ?? 0) <= 60);
  assert.ok((plan.rescueDraft?.groups.length ?? 0) <= 60);
  const preview = previewDualFilterShares({ items, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  assert.deepEqual(preview.incidentalRestoreIds, []);
  for (const id of preview.finalNewDiscardIds) {
    assert.ok(wanted.includes(id));
    const source = items.find(item => item.id === id)!;
    assert.equal(source.level, 0);
    assert.ok(!source.lock && !source.garbage && source.star === 6);
  }
  return { plan, preview };
}
test("indistinguishable retained values and levels protect the whole bucket", () => {
  assert.deepEqual(run([item("a"), item("b", { subStats: { speed: 3, crit: .03 } })], ["a"]).preview.finalNewDiscardIds, []);
  for (const level of [1, 2]) assert.deepEqual(run([item("a"), item("b", { level })], ["a"]).preview.finalNewDiscardIds, []);
});
test("speed main stat is eligible; locked, historical and upgraded pieces are excluded", () => {
  const items = [item("a"), item("b", { lock: true }), item("c", { garbage: true }), item("d", { level: 15 }), item("e", { star: 5 })];
  assert.deepEqual(run(items, items.map(i => i.id)).preview.finalNewDiscardIds, ["a"]);
});
test("safe merging covers more than 60 exact buckets without needing rescue", () => {
  const items = YUHUN_TYPES.slice(0, 65).flatMap((name, index) => [item(`keep${index}`, { name }), item(`drop${index}`, { name, subStats: { attack: 20 } })]);
  const wanted = items.filter(i => i.id.startsWith("drop")).map(i => i.id);
  const { plan, preview } = run(items, wanted);
  assert.equal(preview.finalNewDiscardIds.length, 65);
  assert.equal(plan.discardDraft?.groups.length, 1);
  assert.equal(plan.rescueDraft, null);
  assert.deepEqual(buildDecisionPlan(items, new Set(wanted), header), plan);
});
test("suit unions preserve ordinary and historical non-targets even above the group limit", () => {
  const keep = item("keep", { name: YUHUN_TYPES[0]! });
  const targets = YUHUN_TYPES.slice(1, 66).map((name, i) => item(`drop${i}`, { name }));
  const wanted = targets.map(item => item.id);
  assert.equal(targets.length, 65);
  const { plan, preview } = run([keep, ...targets], wanted);
  assert.equal(preview.finalNewDiscardIds.length, 65);
  assert.equal(preview.rescuedFromNewDiscardIds.length, 0);
  assert.equal(plan.discardDraft?.groups.length, 1);
  assert.equal(plan.discardDraft?.groups[0]?.criteria?.types?.length, 65);
  assert.equal(plan.rescueDraft, null);

  const mixed = run([keep, { ...keep, id: "indistinguishable-target" }, ...targets], [...wanted, "indistinguishable-target"]);
  assert.equal(mixed.preview.finalNewDiscardIds.length, 65);
  assert.equal(mixed.preview.rescuedFromNewDiscardIds.length, 0);

  // E cannot distinguish this old discard from the retained normal item.
  const blocked = run([keep, ...targets, { ...keep, id: "history", garbage: true }], wanted);
  assert.equal(blocked.preview.finalNewDiscardIds.length, 65);
  assert.equal(blocked.plan.rescueDraft, null);
});

test("position unions retain a protected position without creating new suit-position combinations", () => {
  const keep = item("keep", { position: 6 });
  const targets = [item("one", { position: 1 }), item("two", { position: 2 }), item("three", { position: 3 })];
  const { plan, preview } = run([keep, ...targets], targets.map(target => target.id));
  assert.deepEqual(preview.finalNewDiscardIds, ["one", "two", "three"]);
  assert.deepEqual(plan.discardDraft?.groups[0]?.criteria?.positions, [1, 2, 3]);
  const cross = [item("keep-a", { position: 1 }), item("keep-b", { name: "火灵", position: 2 })];
  const diagonal = [item("drop-a", { position: 2 }), item("drop-b", { name: "火灵", position: 1 })];
  assert.deepEqual(run([...cross, ...diagonal], diagonal.map(target => target.id)).preview.finalNewDiscardIds, ["drop-a", "drop-b"]);
});
test("boss intrinsic filters separate retained variants and still protect ordinary souls", () => {
  const target = item("boss-drop", { name: "土蜘蛛", intrinsicStats: { crit: .08 } });
  const keep = { ...target, id: "boss-keep", intrinsicStats: { defensePercent: .16 } };
  const ordinary = item("ordinary-keep");
  const { plan, preview } = run([target, keep, ordinary], [target.id]);
  assert.deepEqual(preview.finalNewDiscardIds, [target.id]);
  assert.deepEqual(plan.discardDraft?.groups[0]?.criteria?.intrinsicStats, ["crit"]);
});
test("generalized rules reach the net cleanup quota while preserving non-targets", () => {
  const items = [
    item("a", { subStats: { speed: 2, crit: .03 } }),
    item("b", { subStats: { speed: 2, attack: 20 } }),
    item("c", { subStats: { crit: .03, attack: 20 } }),
    item("keep", { subStats: { effectHit: .04, effectResist: .04 } })
  ];
  const plan = buildDecisionPlan(items, new Set(["a", "b", "c"]), header, 3);
  const preview = previewDualFilterShares({ items, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  assert.deepEqual(new Set(preview.finalNewDiscardIds), new Set(["a", "b", "c"]));
  assert.ok((plan.discardDraft?.groups.length ?? 0) <= 2);
});
test("mixed inventories preserve every non-target and historical pool across deterministic runs", () => {
  const stats = ["speed", "crit", "attack", "defense", "hp", "effectHit", "effectResist"] as const;
  for (let seed = 1; seed <= 4; seed++) {
    let state = seed;
    const random = (limit: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % limit; };
    const items = Array.from({ length: 400 }, (_, i) => {
      const subStats: YyxYuhun["subStats"] = {};
      for (let j = 0, size = 2 + random(3); j < size; j++) subStats[stats[random(stats.length)]!] = 1;
      return item(`${seed}-${i}`, {
        name: YUHUN_TYPES[random(25)]!, position: 1 + random(6), subStats,
        level: random(8) < 6 ? 0 : 1 + random(15), star: random(10) ? 6 : 5,
        lock: random(10) === 0, garbage: random(8) === 0,
        intrinsicStats: random(4) === 0 ? { crit: .08 } : {}
      });
    });
    const wanted = items.filter(() => random(5) < 3).map(item => item.id);
    const { plan } = run(items, wanted);
    assert.deepEqual(buildDecisionPlan(items, new Set(wanted), header), plan);
  }
});
test("empty inventory and all-retain produce no codes", () => {
  for (const items of [[], [item("a")]]) {
    const { plan } = run(items, []);
    assert.equal(plan.discardDraft, null);
    assert.equal(plan.rescueDraft, null);
  }
});

test("free-slot targets use hundreds strictly below the marked count", () => {
  for (const [marked, maximum] of [[2831, 2800], [1799, 1700], [2800, 2700], [101, 100], [100, 0], [0, 0]]) {
    assert.equal(maximumDesiredFreeSlots(marked!), maximum);
  }
  assert.equal(normalizeDesiredFreeSlots(500, 2831), 500);
  assert.equal(normalizeDesiredFreeSlots(500, 350), 300);
  assert.equal(normalizeDesiredFreeSlots(3000, 1799), 1700);
  assert.equal(normalizeDesiredFreeSlots(-100, 1799), 0);
  assert.equal(calculateCleanupQuota({ totalCount: 5816, level15Count: 0, desiredFreeSlots: 500 }).requiredRelease, 316);
  assert.equal(calculateCleanupQuota({ totalCount: 6050, level15Count: 0, desiredFreeSlots: 500 }).requiredRelease, 550);
});

test("a cleanup quota stops at whole safe rules without changing retained items", () => {
  const items = [
    ...Array.from({ length: 3 }, (_, i) => item(`large-${i}`)),
    ...Array.from({ length: 2 }, (_, i) => item(`small-${i}`, { name: "火灵", suitId: 300019 })),
    item("keep", { name: "火灵", suitId: 300019, subStats: { speed: 3 } })
  ];
  const wanted = new Set(items.filter(x => x.id !== "keep").map(x => x.id));
  const preview = (quota: number) => {
    const plan = buildDecisionPlan(items, wanted, header, quota);
    return previewDualFilterShares({ items, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  };
  assert.equal(preview(0).finalNewDiscardIds.length, 0);
  assert.equal(preview(1).finalNewDiscardIds.length, 2);
  assert.equal(preview(2).finalNewDiscardIds.length, 2);
  assert.equal(preview(3).finalNewDiscardIds.length, 3);
  assert.equal(preview(4).finalNewDiscardIds.length, 5);
  assert.equal(preview(100).finalNewDiscardIds.length, 5);
  assert.ok(!preview(100).finalNewDiscardIds.includes("keep"));
});

test("workflow separates target-dependent cache entries and reports unmet capacity", () => {
  const items = [
    ...Array.from({ length: 100 }, (_, i) => routineDrop(`drop-a-${i}`)),
    ...Array.from({ length: 101 }, (_, i) => routineDrop(`drop-b-${i}`, { name: "火灵", suitId: 300019 }))
  ];
  const workflow = new YuhunWorkflow();
  Object.assign(workflow, { items: [...items, ...Array.from({ length: 5799 }, (_, i) => item(`locked-${i}`, { lock: true }))] });
  workflow.analyze({ templateIds: [], riskTier: "tier1", defaultDisposition: "discard" });
  const generate = (desiredFreeSlots: number) => workflow.generatePlan({ staticPolicy: DEFAULT_STATIC_RETENTION_POLICY, desiredFreeSlots }).summary;
  assert.equal(generate(100).finalNewDiscardCount, 100);
  assert.equal(generate(100).desiredFreeSlotsReached, true);
  assert.equal(generate(200).finalNewDiscardCount, 201);
  assert.equal(generate(100).finalNewDiscardCount, 100);
  assert.equal(generate(0).finalNewDiscardCount, 0);
  assert.equal(generate(0).desiredFreeSlotsReached, true);
  assert.equal(generate(99999).desiredFreeSlots, 200);

  const blocked = new YuhunWorkflow();
  Object.assign(blocked, { items: [...Array.from({ length: 5900 }, (_, i) => item(`locked-${i}`, { lock: true })),
    ...Array.from({ length: 100 }, (_, i) => item(`drop-${i}`)),
    item("keep-level1", { level: 1 })] });
  blocked.analyze({ templateIds: [], riskTier: "tier1", defaultDisposition: "discard" });
  const unmet = blocked.generatePlan({ staticPolicy: DEFAULT_STATIC_RETENTION_POLICY, desiredFreeSlots: 500 }).summary;
  assert.equal(unmet.requiredRelease, 1);
  assert.equal(unmet.finalNewDiscardCount, 0);
  assert.equal(unmet.desiredFreeSlotsReached, false);
});
test("analysis and generation work without +15 inventory or speed templates", () => {
  const workflow = new YuhunWorkflow();
  Object.assign(workflow, { items: [item("a"), item("b", { level: 1 })] });
  const summary = workflow.analyze({ templateIds: [], riskTier: "tier1", defaultDisposition: "discard" });
  assert.equal(summary.markedDiscardProjection.discardCount, 1);
  const plan = workflow.generatePlan({ headerHex: header, staticPolicy: DEFAULT_STATIC_RETENTION_POLICY });
  assert.equal(plan.summary.finalNewDiscardCount, 0);
  assert.equal(plan.summary.cleanupComparison?.extraCleanupCount, 0);
  assert.equal(workflow.getGateState().retainedItemsProtected, true);
});

test("preview inventory uses the exact D/E pool membership and excludes locked pieces", () => {
  const workflow = new YuhunWorkflow();
  const items = [item("new"), item("history", { garbage: true }), item("locked", { lock: true }), item("outside", { name: "火灵", suitId: 300003 })];
  Object.assign(workflow, { items });
  const criteria = filterShareFromDraft({ headerHex: header, planKind: "discard", groups: [{ name: "rule", criteria: { types: ["招财猫"] } }] }).groups[0]!.criteria;
  const preview = { discard: [criteria], rescue: [criteria], index: 0 };
  const rows = (code: "D" | "E", pool: "normal" | "new-garbage" | "historical-garbage" | "combined") => workflow.queryInventory({ preview: { ...preview, code, pool } });
  assert.deepEqual(rows("D", "normal").rows.map(row => row.row), [1]);
  assert.deepEqual(rows("E", "new-garbage").rows.map(row => row.row), [1]);
  assert.deepEqual(rows("E", "historical-garbage").rows.map(row => row.row), [2]);
  assert.deepEqual(rows("E", "combined").rows.map(row => row.row), [1, 2]);
  assert.equal(workflow.queryInventory({ preview: { ...preview, code: "E", pool: "combined" }, search: "火灵" }).total, 0);
  const paged = workflow.queryInventory({ preview: { ...preview, code: "E", pool: "combined" }, pageSize: 1, page: 2 });
  assert.equal(paged.total, 2);
  assert.deepEqual(paged.rows.map(row => row.row), [2]);
  assert.equal(workflow.queryInventory().total, 4);
});

test("impact allowance unlocks indistinguishable +0 retain classes but never hard protection", () => {
  const items = [
    ...Array.from({ length: 100 }, (_, i) => item(`drop-a-${i}`)), item("soft-a"),
    ...Array.from({ length: 100 }, (_, i) => item(`drop-b-${i}`, { name: "火灵" })), item("soft-b", { name: "火灵" }),
    item("enhance", { name: "破势" }), item("locked", { lock: true }), item("upgraded", { level: 15 }),
    item("history", { garbage: true }),
    item("level2", { name: "针女", level: 2 }), item("drop-blocked", { name: "针女" })
  ];
  const wanted = new Set(items.filter(i => i.id.startsWith("drop")).map(i => i.id));
  const eligible = new Set(["soft-a", "soft-b", "locked", "upgraded", "history", "level2"]);
  const preview = (budget: number, quota: number) => {
    const plan = buildDecisionPlan(items, wanted, header, quota, eligible, budget);
    return previewDualFilterShares({ items, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  };
  assert.equal(preview(0, 202).finalNewDiscardIds.length, 0);
  assert.equal(preview(1, 202).finalNewDiscardIds.length, 101);
  const both = preview(2, 202);
  assert.equal(both.finalNewDiscardIds.length, 202);
  assert.deepEqual(both.incidentalRestoreIds, []);
  assert.deepEqual(both.finalNewDiscardIds.filter(id => !wanted.has(id)).sort(), ["soft-a", "soft-b"]);
  assert.equal(preview(2, 101).finalNewDiscardIds.length, 101);
  assert.equal(preview(2, 0).finalNewDiscardIds.length, 0);
});

test("zero-impact coverage takes priority even with a generous allowance", () => {
  const items = [item("drop"), item("soft", { name: "火灵" })];
  const plan = buildDecisionPlan(items, new Set(["drop"]), header, 1, new Set(["soft"]), 1);
  const preview = previewDualFilterShares({ items, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  assert.deepEqual(preview.finalNewDiscardIds, ["drop"]);
});

test("workflow excludes enhancement matches from allowance, including overlapping discard rules", () => {
  const items = [item("soft"), item("enhance", { name: "火灵" }), item("locked", { lock: true }), item("history", { garbage: true }), item("level1", { level: 1 }), item("level15", { level: 15 }), item("five", { star: 5 })];
  const workflow = new YuhunWorkflow();
  Object.assign(workflow, { items });
  const criteria = filterShareFromDraft({ headerHex: header, planKind: "enhance", groups: [{ name: "强化", criteria: { types: ["火灵"] } }] }).groups[0]!.criteria;
  const summary = workflow.analyze({ defaultDisposition: "retain", templateIds: [], riskTier: "tier1", rules: [
    { id: "e", label: "强化", pool: "enhance", criteria }, { id: "d", label: "弃置", pool: "discard", criteria }
  ] });
  assert.equal(summary.impactEligibleCount, 1);
  const generate = (percent: number) => workflow.generatePlan({ staticPolicy: DEFAULT_STATIC_RETENTION_POLICY, retainedImpactPercent: percent });
  assert.equal(generate(99.9).summary.retentionImpact?.budget, 0);
  assert.equal(generate(100).summary.retentionImpact?.budget, 1);
  assert.equal(generate(0).summary.retentionImpact?.budget, 0);
  assert.throws(() => generate(101));
  assert.throws(() => generate(NaN));
});

test("workflow validates and reports a nonzero allowance without weakening enhancement protection", () => {
  const items = [...Array.from({ length: 101 }, (_, i) => routineDrop(`drop-${i}`)), routineDrop("soft"), item("enhance", { name: "火灵" }), ...Array.from({ length: 5897 }, (_, i) => item(`locked-${i}`, { lock: true }))];
  const workflow = new YuhunWorkflow();
  Object.assign(workflow, { items });
  const criteria = filterShareFromDraft({ headerHex: header, planKind: "enhance", groups: [{ name: "强化", criteria: { types: ["火灵"] } }] }).groups[0]!.criteria;
  workflow.analyze({ defaultDisposition: "discard", templateIds: [], riskTier: "tier1", rules: [{ id: "e", pool: "enhance", label: "强化", criteria }], teamReports: [{
    id: "t", label: "测试阵容", scope: "individual-best", successfulCount: 1, unsupportedCount: 0, entities: [{
      entityIndex: 0, shikigamiId: null, shikigamiName: "测试式神", metricId: null, metricName: "输出", status: "success", message: "", score: 1, panel: null, pieces: [], exact: true,
      candidateCount: 1, candidateCombinations: 1, evaluatedCombinations: 1, constraints: [], targetScoreRaw: null,
      potentialEvidence: [{ yuhunId: "soft", strategy: "upgrade-upper-bound", position: 2, referenceSuit: null, referenceLevel: null, statesEvaluated: 1, upperScore: 2, baselineScore: 1, exactEmbryo: false }]
    }]
  }] });
  const generate = (retainedImpactPercent: number) => workflow.generatePlan({ staticPolicy: DEFAULT_STATIC_RETENTION_POLICY, desiredFreeSlots: 100, retainedImpactPercent });
  assert.equal(generate(0).summary.finalNewDiscardCount, 0);
  const relaxed = generate(100).summary;
  assert.equal(relaxed.finalNewDiscardCount, 102);
  assert.equal(relaxed.desiredFreeSlotsReached, true);
  assert.equal(relaxed.retentionImpact?.eligibleCount, 1);
  assert.equal(relaxed.retentionImpact?.budget, 1);
  assert.equal(relaxed.retentionImpact?.actualPercent, 100);
  assert.equal(relaxed.retentionImpact?.affectedItems.length, 1);
  assert.equal(relaxed.retentionImpact?.affectedItems[0]?.reason, "阵容提升");
  assert.equal(workflow.getGateState().retainedItemsProtected, true);
  assert.equal(generate(0).summary.finalNewDiscardCount, 0);
});

function evidence(yuhunId: string, fields: Partial<TeamCalculationPotentialEvidenceDTO> = {}): TeamCalculationPotentialEvidenceDTO {
  return { yuhunId, strategy: "upgrade-upper-bound", position: 2, referenceSuit: "招财猫", referenceLevel: 15, statesEvaluated: 1, upperScore: 2, baselineScore: 1, exactEmbryo: false, ...fields };
}

function reports(...groups: readonly (readonly TeamCalculationPotentialEvidenceDTO[])[]): TeamCalculationReportDTO[] {
  return groups.map((potentialEvidence, index) => ({
    id: `team-${index}`, label: "测试阵容", scope: "individual-best", successfulCount: 1, unsupportedCount: 0, entities: [{
      entityIndex: 0, shikigamiId: null, shikigamiName: "测试式神", metricId: null, metricName: "输出", status: "success", message: "", score: 1, panel: null, pieces: [], exact: true,
      candidateCount: 1, candidateCombinations: 1, evaluatedCombinations: 1, constraints: [], targetScoreRaw: null, potentialEvidence
    }]
  }));
}

function rule(id: string, pool: AnalysisRuleInput["pool"], label: string, types: string[], levelRanges: ("0-2" | "3-5" | "15")[] = ["0-2", "3-5"]): AnalysisRuleInput {
  const criteria = filterShareFromDraft({ headerHex: header, planKind: pool, groups: [{ name: label, criteria: { types, levelRanges } }] }).groups[0]!.criteria;
  return { id, pool, label, criteria };
}

test("keeps roster pieces across both selection sources and identifies unchanged preset conflicts", () => {
  const selected = routineDrop("selected", { name: "火灵" });
  const reserved = routineDrop("reserved", { name: "针女" });
  const potential = routineDrop("potential", { name: "地藏像" });
  const trash = routineDrop("release", { name: "招财猫" });
  const items = [selected, reserved, potential, trash];
  const [report] = reports([evidence(potential.id, { requiresNewSubstat: true })]);
  const teamReports = [{ ...report!, reservedYuhunIds: [reserved.id], entities: [{ ...report!.entities[0]!, pieces: [{
    yuhunId: selected.id, position: selected.position, suit: selected.name, mainStat: selected.mainStat, mainStatLabel: "生命加成", level: selected.level, star: selected.star
  }] }] }];
  const d = rule("d", "discard", "预设弃置", [selected.name, reserved.name, potential.name]);
  const e = rule("e", "enhance", "预设捞回", [reserved.name]);
  const marked = new Set(items.map(entry => entry.id));
  const settings = defaultRetentionStrategies();
  const result = buildYuhunDecisionRows(items, [d, e], teamReports, "discard", settings);
  assert.deepEqual(result.map(row => [row.teamSelected ?? false, row.disposition, row.reason]), [
    [true, "retain", "阵容已选用"], [true, "retain", "阵容已选用"], [false, "discard", "弃置规则"], [false, "discard", "默认弃置"]
  ]);
  assert.deepEqual(result[1]?.matchedRuleNames, [e.label, d.label]);
  const generate = (presetRules: AnalysisRuleInput[], retentionStrategies = settings) => buildDecisionPlan(
    items, marked, header, 4, marked, 4, { tiers: [marked], presetRules }, undefined, { teamReports, retentionStrategies }
  );
  const noPreset = generate([]);
  const preview = previewDualFilterShares({ items, discardShare: noPreset.discardDraft && filterShareFromDraft(noPreset.discardDraft), rescueShare: noPreset.rescueDraft && filterShareFromDraft(noPreset.rescueDraft) });
  assert.deepEqual(preview.finalNewDiscardIds, [potential.id, trash.id]);
  const conflict = generate([d, e]);
  assert.deepEqual(conflict.discardDraft?.groups[0], { name: d.label, criteria: d.criteria });
  assert.deepEqual(conflict.rescueDraft?.groups[0], { name: e.label, criteria: e.criteria });
  assert.deepEqual(conflict.protectedPresetConflictIds, [selected.id, potential.id]);
  assert.equal(conflict.protectedPresetSelectedConflictCount, 1);
  assert.equal(conflict.protectedPresetUpgradeConflictCount, 1);
  const disabled = settings.map(setting => ({ ...setting, enabled: setting.id !== "new-substat" }));
  assert.deepEqual(generate([d, e], disabled).protectedPresetConflictIds, [selected.id]);
});

test("equipped pieces stay protected without a report, while preset D conflicts remain visible", () => {
  const equipped = routineDrop("equipped", { name: "火灵", equipped: true });
  const stock = [equipped, routineDrop("normal")];
  const rows = buildYuhunDecisionRows(stock, [], [], "discard");
  assert.equal(rows[0]?.equipped, true);
  assert.equal(rows[0]?.disposition, "retain");
  assert.equal(rows[0]?.reason, "式神已装备");
  const possible = new Set(stock.map(item => item.id));
  const generate = (presetRules: AnalysisRuleInput[]) => buildDecisionPlan(stock, possible, header, 2, possible, 2, { tiers: [possible], presetRules }, undefined, {});
  const noPreset = generate([]);
  const preview = previewDualFilterShares({ items: stock, discardShare: noPreset.discardDraft && filterShareFromDraft(noPreset.discardDraft), rescueShare: noPreset.rescueDraft && filterShareFromDraft(noPreset.rescueDraft) });
  assert.deepEqual(preview.finalNewDiscardIds, ["normal"]);
  assert.equal(noPreset.futureValueProtection?.equippedShapeCount, 1);
  const d = rule("d", "discard", "旧弃置", [equipped.name]);
  const e = rule("e", "enhance", "旧捞回", [equipped.name]);
  const conflict = generate([d]);
  assert.deepEqual(conflict.discardDraft?.groups[0], { name: d.label, criteria: d.criteria });
  assert.equal(conflict.protectedPresetEquippedConflictCount, 1);
  assert.deepEqual(conflict.protectedPresetConflictIds, [equipped.id]);
  assert.deepEqual(conflict.futureValueProtection?.presetFutureRiskRuleNames, [d.label]);
  assert.deepEqual(generate([d, e]).protectedPresetConflictIds, []);
  assert.deepEqual(generate([d, e]).futureValueProtection?.presetFutureRiskRuleNames, []);
});

test("checks a higher same-shape starting roll against the real speed lineup and includes +1/+2", () => {
  const references = [1, 2, 3, 4, 5, 6].map(position => item(`reference-${position}`, {
    position, level: 15, subStats: position === 2 ? { speed: 17.5 } : position === 3 ? { speed: 17.5 } : { speed: 0 },
    mainStat: position === 3 ? "defense" : "hpPercent", mainValue: position === 3 ? 104 : .55
  }));
  const weak = routineDrop("weak", { subStats: { speed: 2.4 } });
  const level1 = item("level1", { position: 3, level: 1, mainStat: "defense", mainValue: 32, subStats: { speed: 3 } });
  const level2 = { ...level1, id: "level2", level: 2 };
  const trash = routineDrop("release", { subStats: { effectHit: .03, attack: 20, defense: 4, hp: 90 } });
  const inventory = [...references, weak, level1, level2, trash];
  const request: ManualShikigamiCalculationInput = {
    entityIndex: 0, shikigamiId: 1, shikigamiName: "拉条", metricId: 7, suits: [], mainStats: { 2: ["hpPercent"] }, ranges: [],
    sixStarOnly: true, maxLevelOnly: true, highestStat: null, scope: "all", excludeOccupied: false, targetScore: null
  };
  const hero = { id: 1, name: "拉条", panel: { attack: 2000, hp: 10000, defense: 500, speed: 180, crit: .1, critDamage: 1.5, effectHit: 0, effectResist: 0 } };
  const calculate = (stock: readonly YyxYuhun[]) => calculateTeamTargetBatch([{ id: "t", label: "队伍", manualTargets: [request] }], stock, new Map([[hero.id, hero]]));
  const teamReports = calculate(inventory);
  const entity = teamReports[0]!.entities[0]!;
  assert.equal(entity.score, 215);
  assert.ok(!entity.potentialEvidence?.some(entry => entry.yuhunId === weak.id));
  assert.deepEqual(entity.futurePotentialYuhunIds, [weak.id, level1.id, level2.id]);
  const high = calculate([...references, { ...weak, subStats: { speed: 3 } }]);
  assert.equal(high[0]?.entities[0]?.potentialEvidence?.find(entry => entry.yuhunId === weak.id)?.upperScore, 215.5);
  const plan = buildDecisionPlan(inventory, new Set([weak.id, level1.id, trash.id]), header, 2, undefined, 0, undefined, undefined, { teamReports });
  const preview = previewDualFilterShares({ items: inventory, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  assert.deepEqual(preview.finalNewDiscardIds, [trash.id]);
  assert.equal(plan.futureValueProtection?.targetShapeCount, 2);
  const { futurePotentialYuhunIds: _, ...oldEntity } = entity;
  const legacy = buildFutureValueProtection(inventory, [{ ...teamReports[0]!, entities: [oldEntity] }]);
  assert.equal(legacy.legacyTargetCount, 1);
  assert.equal(legacy.targetShapeCount, 2);
});

test("target-specific high starting rolls protect shapes outside the generic guard", () => {
  const references = [1, 2, 3, 4, 5, 6].map(position => item(`reference-${position}`, {
    position, level: 15, subStats: position === 4 ? { effectHit: .23 } : {},
    mainStat: position === 4 ? "effectHit" : "hpPercent", mainValue: .55
  }));
  const weak = routineDrop("weak-hit", { position: 4, mainStat: "effectHit", subStats: { effectHit: .02 } });
  const inventory = [...references, weak];
  const request: ManualShikigamiCalculationInput = {
    entityIndex: 0, shikigamiId: 1, shikigamiName: "控制", metricId: 2, suits: [], mainStats: { 4: ["effectHit"] }, ranges: [],
    sixStarOnly: true, maxLevelOnly: true, highestStat: null, scope: "all", excludeOccupied: false, targetScore: null
  };
  const hero = { id: 1, name: "控制", panel: { attack: 2000, hp: 10000, defense: 500, speed: 120, crit: .1, critDamage: 1.5, effectHit: 0, effectResist: 0 } };
  const teamReports = calculateTeamTargetBatch([{ id: "t", label: "队伍", manualTargets: [request] }], inventory, new Map([[hero.id, hero]]));
  const generate = (reports: typeof teamReports) => buildDecisionPlan(inventory, new Set([weak.id]), header, 1, undefined, 0, undefined, undefined, { teamReports: reports });
  assert.deepEqual(teamReports[0]?.entities[0]?.futurePotentialYuhunIds, [weak.id]);
  assert.ok(generate([]).discardDraft);
  assert.equal(generate(teamReports).discardDraft, null);
});

test("unseen speed and double-crit shapes require safe D/E replay; locked shapes prevent reuse without history", () => {
  const protection = buildFutureValueProtection([], []);
  const criteria = (input: FilterCriteriaDraft) => filterShareFromDraft({ headerHex: header, planKind: "discard", groups: [{ name: "回放", criteria: input }] }).groups[0]!.criteria;
  const speedD = criteria({ stars: [6], levelRanges: ["0-2"], types: ["针女"], positions: [1, 3], subStats: [{ stat: "speed", requirement: "include" }], subStatCounts: ["3"] });
  assert.equal(validateFutureValueProtection(protection, [speedD], []), false);
  assert.equal(validateFutureValueProtection(protection, [speedD], [criteria({ positions: [1] }), criteria({ positions: [3] })]), true);
  const critD = criteria({ stars: [6], levelRanges: ["0-2"], types: ["狂骨"], positions: [6], subStatCounts: ["4"], subStats: [{ stat: "crit", requirement: "include" }, { stat: "critDamage", requirement: "include" }] });
  assert.equal(validateFutureValueProtection(protection, [critD], []), false);
  assert.equal(validateFutureValueProtection(protection, [critD], [critD]), true);
  const reusable = routineDrop("release");
  const old = buildDecisionPlan([reusable], new Set([reusable.id]), header, 1, undefined, 0, undefined, undefined, {});
  const reuseSupplement = { discard: old.discardDraft?.groups ?? [], rescue: old.rescueDraft?.groups ?? [] };
  assert.ok(reuseSupplement.discard.length > 0);
  const use = (items: readonly YyxYuhun[], allowed: readonly string[] = [reusable.id]) => buildDecisionPlan(items, new Set(allowed), header, 1, undefined, 0, undefined, undefined, { reuseSupplement });
  assert.deepEqual(use([reusable]).discardDraft, old.discardDraft);
  assert.throws(() => use([reusable, { ...reusable, id: "locked-fresh", lock: true }]), DecisionPlanReuseError);
  assert.throws(() => use([reusable, { ...reusable, id: "kept" }]), DecisionPlanReuseError);
  assert.throws(() => buildDecisionPlan([], new Set(), header, 1, undefined, 0, undefined, undefined, { reuseSupplement: { discard: [{ name: "旧规则", criteria: { levelRanges: ["15"] } }], rescue: [] } }), DecisionPlanReuseError);
});

test("forecast-informed rules keep the initial release and improve repeated cleanup on approved drop evidence", () => {
  const drop = (id: string, changes: Partial<YyxYuhun> = {}) => item(id, { mainStat: "hpPercent", mainValue: .55, ...changes });
  const items = [
    ...Array.from({ length: 100 }, (_, i) => drop(`target-a-${i}`)),
    ...Array.from({ length: 100 }, (_, i) => drop(`target-b-${i}`, { position: 4 })),
    ...Array.from({ length: 20 }, (_, i) => drop(`historical-a-${i}`, { garbage: true })),
    ...Array.from({ length: 180 }, (_, i) => drop(`historical-b-${i}`, { position: 4, garbage: true })),
    drop("current-keep", { subStats: { speed: 3, effectHit: .04 }, initialSubStats: { speed: 3, effectHit: .04 } }),
    drop("preset-drop", { name: "针女" }),
    drop("preset-rescue", { name: "树妖", garbage: true })
  ];
  const wanted = new Set(items.filter(entry => entry.id.startsWith("target-")).map(entry => entry.id));
  const historicalDiscardIds = new Set(items.filter(entry => entry.id.startsWith("historical-")).map(entry => entry.id));
  const presetRules = [rule("d", "discard", "预设清理", ["针女"]), rule("e", "enhance", "预设捞回", ["树妖"])];
  const generate = (inventory: readonly YyxYuhun[], optimize: boolean) => buildDecisionPlan(
    inventory, wanted, header, 101, undefined, 0, { tiers: [], presetRules },
    optimize ? { samples: buildCapacityDropProfile(inventory).samples, historicalDiscardIds } : undefined
  );
  const preview = (plan: ReturnType<typeof generate>) => previewDualFilterShares({
    items,
    discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft),
    rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft)
  });
  const baseline = generate(items, false);
  const repeatable = generate(items, true);
  const before = preview(baseline), after = preview(repeatable);
  assert.equal(before.finalNewDiscardIds.length, 101);
  assert.equal(after.finalNewDiscardIds.length, 101);
  assert.deepEqual(after.finalNewDiscardIds.filter(id => !wanted.has(id)), ["preset-drop"]);
  assert.deepEqual(after.incidentalRestoreIds, ["preset-rescue"]);
  assert.deepEqual(repeatable.rescueDraft, baseline.rescueDraft);
  assert.deepEqual(repeatable.discardDraft?.groups[0], baseline.discardDraft?.groups[0]);
  assert.equal(repeatable.discardDraft?.groups.length, baseline.discardDraft?.groups.length);

  const profile = buildCapacityDropProfile(items);
  const forecast = (plan: ReturnType<typeof generate>) => forecastCapacity({
    profile, firstFullDrops: 101, desiredFreeSlots: 100,
    plan: { discard: plan.discardDraft ? filterShareFromDraft(plan.discardDraft).groups.map(group => group.criteria) : [], rescue: plan.rescueDraft ? filterShareFromDraft(plan.rescueDraft).groups.map(group => group.criteria) : [] }
  });
  const beforeForecast = forecast(baseline), afterForecast = forecast(repeatable);
  assert.ok(Math.abs(beforeForecast.retainedPer100! - (profile.sampleSize - 121) / profile.sampleSize * 100) < 1e-10);
  assert.ok(Math.abs(afterForecast.retainedPer100! - (profile.sampleSize - 281) / profile.sampleSize * 100) < 1e-10);
  const beforeMedian = beforeForecast.finalFullDrops.median, afterMedian = afterForecast.finalFullDrops.median;
  assert.ok(beforeMedian !== null && afterMedian !== null && afterMedian > beforeMedian);

  // A projected locked piece or unapproved historical piece can veto the
  // swap even though neither would change the initial capacity preview.
  for (const change of [{ lock: true }, { garbage: true }]) {
    const inventory = [...items, drop("protected-projection", { position: 4, ...change })];
    assert.deepEqual(generate(inventory, true), generate(inventory, false));
  }
});

test("long-term candidates can use repeated, approved historical shapes without any current new discard", () => {
  const historical = (name: string, suits: Partial<YyxYuhun> = {}) => [1, 2].map(index => routineDrop(`${name}-${index}`, { name, garbage: true, ...suits }));
  const approved = historical("招财猫");
  const singleton = historical("三味").slice(0, 1);
  const blockedByNormal = historical("火灵");
  const blockedByLocked = historical("针女");
  const mixed = historical("破势");
  const futureValuable = historical("狂骨", { subStats: { crit: .03, critDamage: .04, attackPercent: .03 } });
  const presetRescue = rule("e", "enhance", "预设捞回", ["树妖"]);
  const rescue = routineDrop("rescue", { name: "树妖", garbage: true });
  const inventory = [...approved, ...singleton, ...blockedByNormal, ...blockedByLocked, ...mixed, ...futureValuable, rescue,
    routineDrop("normal", { name: "火灵" }), routineDrop("locked", { name: "针女", lock: true })];
  const historicalDiscardIds = new Set([...approved, ...singleton, ...blockedByNormal, ...blockedByLocked, mixed[0]!, ...futureValuable].map(item => item.id));
  const generate = (includeHistoricalOnly: boolean, stock = inventory) => buildDecisionPlan(stock, new Set(), header, 0, undefined, 0,
    { tiers: [], presetRules: [presetRescue] }, { samples: buildCapacityDropProfile(stock).samples, historicalDiscardIds, includeHistoricalOnly });
  const prior = generate(false), candidate = generate(true);
  assert.equal(prior.discardDraft, null);
  assert.equal(candidate.discardDraft?.groups.length, 1);
  assert.equal(candidate.discardDraft?.groups[0]?.name, "D01|历史");
  assert.deepEqual(candidate.rescueDraft, prior.rescueDraft);
  const preview = (items: readonly YyxYuhun[]) => previewDualFilterShares({ items, discardShare: candidate.discardDraft && filterShareFromDraft(candidate.discardDraft), rescueShare: candidate.rescueDraft && filterShareFromDraft(candidate.rescueDraft) });
  assert.deepEqual(preview(inventory).finalNewDiscardIds, []);
  assert.deepEqual(preview(inventory).incidentalRestoreIds, [rescue.id]);
  assert.deepEqual(preview(inventory.map(item => ({ ...item, lock: false, garbage: false }))).finalNewDiscardIds, approved.map(item => item.id));
  assert.equal(generate(true, [...inventory, { ...approved[0]!, id: "unapproved-history" }]).discardDraft, null);
});

test("preset D/E decisions precede potential and unmatched items use their highest enabled strategy", () => {
  const items = [
    item("overlap", { name: "火灵" }), item("preset-drop", { name: "针女" }),
    item("multi"), item("legacy"), item("disabled"), item("real", { name: "破势" }), item("equivalent", { name: "火灵" })
  ];
  const presetD = rule("d", "discard", "先弃置", ["火灵", "针女"]);
  const presetE = { ...rule("e", "enhance", "再捞回", ["火灵"]), criteria: { ...presetD.criteria, types: ["火灵"], positions: [2] } };
  const configured = defaultRetentionStrategies().map(strategy => ({ ...strategy, enabled: strategy.id !== "equivalent-suit" }));
  const rows = buildYuhunDecisionRows(items, [presetD, presetE], reports([
    evidence("overlap", { requiresNewSubstat: true }), evidence("preset-drop", { requiresNewSubstat: false }),
    evidence("multi", { requiresNewSubstat: true }), evidence("legacy"),
    evidence("disabled", { requiresNewSubstat: false, equivalentSuit: true }),
    evidence("real", { requiresNewSubstat: false, equivalentSuit: false })
  ], [evidence("multi", { requiresNewSubstat: false }), evidence("legacy", { requiresNewSubstat: true })]), "discard", configured);
  assert.equal(rows[0]?.reason, "弃置捞回");
  assert.equal(rows[1]?.disposition, "discard");
  assert.equal(rows[1]?.potentialTargets.length, 0);
  assert.equal(rows[2]?.retentionStrategyId, "direct-improvement");
  assert.equal(rows[3]?.retentionStrategyId, undefined);
  assert.equal(rows[3]?.disposition, "retain");
  assert.equal(rows[4]?.disposition, "discard");
  assert.equal(rows[5]?.retentionStrategyId, "direct-improvement");
  const equivalents = buildYuhunDecisionRows([items[6]!], [], reports([evidence("equivalent", { requiresNewSubstat: false, equivalentSuit: true })]), "discard", defaultRetentionStrategies());
  assert.equal(equivalents[0]?.retentionStrategyId, "equivalent-suit");
});

test("supplemental release starts only on a shortfall and follows tier order", () => {
  const items = [
    item("drop"), item("low-a", { name: "火灵" }), item("low-b", { name: "火灵" }), item("low-single", { name: "针女" }),
    item("high-a", { name: "破势" }), item("high-b", { name: "破势" }),
    item("default-keep", { name: "狂骨" }), item("blocked", { name: "树妖" }), item("level-1", { name: "树妖", level: 1 }),
    item("level-2", { name: "树妖", level: 2 }), item("locked", { lock: true }), item("historical", { garbage: true }),
    item("low-star", { star: 5 }), item("leveled", { level: 15 })
  ];
  const low = new Set(["low-a", "low-b", "low-single", "blocked", "level-1", "level-2", "locked", "historical", "low-star", "leveled"]);
  const high = new Set(["high-a", "high-b"]);
  const runPrioritized = (quota: number, tiers: readonly ReadonlySet<string>[], budget = 100) => {
    const plan = buildDecisionPlan(items, new Set(["drop"]), header, quota, new Set([...low, ...high]), budget, { tiers, presetRules: [] });
    return previewDualFilterShares({ items, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  };
  assert.deepEqual(runPrioritized(1, [low, high]).finalNewDiscardIds, ["drop"]);
  assert.deepEqual(runPrioritized(2, [low, high], 2).finalNewDiscardIds, ["drop", "low-single"]);
  assert.deepEqual(runPrioritized(2, [high, low], 2).finalNewDiscardIds, ["high-a", "high-b"]);
  assert.deepEqual(runPrioritized(2, [low, high], 0).finalNewDiscardIds, ["drop"]);
  const shortfall = runPrioritized(100, [low, high]);
  assert.deepEqual(shortfall.finalNewDiscardIds, ["drop", "low-a", "low-b", "low-single", "high-a", "high-b"]);
  assert.deepEqual(shortfall.incidentalRestoreIds, []);
});

test("higher-tier reoptimization shares the original global impact cap", () => {
  const items = [
    item("weak-a", { name: "火灵" }), item("weak-b", { name: "火灵" }),
    item("strong"), item("marked-a"), item("marked-b"),
    item("unclassified", { name: "针女" })
  ];
  const wanted = new Set(["marked-a", "marked-b"]);
  const tiers = [new Set(["weak-a", "weak-b"]), new Set(["strong"])];
  const preview = (budget: number) => {
    const plan = buildDecisionPlan(items, wanted, header, 5, new Set([...tiers.flatMap(tier => [...tier]), "unclassified"]), budget, { tiers, presetRules: [] });
    return previewDualFilterShares({ items, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  };
  assert.deepEqual(preview(2).finalNewDiscardIds, ["strong", "marked-a", "marked-b"]);
  assert.deepEqual(preview(3).finalNewDiscardIds, ["weak-a", "weak-b", "strong", "marked-a", "marked-b"]);
});

test("overlapping discard rules spend one impact slot for the same retained item", () => {
  const items = [
    item("shared", { position: 1 }), item("marked-a", { position: 2 }),
    item("marked-b", { name: "火灵", position: 1 }), item("keep", { name: "火灵", position: 2 })
  ];
  const affected = new Set(["shared"]);
  const plan = buildDecisionPlan(items, new Set(["marked-a", "marked-b"]), header, 3, affected, 1, { tiers: [affected], presetRules: [] });
  const preview = previewDualFilterShares({ items, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
  assert.equal(preview.discardMatch?.groups.filter(group => group.matchedIds.includes("shared")).length, 2);
  assert.deepEqual(preview.finalNewDiscardIds, ["shared", "marked-a", "marked-b"]);
});

test("original preset cleanup applies all matched levels and reports historical restores even at quota zero", () => {
  const workflow = new YuhunWorkflow();
  const items = [
    item("preset-drop"), item("overlap", { name: "火灵" }),
    item("plus1", { name: "针女", level: 1 }), item("plus2", { name: "针女", level: 2 }), item("plus3", { level: 3 }),
    item("history", { name: "火灵", garbage: true }), item("unmatched-history", { garbage: true }),
    item("supplemental", { name: "破势" }), item("unmatched-plus1", { name: "破势", level: 1 })
  ];
  const rules = [rule("d", "discard", "预设清理", ["招财猫", "火灵", "针女"]), rule("e", "enhance", "预设捞回", ["火灵"]), rule("later", "discard", "高等级", ["招财猫"], ["15"])];
  Object.assign(workflow, { items });
  workflow.analyze({
    templateIds: [], riskTier: "tier1", defaultDisposition: "discard", retentionStrategies: defaultRetentionStrategies(),
    rules
  });
  const { summary, discardDraft, rescueDraft } = workflow.generatePlan({ staticPolicy: DEFAULT_STATIC_RETENTION_POLICY, desiredFreeSlots: 0 });
  assert.equal(summary.requiredRelease, 0);
  assert.equal(summary.finalNewDiscardCount, 4);
  assert.equal(summary.incidentalRestoreCount, 1);
  assert.equal(summary.presetRulesPreserved, true);
  assert.equal(summary.presetCoverage?.coveredCount, 5);
  assert.equal(summary.presetCoverage?.uncoveredCount, 1);
  assert.equal(summary.presetCoverage?.historicalRestoreCount, 1);
  assert.deepEqual(summary.presetCoverage?.rules.map(entry => entry.matchedCount), [5, 1, 0]);
  assert.equal(summary.cleanupComparison?.extraCleanupCount, 0);
  assert.deepEqual(discardDraft?.groups, [rules[0], rules[2]].map(entry => ({ name: entry!.label, criteria: entry!.criteria })));
  assert.deepEqual(rescueDraft?.groups, [{ name: rules[1]!.label, criteria: rules[1]!.criteria }]);
  assert.equal(workflow.getGateState().retainedItemsProtected, true);
});

test("all 18 built-in groups keep their exact conditions and order before appended optimization", () => {
  const presetRules = createBuiltinPresetRules();
  const dGroups = presetRules.filter(entry => entry.pool === "discard").map(({ label, criteria }) => ({ name: label, criteria }));
  const eGroups = presetRules.filter(entry => entry.pool === "enhance").map(({ label, criteria }) => ({ name: label, criteria }));
  const empty = buildDecisionPlan([], new Set(), header, 0, undefined, 0, { tiers: [], presetRules });
  assert.equal(dGroups.length, 12);
  assert.equal(eGroups.length, 6);
  assert.deepEqual(empty.discardDraft?.groups, dGroups);
  assert.deepEqual(empty.rescueDraft?.groups, eGroups);
  assert.deepEqual(empty.discardDraft?.groups[0]?.criteria?.stars, []);
  assert.deepEqual(empty.discardDraft?.groups[0]?.criteria?.levelRanges, ["0-2", "3-5", "6-8", "9-11", "12-14"]);

  const target = item("uncovered", { name: "狂骨", position: 1, mainStat: "attack", subStats: { attackPercent: .03, crit: .03, critDamage: .04, hp: 100 } });
  const extended = buildDecisionPlan([target], new Set([target.id]), header, 1, undefined, 0, { tiers: [], presetRules });
  assert.deepEqual(extended.discardDraft?.groups.slice(0, 12), dGroups);
  assert.deepEqual(extended.rescueDraft?.groups, eGroups);
  assert.deepEqual(extended.discardDraft?.groups[12]?.criteria?.stars, [6]);
  assert.deepEqual(extended.discardDraft?.groups[12]?.criteria?.levelRanges, ["0-2"]);
});

test("appended rescue preserves historical and original-discard outcomes with limited D slots", () => {
  const baseRules = Array.from({ length: 59 }, (_, index) => rule(`d${index}`, "discard", `弃置${index}`, ["针女"]));
  const presetRules = [...baseRules, rule("e", "enhance", "历史捞回", ["树妖"])];
  const wanted = new Set(["target-a", "target-b"]);
  const items = [
    item("base-drop", { name: "针女" }), item("base-history", { name: "树妖", garbage: true }),
    item("target-a", { position: 1 }), item("target-b", { position: 2, name: "火灵" }),
    item("keep-a", { position: 2 }), item("keep-b", { position: 1, name: "火灵" })
  ];
  const run = (inventory: YyxYuhun[]) => {
    const plan = buildDecisionPlan(inventory, wanted, header, 3, undefined, 0, { tiers: [], presetRules });
    const preview = previewDualFilterShares({ items: inventory, discardShare: plan.discardDraft && filterShareFromDraft(plan.discardDraft), rescueShare: plan.rescueDraft && filterShareFromDraft(plan.rescueDraft) });
    assert.equal(plan.discardDraft?.groups.length, 60);
    assert.deepEqual(plan.discardDraft?.groups.slice(0, 59), baseRules.map(({ label, criteria }) => ({ name: label, criteria })));
    assert.deepEqual(preview.incidentalRestoreIds, ["base-history"]);
    return { plan, preview };
  };
  const expanded = run(items);
  assert.ok((expanded.plan.rescueDraft?.groups.length ?? 0) > 1);
  assert.deepEqual(expanded.preview.finalNewDiscardIds, ["base-drop", "target-a", "target-b"]);
  const blocked = run([...items, item("other-history", { position: 2, garbage: true })]);
  assert.equal(blocked.preview.finalNewDiscardIds.length, 2);
  assert.equal(blocked.preview.finalNewDiscardIds[0], "base-drop");
});

test("preset group limits and names fail explicitly instead of dropping or changing groups", () => {
  const makeRules = (pool: AnalysisRuleInput["pool"], count: number) => Array.from({ length: count }, (_, index) => rule(`${pool}-${index}`, pool, `规则${index}`, ["针女"]));
  const target = item("uncovered");
  const run = (presetRules: AnalysisRuleInput[]) => buildDecisionPlan([target], new Set([target.id]), header, 1, undefined, 0, { tiers: [], presetRules });
  const full = run([...makeRules("discard", 60), ...makeRules("enhance", 60)]);
  assert.equal(full.discardDraft?.groups.length, 60);
  assert.equal(full.rescueDraft?.groups.length, 60);
  assert.throws(() => run(makeRules("discard", 61)), /60 条规则/);
  assert.throws(() => run(makeRules("enhance", 61)), /60 条规则/);
  for (const name of ["", "长".repeat(11)]) assert.throws(() => run([rule("invalid", "discard", name, ["针女"])]), /group name/);
});

test("five-star preset discards do not satisfy six-star capacity targets or spend impact budget", () => {
  const workflow = new YuhunWorkflow();
  Object.assign(workflow, { items: [item("five-star", { star: 5 }), ...Array.from({ length: 6001 }, (_, index) => item(`locked-${index}`, { lock: true }))] });
  const analysis = workflow.analyze({ templateIds: [], riskTier: "tier1", defaultDisposition: "retain", retentionStrategies: defaultRetentionStrategies(), rules: [rule("d", "discard", "原样清理", ["招财猫"])] });
  assert.equal(analysis.markedDiscardProjection.discardCount, 0);
  const { summary } = workflow.generatePlan({ staticPolicy: DEFAULT_STATIC_RETENTION_POLICY, desiredFreeSlots: 0 });
  assert.equal(summary.requiredRelease, 1);
  assert.equal(summary.finalNewDiscardCount, 1);
  assert.equal(summary.capacityProjection?.discardCount, 0);
  assert.equal(summary.desiredFreeSlotsReached, false);
  assert.equal(summary.cleanupComparison?.markedCount, 1);
  assert.equal(summary.cleanupComparison?.extraCleanupCount, 0);
  assert.deepEqual(summary.retentionImpact?.affectedItems, []);
  assert.equal(workflow.getGateState().retainedItemsProtected, true);
});

test("capacity cap includes strategy-retained items and both summaries use final combined releases", () => {
  const workflow = new YuhunWorkflow();
  const retained = Array.from({ length: 101 }, (_, index) => routineDrop(`eligible-${index}`, { name: index < 90 ? "火灵" : "针女" }));
  const items = [
    item("base"), ...retained, item("default", { name: "破势" }), item("legacy", { name: "狂骨" }), item("enhance", { name: "树妖" }),
    ...Array.from({ length: 5895 }, (_, index) => item(`locked-${index}`, { lock: true }))
  ];
  Object.assign(workflow, { items });
  const summary = workflow.analyze({
    templateIds: [], riskTier: "tier1", defaultDisposition: "retain", retentionStrategies: defaultRetentionStrategies(),
    rules: [rule("d", "discard", "预设清理", ["招财猫"]), rule("e", "enhance", "预设保留", ["树妖"])],
    teamReports: reports([...retained.map(entry => evidence(entry.id, { requiresNewSubstat: true })), evidence("legacy"), evidence("enhance", { requiresNewSubstat: true })])
  });
  assert.equal(summary.markedDiscardProjection.discardCount, 1);
  assert.equal(summary.strategyEligibleCount, 101);
  assert.equal(summary.impactEligibleCount, 103);
  const generate = (retainedImpactPercent?: number) => workflow.generatePlan({ staticPolicy: DEFAULT_STATIC_RETENTION_POLICY, desiredFreeSlots: 100, ...(retainedImpactPercent === undefined ? {} : { retainedImpactPercent }) });
  assert.equal(generate().summary.finalNewDiscardCount, 1);
  assert.equal(generate(0.9).summary.retentionImpact?.budget, 0);
  const capped = generate(90).summary;
  assert.equal(capped.finalNewDiscardCount, 91);
  assert.equal(capped.desiredFreeSlotsReached, false);
  assert.equal(capped.strategyRetention?.releasedCount, 90);
  assert.equal(capped.retentionImpact?.budget, 92);
  assert.equal(capped.retentionImpact?.actualPercent, 90 * 100 / 103);
  assert.equal(capped.retentionImpact?.affectedItems.length, 90);
  assert.equal(workflow.getGateState().retainedItemsProtected, true);
  const plan = generate(100);
  assert.equal(plan.summary.desiredFreeSlots, 100);
  assert.equal(plan.summary.finalNewDiscardCount, 102);
  assert.equal(plan.summary.desiredFreeSlotsReached, true);
  assert.equal(plan.summary.strategyRetention?.releasedCount, 101);
  assert.deepEqual(plan.summary.strategyRetention?.strategies.at(-1), { id: "new-substat", label: "补出新属性潜力", priority: 3, retainedCount: 0, releasedCount: 101 });
  assert.equal(plan.summary.retentionImpact?.percent, 100);
  assert.equal(plan.summary.retentionImpact?.eligibleCount, 103);
  assert.equal(plan.summary.retentionImpact?.budget, 103);
  assert.equal(plan.summary.retentionImpact?.affectedItems.length, 101);
  assert.equal(plan.discardDraft?.groups[0]?.name, "预设清理");
  assert.equal(workflow.getGateState().retainedItemsProtected, true);
  assert.throws(() => generate(-0.1));
  assert.throws(() => generate(100.1));
  assert.throws(() => generate(NaN));
});

test("growth evidence uses any valid improvement without new stat keys and scores real scattered replacements", () => {
  const references = [1, 2, 3, 4, 5, 6].map(position => item(`reference-${position}`, {
    name: position <= 4 ? "招财猫" : "针女", position, level: 15, subStats: { attack: 20 }
  }));
  const candidates = [
    item("existing", { name: "木魅", subStats: { attack: 5 } }),
    item("new-stat", { name: "招财猫", subStats: { crit: .03 } })
  ];
  const target: ManualShikigamiCalculationInput = {
    entityIndex: 0, shikigamiId: 1, shikigamiName: "式神", metricId: 5, suits: [], mainStats: {}, ranges: [],
    sixStarOnly: true, maxLevelOnly: true, highestStat: null, scope: "all", excludeOccupied: false, targetScore: null
  };
  const hero = { id: 1, name: "式神", panel: { attack: 2000, hp: 10000, defense: 500, speed: 110, crit: 0.1, critDamage: 1.5, effectHit: 0, effectResist: 0 } };
  const calculate = (manual: ManualShikigamiCalculationInput) => calculateTeamTargetBatch(
    [{ id: "t", label: "队伍", manualTargets: [manual] }], [...references, ...candidates], new Map([[hero.id, hero]])
  )[0]?.entities[0]?.potentialEvidence?.filter(entry => entry.strategy === "upgrade-upper-bound") ?? [];
  const byId = new Map(calculate(target).map(entry => [entry.yuhunId, entry]));
  assert.equal(byId.get("existing")?.requiresNewSubstat, false);
  assert.equal(byId.get("existing")?.equivalentSuit, false);
  assert.equal(byId.get("new-stat")?.requiresNewSubstat, true);
  const fixed = calculate({ ...target, suitRequirements: [{ name: "招财猫", count: 4 }] });
  assert.equal(fixed.some(entry => entry.yuhunId === "existing"), false);
  assert.equal(fixed.some(entry => entry.yuhunId === "new-stat"), true);
});
