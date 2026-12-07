import { meetsLongTermGoal, preferLongTermCandidate, searchLongTermQuotas, warrantsLongTermSwitch } from "./long-term-plan.js";
import { calculateBaselineBundle, type DominanceThresholds } from "./baseline.js";
import { buildFutureValueProtection } from "./future-value-protection.js";
import { buildDecisionPlan, DecisionPlanReuseError, type DecisionPlan } from "./decision-plan.js";
import { calculateYuhunCapacity, normalizeDesiredFreeSlots, normalizeRetainedImpactPercent, retainedImpactBudget } from "./capacity.js";
import { buildCapacityDropProfile, DEFAULT_CAPACITY_MAX_DROPS, forecastCapacity, suggestLongTermFreeSlotTarget, type CapacityForecast } from "./capacity-forecast.js";
import {
  decideSpeedCategories,
  FREQUENCY_BIAS_NOTICE,
  estimateSpeedCategoryFrequencies,
  type SpeedCategoryDecision,
  type SpeedDecisionReport
} from "./decision.js";
import {
  buildDualFilterDrafts,
  filterShareFromDraft,
  previewDualFilterShares,
  type DualFilterDrafts,
  type StaticRetentionPolicy
} from "./rules.js";
import { simulateSpeedValidation, type SpeedValidationReport } from "./simulate.js";
import {
  calculateTeamTargetBatch,
  estimateTeamCalculationWork,
  type ManualShikigamiCalculationInput,
  type TeamCalculationProgress,
  type TeamCalculationReportDTO,
  type TeamCalculationRequest,
  type TeamCalculationYuhunDTO
} from "./team-calculation.js";
import {
  SCATTERED_SPEED_TEMPLATE,
  ZHAOCAI_SPEED_TEMPLATE,
  type RiskTier,
  type YuhunTemplate
} from "./templates.js";
import { STAT_LABELS } from "./mappings.js";
import type { FilterCriteria, StatId } from "./types.js";
import { matchFilterShare } from "./matcher.js";
import { normalizeRetentionStrategies, RETENTION_STRATEGIES, type RetentionStrategyId, type RetentionStrategySetting } from "./retention-strategies.js";
import { comparePlanCriteria, type PlanCriteria, type PlanDifference, type PlanComparisonFilter, type PlanComparisonResult } from "./plan-comparison.js";
import { parseGameSnapshot, type SnapshotHeroBase, type YyxYuhun } from "./yyx.js";
import {
  buildYuhunDecisionRows,
  type AnalysisRuleInput,
  type YuhunDecisionRowDTO
} from "./yuhun-decision.js";

export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
export const MAX_SNAPSHOT_ITEMS = 50_000;
export const WORKFLOW_SCHEMA_VERSION = 1 as const;

export type WorkflowStage =
  | "snapshot"
  | "targets"
  | "policy"
  | "analysis"
  | "plan"
  | "simulation"
  | "reconciliation";

export interface WorkflowErrorDTO {
  readonly stage: WorkflowStage;
  readonly code: string;
  readonly path: string | null;
  readonly message: string;
}

export class WorkflowError extends Error {
  readonly dto: WorkflowErrorDTO;

  constructor(dto: WorkflowErrorDTO) {
    super(dto.message);
    this.name = "WorkflowError";
    this.dto = dto;
  }
}

export interface SnapshotSummaryDTO {
  readonly sha256: string;
  readonly total: number;
  readonly stars: Readonly<Record<string, number>>;
  readonly levels: Readonly<Record<string, number>>;
  readonly sixStarUnleveled: number;
  readonly initialSubStats: Readonly<Record<string, number>>;
  readonly locked: number;
  readonly garbage: number;
  readonly format?: "yyx" | "onmyoji-hub";
  readonly heroCount?: number;
  readonly importedAt: string;
  /** True only for the identical file or a matching yyx server and player, within this worker. */
  readonly continuesAccount?: boolean;
}

export interface InventoryQuery {
  readonly preview?: {
    readonly discard: readonly FilterCriteria[];
    readonly rescue: readonly FilterCriteria[];
    readonly code: "D" | "E";
    readonly pool: PreviewGroupDTO["pool"];
    readonly index: number;
  };
  readonly page?: number;
  readonly pageSize?: number;
  readonly search?: string;
  readonly level?: number;
  readonly star?: number;
  readonly garbage?: boolean;
}

export interface InventoryRowDTO {
  readonly row: number;
  readonly suit: string;
  readonly position: number;
  readonly star: number;
  readonly level: number;
  readonly mainStat: StatId;
  readonly mainValue: number;
  /** Boss yuhun's per-piece intrinsic property, displayed with the main stat. */
  readonly intrinsicStats: readonly InventoryStatDTO[];
  readonly subStats: readonly StatId[];
  readonly subStatValues: readonly InventoryStatDTO[];
  readonly initialSubStatCount: number | null;
  readonly locked: boolean;
  readonly garbage: boolean;
}

export interface InventoryStatDTO {
  readonly stat: StatId;
  readonly value: number;
}

export interface PlanComparisonQuery {
  readonly base: PlanCriteria;
  readonly next: PlanCriteria;
  readonly filter?: PlanComparisonFilter;
  readonly criteria?: FilterCriteria;
  readonly search?: string;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface PlanComparisonRowDTO extends InventoryRowDTO {
  readonly baseDisposition: "discard" | "retain";
  readonly nextDisposition: "discard" | "retain";
  readonly difference: PlanDifference;
}

export interface PlanComparisonDTO extends PageDTO<PlanComparisonRowDTO> {
  readonly counts: PlanComparisonResult["counts"];
  readonly baseDiscardCount: number;
  readonly nextDiscardCount: number;
}

export interface PageDTO<T> {
  readonly page: number;
  readonly pageSize: number;
  readonly total: number;
  readonly rows: readonly T[];
}

function inventoryRow(item: YyxYuhun, index: number): InventoryRowDTO {
  const statEntries = (stats: Partial<Record<StatId, number>>): InventoryStatDTO[] =>
    Object.entries(stats).map(([stat, value]) => ({ stat: stat as StatId, value }));
  return {
    row: index + 1, suit: item.name, position: item.position, star: item.star, level: item.level,
    mainStat: item.mainStat, mainValue: item.mainValue, intrinsicStats: statEntries(item.intrinsicStats),
    subStats: Object.keys(item.subStats) as StatId[], subStatValues: statEntries(item.subStats),
    initialSubStatCount: item.initialSubStats === null ? null : Object.keys(item.initialSubStats).length,
    locked: item.lock, garbage: item.garbage
  };
}

export interface AnalyzeInput {
  readonly defaultDisposition?: "retain" | "discard";
  readonly templateIds: readonly ("zhaocai-speed" | "scattered-speed")[];
  readonly riskTier: RiskTier;
  readonly budgetPerTenThousand?: number;
  readonly rules?: readonly AnalysisRuleInput[];
  readonly retentionStrategies?: readonly RetentionStrategySetting[];
  readonly teamReports?: readonly TeamCalculationReportDTO[];
  /** Enables privacy-safe phase/counter diagnostics for this analysis run. */
  readonly diagnostics?: boolean;
}

export interface AnalysisDiagnosticsDTO {
  readonly itemCount: number;
  readonly level15Count: number;
  readonly level0SampleCount: number;
  readonly templateCount: number;
  readonly categoryCount: number;
  readonly observedCategoryCount: number;
  readonly ruleCount: number;
  readonly teamReportCount: number;
  readonly teamEntityCount: number;
  readonly potentialEvidenceCount: number;
  readonly potentialYuhunCount: number;
  readonly tier1CandidateCount: number;
  readonly tier1MaximumCoverage: number;
  readonly tier1TransitionCount: number;
  readonly tier1UpdatedStateCount: number;
  readonly stages: readonly {
    readonly id: "baseline" | "frequency" | "category-decision" | "decision-rows";
    readonly elapsedMs: number;
  }[];
}

export interface BaselineSlotDTO {
  readonly position: number;
  readonly role: string;
  readonly suit: string | null;
  readonly speed: number;
}

export interface BaselineDTO {
  readonly templateId: string;
  readonly baseline: number | null;
  readonly slots: readonly BaselineSlotDTO[];
}

export interface AnalysisSummaryDTO {
  readonly templates: readonly YuhunTemplate[];
  readonly baselines: readonly BaselineDTO[];
  readonly thresholds: DominanceThresholds;
  readonly sampleSize: number;
  readonly categoryCount: number;
  readonly observedDiscardCount: number;
  readonly observedDiscardCoverage: number | null;
  readonly expectedMissesPerTenThousand: number;
  readonly tier0CategoryCount: number;
  readonly tier1CategoryCount: number;
  readonly reasonCounts: Readonly<Record<string, number>>;
  readonly frequencyBiasNotice: string;
  readonly inventoryCapacity: InventoryCapacityDTO;
  readonly markedDiscardProjection: CapacityProjectionDTO;
  readonly impactEligibleCount?: number;
  readonly strategyEligibleCount?: number;
  readonly diagnostics?: AnalysisDiagnosticsDTO;
}

export interface InventoryCapacityDTO {
  readonly totalCount: number;
  readonly level15Count: number;
  readonly capacity: number;
  readonly freeSlots: number;
  readonly overCapacityCount: number;
}

export interface CapacityProjectionDTO {
  readonly before: InventoryCapacityDTO;
  readonly after: InventoryCapacityDTO;
  /** New discards of six-star items used by inventory capacity. */
  readonly discardCount: number;
}

export interface CleanupComparisonDTO {
  readonly markedCount: number;
  readonly planCleanupCount: number;
  readonly netDifference: number;
  readonly affectedCount: number;
  readonly missedMarkedCount: number;
  readonly extraCleanupCount: number;
}

export interface DecisionQuery {
  readonly page?: number;
  readonly pageSize?: number;
  readonly disposition?: "discard" | "retain";
  readonly riskTier?: RiskTier | "none";
  readonly position?: number;
  readonly suitId?: number;
  readonly search?: string;
}

export interface YuhunDecisionQuery {
  readonly criteria?: FilterCriteria;
  readonly page?: number;
  readonly pageSize?: number;
  readonly disposition?: "discard" | "retain";
  readonly position?: number;
  readonly suits?: readonly string[];
  readonly positions?: readonly number[];
  readonly stars?: readonly number[];
  readonly levels?: readonly number[];
  readonly mainStats?: readonly StatId[];
  readonly subStats?: readonly StatId[];
  readonly dispositions?: readonly ("discard" | "retain")[];
  readonly reasons?: readonly string[];
  readonly reasonMode?: "or" | "and";
  readonly search?: string;
}

export interface YuhunDecisionFacetsDTO {
  readonly suits: readonly string[];
  readonly positions: readonly number[];
  readonly stars: readonly number[];
  readonly levels: readonly number[];
  readonly mainStats: readonly StatId[];
  readonly subStats: readonly StatId[];
  readonly dispositions: readonly ("discard" | "retain")[];
  readonly reasons: readonly string[];
}

export interface GeneratePlanInput {
  /** Optional legacy header; the encode API supplies the actual ID on export. */
  readonly headerHex?: string;
  readonly staticPolicy: StaticRetentionPolicy;
  /** Desired final free slots in the account inventory. */
  readonly desiredFreeSlots?: number;
  /** Optional number of future six-star drops to keep this reserve through. */
  readonly plannedDrops?: number;
  readonly longTermReserve?: number;
  readonly maximumRetainedPer100?: number;
  readonly previousPresetCounts?: readonly [number, number];
  readonly previousGroups?: {
    readonly discard: readonly { name: string; criteria: FilterCriteria }[];
    readonly rescue: readonly { name: string; criteria: FilterCriteria }[];
  };
  readonly retainedImpactPercent?: number;
}

/** Drafts are sent to onmyoji-api for private binary encoding and are never persisted. */
export interface GeneratedPlanDTO {
  readonly summary: PlanSummaryDTO;
  readonly discardDraft: import("./types.js").YuhunFilterDraft | null;
  readonly rescueDraft: import("./types.js").YuhunFilterDraft | null;
}

export interface PreviewGroupDTO {
  readonly criteria?: import("./types.js").FilterCriteria;
  readonly pool: "normal" | "new-garbage" | "historical-garbage" | "combined";
  readonly code: "D" | "E";
  readonly index: number;
  readonly name: string;
  readonly expected: number;
}

export interface RetentionImpactDTO {
  readonly percent: number;
  readonly eligibleCount: number;
  readonly budget: number;
  readonly actualPercent: number;
  readonly affectedItems: readonly Pick<YuhunDecisionRowDTO, "row" | "suit" | "position" | "mainStat" | "mainValue" | "subStatValues" | "reason" | "reasonTags">[];
}

export interface PresetCoverageDTO {
  readonly rules: readonly (AnalysisRuleInput & { readonly matchedCount: number })[];
  /** Union of preset matches across the unlocked normal pool, at any star and level. */
  readonly coveredCount: number;
  /** Unmatched unlocked, nonhistorical six-star +0 items. */
  readonly uncoveredCount: number;
  readonly historicalRestoreCount?: number;
  /** Kept for summaries persisted before exact preset rules were preserved. */
  readonly blockedDiscardCount?: number;
}

export interface StrategyRetentionDTO {
  readonly strategies: readonly {
    readonly id: RetentionStrategyId;
    readonly label: string;
    /** One is the strongest retention priority. */
    readonly priority: number;
    readonly retainedCount: number;
    readonly releasedCount: number;
  }[];
  readonly releasedCount: number;
}

export interface PlanSummaryDTO {
  readonly discardCode: string | null;
  readonly rescueCode: string | null;
  readonly discardGroupCount: number;
  readonly rescueGroupCount: number;
  readonly roundtripWarnings: readonly string[];
  readonly headerSourceValid: true;
  readonly normalPoolCount: number;
  readonly initialGarbagePoolCount: number;
  readonly newDiscardCount: number;
  readonly rescuedFromNewDiscardCount: number;
  readonly incidentalRestoreCount: number;
  readonly finalNewDiscardCount: number;
  readonly capacityProjection: CapacityProjectionDTO | null;
  /** Earlier saved plans have no estimate until they are regenerated. */
  readonly capacityForecast?: CapacityForecast;
  readonly protectedPresetConflictCount?: number;
  readonly presetConflicts?: readonly Pick<YuhunDecisionRowDTO, "row" | "suit" | "position" | "mainStat" | "subStatValues" | "matchedRuleNames">[];
  readonly futureValueProtection?: DecisionPlan["futureValueProtection"];
  readonly longTermGoal?: {
    readonly reserve: number;
    readonly maximumRetainedPer100?: number;
    readonly previousPlan: "none" | "reused" | "replaced";
    readonly candidatesChecked: number;
    readonly plannedDrops: number;
    readonly reached: boolean | null;
    readonly baselineFreeSlots: number;
  };
  readonly cleanupComparison: CleanupComparisonDTO | null;
  /** Capacity target used for this preview, when supplied by the UI. */
  readonly desiredFreeSlots?: number;
  /** Minimum six-star release needed from the original inventory at projected capacity. */
  readonly requiredRelease?: number;
  /** Whether the generated final cleanup reaches the desired capacity target. */
  readonly desiredFreeSlotsReached?: boolean;
  readonly retentionImpact?: RetentionImpactDTO;
  readonly presetCoverage?: PresetCoverageDTO;
  readonly presetRulesPreserved?: true;
  readonly strategyRetention?: StrategyRetentionDTO;
  readonly groups: readonly PreviewGroupDTO[];
}

export interface SimulationSummaryDTO {
  readonly report: SpeedValidationReport;
  readonly tier0Passed: boolean;
  readonly selectedTierPassed: boolean;
}

export interface ChecklistSectionDTO {
  readonly id: "discard-normal" | "rescue-new" | "rescue-history" | "rescue-combined";
  readonly title: string;
  readonly code: "D" | "E";
  readonly pool: PreviewGroupDTO["pool"];
  readonly groups: readonly PreviewGroupDTO[];
}

export interface ImportChecklistDTO {
  readonly sections: readonly ChecklistSectionDTO[];
  readonly expectedFinalDiscard: number;
  readonly incidentalRestoreWarning: number;
}

export interface TeamCodeInspectionDTO {
  readonly slotCount: number;
  readonly gameSceneId: number | null;
  /** Root[4] team name, exposed only to the local import workflow. */
  readonly teamName: string | null;
  readonly occupiedSlots: number;
  readonly compressedBytes: number;
  readonly inflatedBytes: number;
  readonly entities: readonly {
    readonly index: number;
    readonly kind: "onmyoji" | "shikigami";
    readonly shikigamiId: number | null;
    readonly suitNames: readonly string[];
    /** null means the switch used an unknown value. */
    readonly yuhunConfigEnabled: boolean | null;
    readonly occupied: boolean;
    readonly hasConfig: boolean;
    readonly attributeRangeCount: number;
    readonly mainStatSlotCount: number;
  }[];
  readonly editableTargets: readonly ManualShikigamiCalculationInput[];
  readonly privateMetadataMasked: true;
  readonly participatesInCalculation: boolean;
}

function workflowFailure(stage: WorkflowStage, code: string, message: string, path: string | null = null): never {
  throw new WorkflowError({ stage, code, path, message });
}

function sanitizeError(stage: WorkflowStage, error: unknown): never {
  if (error instanceof WorkflowError) throw error;
  const candidate = error as { readonly code?: unknown; readonly message?: unknown };
  const code = typeof candidate?.code === "string" ? candidate.code : "INVALID_INPUT";
  const rawMessage = typeof candidate?.message === "string" ? candidate.message : "处理失败";
  const pathMatch = rawMessage.match(/(?: at |^)([a-zA-Z][\w.\[\]-]*)/);
  const redacted = rawMessage
    .replace(/[0-9a-f]{24,}/gi, "[已遮盖]")
    .replace(/((?:^|\s)(?:id|ID|equip_id|账号|御魂)[=:：\s]+)[A-Za-z0-9_-]{4,}/g, "$1[已遮盖]");
  workflowFailure(stage, code, redacted, pathMatch?.[1] ?? null);
}

function pageBounds(page = 1, pageSize = 25): { page: number; pageSize: number; start: number } {
  if (!Number.isSafeInteger(page) || page < 1) workflowFailure("analysis", "INVALID_PAGE", "页码必须大于 0", "page");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
    workflowFailure("analysis", "INVALID_PAGE_SIZE", "每页数量必须在 1 到 100 之间", "pageSize");
  }
  return { page, pageSize, start: (page - 1) * pageSize };
}

function increment(target: Record<string, number>, key: string): void {
  target[key] = (target[key] ?? 0) + 1;
}

function inventoryCapacity(
  items: readonly YyxYuhun[],
  excludedIds: ReadonlySet<string> = new Set()
): InventoryCapacityDTO {
  let totalCount = 0;
  let level15Count = 0;
  for (const item of items) {
    if (item.star !== 6 || excludedIds.has(item.id)) continue;
    totalCount += 1;
    if (item.level === 15) level15Count += 1;
  }
  const capacity = calculateYuhunCapacity(level15Count);
  return {
    totalCount,
    level15Count,
    capacity,
    freeSlots: Math.max(0, capacity - totalCount),
    overCapacityCount: Math.max(0, totalCount - capacity)
  };
}

function projectCapacity(items: readonly YyxYuhun[], discardIds: ReadonlySet<string>): CapacityProjectionDTO {
  const before = inventoryCapacity(items);
  const after = inventoryCapacity(items, discardIds);
  return { before, after, discardCount: before.totalCount - after.totalCount };
}

function snapshotSummary(
  items: readonly YyxYuhun[],
  sha256: string,
  format: NonNullable<SnapshotSummaryDTO["format"]>,
  heroCount: number
): SnapshotSummaryDTO {
  const stars: Record<string, number> = {};
  const levels: Record<string, number> = {};
  const initialSubStats: Record<string, number> = {};
  let sixStarUnleveled = 0;
  let locked = 0;
  let garbage = 0;
  for (const item of items) {
    increment(stars, String(item.star));
    increment(levels, String(item.level));
    if (item.star === 6 && item.level <= 2) {
      sixStarUnleveled += 1;
      increment(initialSubStats, String(Object.keys(item.initialSubStats ?? {}).length));
    }
    if (item.lock) locked += 1;
    if (item.garbage) garbage += 1;
  }
  return {
    sha256,
    total: items.length,
    stars,
    levels,
    sixStarUnleveled,
    initialSubStats,
    locked,
    garbage,
    format,
    heroCount,
    importedAt: new Date().toISOString()
  };
}

function templatesFor(input: AnalyzeInput): YuhunTemplate[] {
  if (!Array.isArray(input.templateIds) || input.templateIds.length === 0) {
    workflowFailure("targets", "NO_TEMPLATE", "至少启用一个目标模板", "templateIds");
  }
  const seen = new Set<string>();
  return input.templateIds.map((id) => {
    if (seen.has(id)) workflowFailure("targets", "DUPLICATE_TEMPLATE", "目标模板不能重复", "templateIds");
    seen.add(id);
    const template: YuhunTemplate = id === "zhaocai-speed"
      ? ZHAOCAI_SPEED_TEMPLATE
      : SCATTERED_SPEED_TEMPLATE;
    return { ...template, sets: template.sets.map((set) => ({ ...set, suitIds: [...set.suitIds] })), riskTier: input.riskTier };
  });
}

function mergeThresholds(parts: readonly DominanceThresholds[]): DominanceThresholds {
  return Object.assign({}, ...parts);
}

function previewGroups(
  plan: DecisionPlan,
  items: readonly YyxYuhun[],
  dropProfile: ReturnType<typeof buildCapacityDropProfile>,
  markedDiscardIds: ReadonlySet<string>,
  desiredFreeSlots: number | undefined,
  impact: { percent: number; ids: ReadonlySet<string>; budget: number; decisions: readonly YuhunDecisionRowDTO[] },
  priority?: PriorityAnalysis,
  forecastReserve = desiredFreeSlots,
  horizonDrops?: number
): {
  summary: PlanSummaryDTO;
  checklist: ImportChecklistDTO;
} {
  const discardShare = plan.discardDraft && filterShareFromDraft(plan.discardDraft);
  const rescueShare = plan.rescueDraft && filterShareFromDraft(plan.rescueDraft);
  const preview = previewDualFilterShares({ discardShare, rescueShare, items });
  const groups: PreviewGroupDTO[] = [];
  for (const group of preview.discardMatch?.groups ?? []) {
    groups.push({ pool: "normal", code: "D", index: group.groupIndex, name: group.name, expected: group.matchedIds.length });
  }
  const appendRescue = (pool: PreviewGroupDTO["pool"], matches: typeof preview.rescueMatch): void => {
    for (const group of matches?.groups ?? []) {
      groups.push({ pool, code: "E", index: group.groupIndex, name: group.name, expected: group.matchedIds.length });
    }
  };
  appendRescue("new-garbage", preview.rescueFromNewDiscardMatch);
  appendRescue("historical-garbage", preview.incidentalRestoreMatch);
  appendRescue("combined", preview.rescueMatch);
  const finalDiscardIds = new Set(preview.finalNewDiscardIds);
  const presetConflicts = new Set(plan.protectedPresetConflictIds);
  const strategyCounts = priority?.strategies.map(({ id }, index) => {
    const eligible = priority.eligible.get(id) ?? new Set<string>();
    const releasedCount = [...eligible].filter(candidate => finalDiscardIds.has(candidate)).length;
    return { id, label: RETENTION_STRATEGIES.find(strategy => strategy.id === id)!.label, priority: index + 1, retainedCount: eligible.size - releasedCount, releasedCount };
  });
  const capacityProjection = projectCapacity(items, finalDiscardIds);
  const missedMarkedCount = [...markedDiscardIds].filter((id) => !finalDiscardIds.has(id)).length;
  const extraCleanupCount = [...finalDiscardIds].filter((id) => !markedDiscardIds.has(id)).length;
  const cleanupComparison: CleanupComparisonDTO = {
    markedCount: markedDiscardIds.size,
    planCleanupCount: finalDiscardIds.size,
    netDifference: finalDiscardIds.size - markedDiscardIds.size,
    affectedCount: missedMarkedCount + extraCleanupCount,
    missedMarkedCount,
    extraCleanupCount
  };
  const normalizedDesiredFreeSlots = desiredFreeSlots === undefined
    ? undefined
    : Math.max(0, Number.isSafeInteger(desiredFreeSlots) ? desiredFreeSlots : 0);
  const requiredRelease = normalizedDesiredFreeSlots === undefined
    ? undefined
    : Math.max(0, capacityProjection.before.totalCount + normalizedDesiredFreeSlots - capacityProjection.after.capacity);
  const sections: ChecklistSectionDTO[] = [
    { id: "discard-normal", title: "D · 正常池", code: "D", pool: "normal", groups: groups.filter((group) => group.pool === "normal") },
    { id: "rescue-new", title: "E · 新弃置池", code: "E", pool: "new-garbage", groups: groups.filter((group) => group.pool === "new-garbage") },
    { id: "rescue-history", title: "E · 历史弃置池", code: "E", pool: "historical-garbage", groups: groups.filter((group) => group.pool === "historical-garbage") },
    { id: "rescue-combined", title: "E · 合并池", code: "E", pool: "combined", groups: groups.filter((group) => group.pool === "combined") }
  ];
  return {
    summary: {
      discardCode: null,
      rescueCode: null,
      discardGroupCount: plan.manifest.discardGroupCount,
      rescueGroupCount: plan.manifest.rescueGroupCount,
      roundtripWarnings: [],
      headerSourceValid: true,
      normalPoolCount: preview.normalPoolCount,
      initialGarbagePoolCount: preview.initialGarbagePoolCount,
      newDiscardCount: preview.newDiscardIds.length,
      rescuedFromNewDiscardCount: preview.rescuedFromNewDiscardIds.length,
      incidentalRestoreCount: preview.incidentalRestoreIds.length,
      finalNewDiscardCount: preview.finalNewDiscardIds.length,
      capacityProjection,
      protectedPresetConflictCount: plan.protectedPresetConflictCount,
      ...(plan.futureValueProtection ? { futureValueProtection: plan.futureValueProtection } : {}),
      ...(presetConflicts.size ? { presetConflicts: impact.decisions.filter(row => presetConflicts.has(items[row.row - 1]!.id))
        .map(({ row, suit, position, mainStat, subStatValues, matchedRuleNames }) =>
          ({ row, suit, position, mainStat, ...(subStatValues ? { subStatValues } : {}), matchedRuleNames })) } : {}),
      capacityForecast: forecastCapacity({
        profile: dropProfile,
        plan: {
          discard: discardShare?.groups.map(group => group.criteria) ?? [],
          rescue: rescueShare?.groups.map(group => group.criteria) ?? []
        },
        firstFullDrops: capacityProjection.after.freeSlots,
        ...(forecastReserve === undefined ? {} : { desiredFreeSlots: forecastReserve }),
        ...(horizonDrops === undefined ? {} : { horizonDrops, includeRetainedAtHorizon: false })
      }),
      cleanupComparison,
      retentionImpact: {
        percent: impact.percent, eligibleCount: impact.ids.size, budget: impact.budget,
        actualPercent: impact.ids.size ? [...finalDiscardIds].filter(id => impact.ids.has(id) && !presetConflicts.has(id)).length * 100 / impact.ids.size : 0,
        affectedItems: impact.decisions.filter(row => finalDiscardIds.has(items[row.row - 1]!.id) && impact.ids.has(items[row.row - 1]!.id) && !presetConflicts.has(items[row.row - 1]!.id))
          .map(({ row, suit, position, mainStat, mainValue, subStatValues, reason, reasonTags }) => ({ row, suit, position, mainStat, reason, ...(mainValue === undefined ? {} : { mainValue }), ...(subStatValues === undefined ? {} : { subStatValues }), ...(reasonTags === undefined ? {} : { reasonTags }) }))
      },
      ...(priority && strategyCounts ? {
        presetRulesPreserved: true as const,
        presetCoverage: {
          ...priority.presetCoverage,
          historicalRestoreCount: preview.incidentalRestoreIds.length
        },
        strategyRetention: { strategies: strategyCounts, releasedCount: strategyCounts.reduce((sum, entry) => sum + entry.releasedCount, 0) }
      } : {}),
      ...(normalizedDesiredFreeSlots === undefined ? {} : {
        desiredFreeSlots: normalizedDesiredFreeSlots,
        requiredRelease: requiredRelease ?? 0,
        desiredFreeSlotsReached: capacityProjection.discardCount >= (requiredRelease ?? 0)
      }),
      groups
    },
    checklist: {
      sections,
      expectedFinalDiscard: preview.finalNewDiscardIds.length,
      incidentalRestoreWarning: preview.incidentalRestoreIds.length
    }
  };
}

interface PriorityAnalysis {
  readonly strategies: readonly RetentionStrategySetting[];
  readonly eligible: ReadonlyMap<RetentionStrategyId, ReadonlySet<string>>;
  readonly presetCoverage: PresetCoverageDTO;
}

export class YuhunWorkflow {
  private items: YyxYuhun[] | null = null;
  private accountKey: string | null = null;
  private teamReports: readonly TeamCalculationReportDTO[] = [];
  private heroBases: ReadonlyMap<number, SnapshotHeroBase> = new Map();
  private summary: SnapshotSummaryDTO | null = null;
  private analysisKey: string | null = null;
  private analysis: AnalysisSummaryDTO | null = null;
  private yuhunDecisions: readonly YuhunDecisionRowDTO[] | null = null;
  private markedDiscardIds: ReadonlySet<string> | null = null;
  private impactEligibleIds: ReadonlySet<string> = new Set();
  private priorityAnalysis: PriorityAnalysis | null = null;
  private decision: SpeedDecisionReport | null = null;
  private decisionInput: Parameters<typeof decideSpeedCategories>[0] | null = null;
  private draftPlan: DecisionPlan | null = null;
  private planInput: Parameters<typeof buildDualFilterDrafts>[0] | null = null;
  private planSummary: PlanSummaryDTO | null = null;
  private checklist: ImportChecklistDTO | null = null;
  private simulation: SimulationSummaryDTO | null = null;
  private frequencyCache: ReturnType<typeof estimateSpeedCategoryFrequencies> | null = null;
  private comparisonCache: { readonly items: readonly YyxYuhun[]; readonly key: string; readonly result: PlanComparisonResult } | null = null;
  private readonly baselineCache = new Map<string, ReturnType<typeof calculateBaselineBundle>[number]>();
  private readonly decisionCache = new Map<string, SpeedDecisionReport>();
  private readonly planCache = new Map<string, {
    readonly plan: DecisionPlan;
    readonly summary: PlanSummaryDTO;
    readonly checklist: ImportChecklistDTO;
  }>();

  importSnapshot(json: unknown, sha256: string): SnapshotSummaryDTO {
    try {
      if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
        workflowFailure("snapshot", "INVALID_SHA256", "快照 SHA-256 必须是 64 位十六进制文本", "sha256");
      }
      const parsed = parseGameSnapshot(json);
      if (parsed.items.length > MAX_SNAPSHOT_ITEMS) {
        workflowFailure("snapshot", "ITEM_LIMIT_EXCEEDED", `快照御魂数量超过 ${MAX_SNAPSHOT_ITEMS} 件限制`, "data.hero_equips");
      }
      if (new Set(parsed.items.map(item => item.id)).size !== parsed.items.length) {
        workflowFailure("snapshot", "DUPLICATE_EQUIPMENT_ID", "快照含有重复的御魂 ID，无法逐件核对弃置与保护，请重新导出快照");
      }
      const key = parsed.accountKey ?? null;
      const continuesAccount = this.summary?.sha256 === sha256 || (key !== null && key === this.accountKey);
      this.resetSession();
      this.accountKey = key;
      this.items = [...parsed.items];
      this.heroBases = parsed.heroBases;
      this.summary = { ...snapshotSummary(parsed.items, sha256, parsed.format, parsed.heroBases.size), continuesAccount };
      return this.summary;
    } catch (error) {
      return sanitizeError("snapshot", error);
    }
  }

  analyze(input: AnalyzeInput): AnalysisSummaryDTO {
    if (this.items === null) workflowFailure("snapshot", "SNAPSHOT_REQUIRED", "请先导入 yyx 快照");
    const key = JSON.stringify(input);
    if (key === this.analysisKey && this.analysis !== null) return this.analysis;
    try {
      const templates: YuhunTemplate[] = [];
      const diagnosticsEnabled = input.diagnostics === true;
      const diagnosticStages: AnalysisDiagnosticsDTO["stages"][number][] = [];
      const diagnosticStage = (id: AnalysisDiagnosticsDTO["stages"][number]["id"], startedAt: number) => { if (diagnosticsEnabled) diagnosticStages.push({ id, elapsedMs: performanceNow() - startedAt }); };
      const performanceNow = () => performance.now();
      const level15 = this.items.filter(item => item.star === 6 && item.level === 15);
      const thresholds: DominanceThresholds = {};
      const frequencies = { sampleSize: this.items.filter(item => item.star === 6 && item.level === 0).length, categories: [] as { count: number }[] };
      const decision: SpeedDecisionReport = { sampleSize: frequencies.sampleSize, biasNotice: FREQUENCY_BIAS_NOTICE, budgetPerTenThousand: 0, expectedMissesPerTenThousand: 0, observedDiscardCount: 0, observedDiscardCoverage: null, tier0DiscardedCategoryCount: 0, tier1DiscardedCategoryCount: 0, categories: [] };
      const reasonCounts: Record<string, number> = {};
      const baselines: BaselineDTO[] = [];
      const decisionRowsStartedAt = performanceNow();
      const rules = input.rules ?? [];
      const retentionStrategies = input.retentionStrategies === undefined ? undefined : normalizeRetentionStrategies(input.retentionStrategies);
      const yuhunDecisions = buildYuhunDecisionRows(
        this.items,
        rules,
        input.teamReports ?? [],
        input.defaultDisposition ?? "retain",
        retentionStrategies
      );
      this.impactEligibleIds = new Set(yuhunDecisions.flatMap((row, index) =>
        row.disposition === "retain" && !row.teamSelected && !row.equipped && row.star === 6 && row.level === 0 && !row.locked && !row.garbage &&
        !(row.matchedRules ?? []).some(rule => rule.pool === "enhance") ? [this.items![index]!.id] : []));
      diagnosticStage("decision-rows", decisionRowsStartedAt);
      for (const row of yuhunDecisions) for (const tag of row.reasonTags ?? [row.reason]) increment(reasonCounts, tag);
      const markedDiscardIds = new Set<string>();
      const eligible = new Map<RetentionStrategyId, Set<string>>();
      const ruleCounts = new Map<string, number>();
      let coveredCount = 0, uncoveredCount = 0, strategyEligibleCount = 0;
      for (const [index, row] of yuhunDecisions.entries()) {
        if (row.locked || row.garbage) continue;
        const { id } = this.items[index]!;
        if (retentionStrategies !== undefined && row.matchedRules?.length) {
          coveredCount++;
          if (row.disposition === "discard") markedDiscardIds.add(id);
          for (const rule of row.matchedRules) ruleCounts.set(rule.id, (ruleCounts.get(rule.id) ?? 0) + 1);
          continue;
        }
        if (row.star !== 6 || row.level !== 0) continue;
        if (row.disposition === "discard") markedDiscardIds.add(id);
        if (retentionStrategies === undefined) continue;
        uncoveredCount++;
        if (row.retentionStrategyId === undefined) continue;
        const candidates = eligible.get(row.retentionStrategyId) ?? new Set<string>();
        candidates.add(id);
        eligible.set(row.retentionStrategyId, candidates);
        strategyEligibleCount++;
      }
      this.priorityAnalysis = retentionStrategies === undefined ? null : {
        strategies: retentionStrategies,
        eligible,
        presetCoverage: { rules: rules.map(rule => ({ ...rule, matchedCount: ruleCounts.get(rule.id) ?? 0 })), coveredCount, uncoveredCount }
      };
      this.analysis = {
        templates,
        baselines,
        thresholds,
        sampleSize: decision.sampleSize,
        categoryCount: decision.categories.length,
        observedDiscardCount: decision.observedDiscardCount,
        observedDiscardCoverage: decision.observedDiscardCoverage,
        expectedMissesPerTenThousand: decision.expectedMissesPerTenThousand,
        tier0CategoryCount: decision.tier0DiscardedCategoryCount,
        tier1CategoryCount: decision.tier1DiscardedCategoryCount,
        reasonCounts,
        impactEligibleCount: this.impactEligibleIds.size,
        ...(retentionStrategies === undefined ? {} : { strategyEligibleCount }),
        frequencyBiasNotice: "按当前库存及单件决策生成，不使用速度分类或风险档位。",
        inventoryCapacity: inventoryCapacity(this.items),
        markedDiscardProjection: projectCapacity(this.items, markedDiscardIds),
        ...(diagnosticsEnabled ? {
          diagnostics: {
            itemCount: this.items.length,
            level15Count: level15.length,
            level0SampleCount: frequencies.sampleSize,
            templateCount: templates.length,
            categoryCount: decision.categories.length,
            observedCategoryCount: frequencies.categories.filter((category) => category.count > 0).length,
            ruleCount: input.rules?.length ?? 0,
            teamReportCount: input.teamReports?.length ?? 0,
            teamEntityCount: (input.teamReports ?? []).reduce((sum, report) => sum + report.entities.length, 0),
            potentialEvidenceCount: (input.teamReports ?? []).reduce((sum, report) => sum + report.entities.reduce((entitySum, entity) => entitySum + (entity.potentialEvidence?.length ?? entity.potentialYuhunIds?.length ?? 0), 0), 0),
            potentialYuhunCount: new Set((input.teamReports ?? []).flatMap((report) => report.entities.flatMap((entity) => entity.potentialYuhunIds ?? entity.potentialEvidence?.map((entry) => entry.yuhunId) ?? []))).size,
            tier1CandidateCount: decision.tier1SelectionDiagnostics?.candidateCount ?? 0,
            tier1MaximumCoverage: decision.tier1SelectionDiagnostics?.maximumCoverage ?? 0,
            tier1TransitionCount: decision.tier1SelectionDiagnostics?.transitionCount ?? 0,
            tier1UpdatedStateCount: decision.tier1SelectionDiagnostics?.updatedStateCount ?? 0,
            stages: diagnosticStages
          }
        } : {})
      };
      this.teamReports = input.teamReports ?? [];
      this.planCache.clear();
      this.yuhunDecisions = yuhunDecisions;
      this.markedDiscardIds = markedDiscardIds;
      this.analysisKey = key;
      this.decision = decision;
      this.decisionInput = null;
      this.draftPlan = null;
      this.planInput = null;
      this.planSummary = null;
      this.checklist = null;
      this.simulation = null;
      return this.analysis;
    } catch (error) {
      return sanitizeError("analysis", error);
    }
  }

  queryInventory(query: InventoryQuery = {}): PageDTO<InventoryRowDTO> {
    if (this.items === null) workflowFailure("snapshot", "SNAPSHOT_REQUIRED", "请先导入 yyx 快照");
    const { page, pageSize, start } = pageBounds(query.page, query.pageSize);
    const search = query.search?.trim().toLocaleLowerCase() ?? "";
    let matchedIds: Set<string> | null = null;
    if (query.preview) {
      const requested = query.preview;
      const share = (criteria: readonly FilterCriteria[], planKind: "discard" | "enhance") => criteria.length ? filterShareFromDraft({ headerHex: "00".repeat(16), planKind, groups: criteria.map(filter => ({ name: "预演", criteria: filter })) }) : null;
      const preview = previewDualFilterShares({ items: this.items, discardShare: share(requested.discard, "discard"), rescueShare: share(requested.rescue, "enhance") });
      const matches = requested.code === "D" ? preview.discardMatch : requested.pool === "new-garbage" ? preview.rescueFromNewDiscardMatch : requested.pool === "historical-garbage" ? preview.incidentalRestoreMatch : preview.rescueMatch;
      matchedIds = new Set(matches?.groups.find(group => group.groupIndex === requested.index)?.matchedIds ?? []);
    }
    const filtered = this.items.filter((item) =>
      (matchedIds === null || matchedIds.has(item.id)) &&
      (query.level === undefined || item.level === query.level) &&
      (query.star === undefined || item.star === query.star) &&
      (query.garbage === undefined || item.garbage === query.garbage) &&
      (search === "" || item.name.toLocaleLowerCase().includes(search))
    );
    const rows = filtered.slice(start, start + pageSize).map(item => inventoryRow(item, this.items!.indexOf(item)));
    return { page, pageSize, total: filtered.length, rows };
  }

  comparePlans(query: PlanComparisonQuery): PlanComparisonDTO {
    if (this.items === null) workflowFailure("snapshot", "SNAPSHOT_REQUIRED", "请先导入御魂快照");
    const { page, pageSize, start } = pageBounds(query.page, query.pageSize);
    const key = JSON.stringify([query.base, query.next]);
    if (this.comparisonCache?.items !== this.items || this.comparisonCache.key !== key) {
      this.comparisonCache = { items: this.items, key, result: comparePlanCriteria(this.items, query.base, query.next) };
    }
    const { differences, counts, baseDiscardCount, nextDiscardCount } = this.comparisonCache.result;
    const criteria = query.criteria;
    // Inventory filters include locked items; locks affect plan execution only.
    const matched = criteria && Object.values(criteria).some(value => value.length > 0)
      ? new Set(matchFilterShare(filterShareFromDraft({ headerHex: "00".repeat(16), planKind: "discard", groups: [{ name: "筛选", criteria }] }), this.items.map(item => ({ ...item, lock: false }))).unionIds)
      : null;
    const search = query.search?.trim().toLocaleLowerCase() ?? "";
    const filter = query.filter ?? "changed";
    const indices: number[] = [];
    for (const [index, item] of this.items.entries()) {
      const difference = differences[index]!;
      if (filter === "changed" ? difference !== "extra-discard" && difference !== "extra-retain" : filter !== "all" && filter !== difference) continue;
      if (matched !== null && !matched.has(item.id)) continue;
      if (search !== "" && !item.name.toLocaleLowerCase().includes(search)) continue;
      indices.push(index);
    }
    const rows = indices.slice(start, start + pageSize).map((index): PlanComparisonRowDTO => {
      const difference = differences[index]!;
      return {
        ...inventoryRow(this.items![index]!, index), difference,
        baseDisposition: difference === "both-discard" || difference === "extra-retain" ? "discard" : "retain",
        nextDisposition: difference === "both-discard" || difference === "extra-discard" ? "discard" : "retain"
      };
    });
    return { page, pageSize, rows, total: indices.length, counts, baseDiscardCount, nextDiscardCount };
  }

  queryYuhunDetails(ids: readonly string[]): readonly TeamCalculationYuhunDTO[] {
    if (this.items === null) workflowFailure("snapshot", "SNAPSHOT_REQUIRED", "请先导入 yyx 快照");
    const requested = new Set(ids);
    const statEntries = (stats: Partial<Record<StatId, number>>) => Object.entries(stats).map(([stat, value]) => ({ stat: stat as StatId, value }));
    return this.items.filter((item) => requested.has(item.id)).map((item) => ({
      yuhunId: item.id,
      position: item.position,
      suit: item.name,
      mainStat: item.mainStat,
      mainStatLabel: STAT_LABELS[item.mainStat],
      mainValue: item.mainValue,
      level: item.level,
      star: item.star,
      subStats: statEntries(item.subStats),
      intrinsicStats: statEntries(item.intrinsicStats)
    }));
  }

  queryDecisions(query: DecisionQuery = {}): PageDTO<SpeedCategoryDecision> {
    if (this.decision === null) workflowFailure("analysis", "ANALYSIS_REQUIRED", "请先运行账号分析");
    const { page, pageSize, start } = pageBounds(query.page, query.pageSize);
    const search = query.search?.trim().toLocaleLowerCase() ?? "";
    const filtered = this.decision.categories.filter((entry) =>
      (query.disposition === undefined || entry.disposition === query.disposition) &&
      (query.riskTier === undefined || (query.riskTier === "none" ? entry.riskTier === null : entry.riskTier === query.riskTier)) &&
      (query.position === undefined || entry.category.position === query.position) &&
      (query.suitId === undefined || entry.suitId === query.suitId) &&
      (search === "" || entry.key.toLocaleLowerCase().includes(search) || entry.reason.toLocaleLowerCase().includes(search))
    );
    return { page, pageSize, total: filtered.length, rows: filtered.slice(start, start + pageSize) };
  }

  generatePlan(input: GeneratePlanInput): GeneratedPlanDTO {
    if (this.items === null || this.markedDiscardIds === null) workflowFailure("plan", "ANALYSIS_REQUIRED", "请先完成账号分析");
    try {
      // Matching does not depend on the account ID. This placeholder stays in
      // local semantic drafts; the UI omits it when calling the encode API.
      const headerHex = input.headerHex ?? "00".repeat(16);
      const priority = this.priorityAnalysis;
      const candidateCount = (this.analysis?.markedDiscardProjection.discardCount ?? 0) + (this.analysis?.strategyEligibleCount ?? 0);
      const desiredFreeSlots = input.desiredFreeSlots === undefined ? undefined : normalizeDesiredFreeSlots(input.desiredFreeSlots, candidateCount);
      const plannedDrops = input.plannedDrops ?? 0;
      if (!Number.isSafeInteger(plannedDrops) || plannedDrops < 0 || plannedDrops > DEFAULT_CAPACITY_MAX_DROPS) throw new Error(`计划获取件数须为 0 至 ${DEFAULT_CAPACITY_MAX_DROPS} 的整数`);
      const before = inventoryCapacity(this.items);
      if (input.retainedImpactPercent !== undefined && (!Number.isFinite(input.retainedImpactPercent) || input.retainedImpactPercent < 0 || input.retainedImpactPercent > 100)) throw new Error("允许影响比例必须在 0–100% 之间");
      const retainedImpactPercent = normalizeRetainedImpactPercent(input.retainedImpactPercent ?? 0);
      const impactBudget = retainedImpactBudget(this.impactEligibleIds.size, retainedImpactPercent);
      const reserve = input.longTermReserve ?? Math.max(1, desiredFreeSlots ?? 1);
      const limit = input.maximumRetainedPer100;
      if (plannedDrops && (!Number.isSafeInteger(reserve) || reserve < 1 || reserve > before.capacity)) throw new Error("长期预留空位须为仓容范围内的正整数");
      if (limit !== undefined && (!Number.isFinite(limit) || limit < 0 || limit > 100)) throw new Error("每百件平均净留上限须在 0 至 100 之间");
      const planInput = { headerHex, desiredFreeSlots, retainedImpactPercent, confirmed: input.staticPolicy.confirmed };
      const basePlanKey = JSON.stringify(planInput);
      const planKey = plannedDrops ? JSON.stringify([basePlanKey, plannedDrops, reserve, limit, input.previousGroups, input.previousPresetCounts]) : basePlanKey;
      let cached = this.planCache.get(planKey);
      if (!cached) {
        const items = this.items, marked = this.markedDiscardIds;
        const profile = buildCapacityDropProfile(items);
        const protection = buildFutureValueProtection(items, this.teamReports);
        const decisions = this.yuhunDecisions ?? [];
        const historicalDiscardIds = new Set(decisions.filter(row =>
          row.garbage && !row.locked && row.star === 6 && row.level === 0 && row.disposition === "discard"
        ).map(row => items[row.row - 1]!.id));
        const impact = { percent: retainedImpactPercent, ids: this.impactEligibleIds, budget: impactBudget, decisions };
        const previews = new Map<string, ReturnType<typeof previewGroups>>();
        type PreviousGroups = NonNullable<GeneratePlanInput["previousGroups"]>;
        const generateAt = (initialTarget: number | undefined, future: boolean, reuseSupplement?: PreviousGroups) => {
          const requiredRelease = initialTarget === undefined ? undefined : Math.max(0, before.totalCount + initialTarget - before.capacity);
          const plan = buildDecisionPlan(items, marked, headerHex, requiredRelease, this.impactEligibleIds, impactBudget, priority === null ? undefined : {
            tiers: priority.strategies.filter(strategy => strategy.enabled).map(({ id }) => priority.eligible.get(id) ?? new Set<string>()).reverse(),
            presetRules: priority.presetCoverage.rules,
            ...(initialTarget === undefined ? {} : { desiredFreeSlots: initialTarget })
          }, future ? { samples: profile.samples, historicalDiscardIds, includeHistoricalOnly: true } : undefined, {
            teamReports: this.teamReports, protection, ...(priority ? { retentionStrategies: priority.strategies } : {}),
            ...(reuseSupplement ? { reuseSupplement } : {})
          });
          const fingerprint = JSON.stringify([plan.discardDraft?.groups, plan.rescueDraft?.groups]);
          let preview = previews.get(fingerprint);
          if (!preview) {
            preview = previewGroups(plan, items, profile, marked, desiredFreeSlots, impact, priority ?? undefined, plannedDrops ? reserve : desiredFreeSlots, plannedDrops || undefined);
            previews.set(fingerprint, preview);
          }
          return { plan, ...preview };
        };
        cached = generateAt(desiredFreeSlots, false);
        if (plannedDrops > 0) {
          const baseline = cached.summary.capacityForecast!;
          let verifiedPrevious: ReturnType<typeof generateAt> | undefined;
          let previousPlan: NonNullable<PlanSummaryDTO["longTermGoal"]>["previousPlan"] = input.previousGroups ? "replaced" : "none";
          const evaluation = (summary: PlanSummaryDTO) => ({
            forecast: summary.capacityForecast!, ruleCount: summary.discardGroupCount + summary.rescueGroupCount,
            discardedCount: summary.capacityProjection!.discardCount,
            releasedByPriority: summary.strategyRetention?.strategies.map(s => s.releasedCount) ?? [],
            affectedCount: summary.retentionImpact!.affectedItems.length
          });
          if (input.previousGroups && priority) {
            const previous = input.previousGroups;
            const prefixSize = (pool: "discard" | "enhance", groups: PreviousGroups["discard"]) => {
              const expected = priority.presetCoverage.rules.filter(rule => rule.pool === pool).map(rule => ({ name: rule.label, criteria: rule.criteria }));
              const normalize = (list: PreviousGroups["discard"]) => JSON.stringify(filterShareFromDraft({ headerHex, planKind: pool, groups: [...list] }).groups);
              return normalize(groups.slice(0, expected.length)) === normalize(expected) ? expected.length : -1;
            };
            const d = prefixSize("discard", previous.discard), e = prefixSize("enhance", previous.rescue);
            if (d >= 0 && e >= 0 && d === input.previousPresetCounts?.[0] && e === input.previousPresetCounts?.[1] && previous.discard.length <= 60 && previous.rescue.length <= 60) {
              try {
                const prior = generateAt(desiredFreeSlots, true, { discard: previous.discard.slice(d), rescue: previous.rescue.slice(e) });
                if (!prior.summary.protectedPresetConflictCount && prior.summary.capacityForecast!.status !== "insufficient-sample") verifiedPrevious = prior;
                if (verifiedPrevious &&
                    (meetsLongTermGoal(prior.summary.capacityForecast!, plannedDrops, limit) === true ||
                    !preferLongTermCandidate(evaluation(cached.summary), evaluation(prior.summary), plannedDrops, limit))) {
                  cached = prior;
                  previousPlan = "reused";
                }
              } catch (error) {
                // A pair valid on its previous snapshot can fail today's protection checks.
                if (!(error instanceof DecisionPlanReuseError)) throw error;
              }
            }
          }
          if (!cached.summary.protectedPresetConflictCount && profile.sampleSize >= baseline.minimumSourceSampleSize &&
              !meetsLongTermGoal(cached.summary.capacityForecast!, plannedDrops, limit)) {
            const maximum = Math.min(before.capacity, before.capacity - before.totalCount +
              (this.analysis?.markedDiscardProjection.discardCount ?? 0) + Math.min(impactBudget, this.analysis?.strategyEligibleCount ?? impactBudget));
            const start = baseline.firstFullDrops;
            const guess = suggestLongTermFreeSlotTarget({ baseline, desiredFreeSlots: reserve, horizonDrops: plannedDrops, maximumInitialFreeSlots: maximum });
            searchLongTermQuotas(start, maximum, guess, target => {
              const candidate = generateAt(target, true);
              if (preferLongTermCandidate(evaluation(candidate.summary), evaluation(cached!.summary), plannedDrops, limit)) {
                cached = candidate;
                previousPlan = input.previousGroups ? "replaced" : "none";
              }
              return meetsLongTermGoal(candidate.summary.capacityForecast!, plannedDrops, limit) === true;
            });
          }
          if (verifiedPrevious && previousPlan === "replaced" &&
              !warrantsLongTermSwitch(evaluation(verifiedPrevious.summary), evaluation(cached.summary), plannedDrops, limit)) {
            cached = verifiedPrevious;
            previousPlan = "reused";
          }
          if (input.previousGroups && previousPlan === "replaced" && !cached.summary.protectedPresetConflictCount) {
            const matches = (draft: DecisionPlan["discardDraft"], groups: PreviousGroups["discard"]) =>
              JSON.stringify(draft ? filterShareFromDraft(draft).groups.map(({ name, criteria }) => ({ name, criteria })) : []) === JSON.stringify(groups);
            if (matches(cached.plan.discardDraft, input.previousGroups.discard) && matches(cached.plan.rescueDraft, input.previousGroups.rescue)) previousPlan = "reused";
          }
          cached = { ...cached, summary: { ...cached.summary, longTermGoal: {
            plannedDrops, reserve, previousPlan, candidatesChecked: previews.size,
            ...(limit === undefined ? {} : { maximumRetainedPer100: limit }),
            baselineFreeSlots: baseline.firstFullDrops,
            reached: !cached.summary.protectedPresetConflictCount && meetsLongTermGoal(cached.summary.capacityForecast!, plannedDrops, limit)
          } } };
        }
        if (this.planCache.size >= 12) this.planCache.delete(this.planCache.keys().next().value!);
        this.planCache.set(planKey, cached);
      }
      const { plan } = cached;
      this.draftPlan = { ...plan, manifest: { ...plan.manifest, policy: { ...plan.manifest.policy, confirmed: input.staticPolicy.confirmed } } };
      this.planInput = null;
      this.planSummary = cached.summary;
      this.checklist = cached.checklist;
      this.simulation = null;
      return {
        summary: cached.summary,
        discardDraft: plan.discardDraft,
        rescueDraft: plan.rescueDraft
      };
    } catch (error) {
      return sanitizeError("plan", error);
    }
  }

  runSimulation(
    sampleSize = 100_000,
    seed = 1,
    onProgress?: (completed: number, total: number) => void
  ): SimulationSummaryDTO {
    if (this.items === null || this.planInput === null) workflowFailure("simulation", "PLAN_REQUIRED", "请先生成并预演 D/E 双码");
    try {
      const report = simulateSpeedValidation({
        planInput: this.planInput,
        sourceItems: this.items,
        sampleSize,
        seed,
        ...(onProgress === undefined ? {} : { onProgress })
      });
      this.simulation = {
        report,
        tier0Passed: report.tier0MissCount === 0,
        selectedTierPassed: report.exactBudgetSatisfied && report.planDiscardIsDecisionDiscardSubset
      };
      return this.simulation;
    } catch (error) {
      return sanitizeError("simulation", error);
    }
  }

  buildImportChecklist(): ImportChecklistDTO {
    if (this.checklist === null) workflowFailure("reconciliation", "PLAN_REQUIRED", "请先生成并预演 D/E 双码");
    return this.checklist;
  }

  queryYuhunDecisions(query: YuhunDecisionQuery = {}): PageDTO<YuhunDecisionRowDTO> {
    if (this.yuhunDecisions === null) workflowFailure("analysis", "ANALYSIS_REQUIRED", "请先运行账号分析");
    const criteria = query.criteria;
    const matched = criteria && Object.values(criteria).some(values => values.length > 0)
      ? new Set(matchFilterShare({ format: "onmyoji-yuhun-filter", schemaVersion: 1, headerHex: "", planKind: "discard", planKindValue: 0, warnings: [], groups: [{ name: "筛选", raw: { typeMaskHex: "", optionMaskHex: "" }, criteria }] }, this.items ?? []).groups[0]?.matchedIds ?? [])
      : null;
    const { page, pageSize, start } = pageBounds(query.page, query.pageSize);
    const search = query.search?.trim().toLocaleLowerCase() ?? "";
    const suits = query.suits === undefined ? null : new Set(query.suits);
    const positions = query.positions === undefined ? null : new Set(query.positions);
    const stars = query.stars === undefined ? null : new Set(query.stars);
    const levels = query.levels === undefined ? null : new Set(query.levels);
    const mainStats = query.mainStats === undefined ? null : new Set(query.mainStats);
    const subStats = query.subStats === undefined ? null : new Set(query.subStats);
    const dispositions = query.dispositions === undefined ? null : new Set(query.dispositions);
    const reasons = query.reasons === undefined ? null : new Set(query.reasons);
    const filtered = this.yuhunDecisions.filter((entry) =>
      (matched === null || matched.has(this.items?.[entry.row - 1]?.id ?? "")) &&
      (query.disposition === undefined || entry.disposition === query.disposition) &&
      (query.position === undefined || entry.position === query.position) &&
      (suits === null || suits.has(entry.suit)) &&
      (positions === null || positions.has(entry.position)) &&
      (stars === null || stars.has(entry.star)) &&
      (levels === null || levels.has(entry.level)) &&
      (mainStats === null || mainStats.has(entry.mainStat)) &&
      (subStats === null || entry.subStats.some((stat) => subStats.has(stat))) &&
      (dispositions === null || dispositions.has(entry.disposition)) &&
      (reasons === null || (reasons.size > 0 && (query.reasonMode === "and"
        ? [...reasons].every((tag) => (entry.reasonTags ?? [entry.reason]).includes(tag))
        : (entry.reasonTags ?? [entry.reason]).some((tag) => reasons.has(tag))))) &&
      (search === "" || entry.suit.toLocaleLowerCase().includes(search) || (entry.reasonTags ?? [entry.reason]).some((tag) => tag.toLocaleLowerCase().includes(search)))
    );
    return { page, pageSize, total: filtered.length, rows: filtered.slice(start, start + pageSize) };
  }

  queryYuhunDecisionFacets(): YuhunDecisionFacetsDTO {
    if (this.yuhunDecisions === null) workflowFailure("analysis", "ANALYSIS_REQUIRED", "请先运行账号分析");
    const suits = new Set<string>();
    const positions = new Set<number>();
    const stars = new Set<number>();
    const levels = new Set<number>();
    const mainStats = new Set<StatId>();
    const subStats = new Set<StatId>();
    const dispositions = new Set<"discard" | "retain">();
    const reasons = new Set<string>();
    for (const entry of this.yuhunDecisions) {
      suits.add(entry.suit);
      positions.add(entry.position);
      stars.add(entry.star);
      levels.add(entry.level);
      mainStats.add(entry.mainStat);
      for (const stat of entry.subStats) subStats.add(stat);
      dispositions.add(entry.disposition);
      for (const tag of entry.reasonTags ?? [entry.reason]) reasons.add(tag);
    }
    return {
      suits: [...suits].sort((left, right) => left.localeCompare(right)),
      positions: [...positions].sort((left, right) => left - right),
      stars: [...stars].sort((left, right) => left - right),
      levels: [...levels].sort((left, right) => left - right),
      mainStats: [...mainStats].sort(),
      subStats: [...subStats].sort(),
      dispositions: [...dispositions].sort(),
      reasons: [...reasons].sort((left, right) => left.localeCompare(right))
    };
  }

  calculateTeamTargets(
    requests: readonly TeamCalculationRequest[],
    onProgress?: (progress: TeamCalculationProgress) => void,
    onReport?: (report: TeamCalculationReportDTO) => void
  ): readonly TeamCalculationReportDTO[] {
    if (this.items === null) workflowFailure("snapshot", "SNAPSHOT_REQUIRED", "请先导入游戏快照");
    if (this.heroBases.size === 0) {
      workflowFailure("targets", "HERO_BASES_REQUIRED", "快照中没有可用于计算的式神面板", "heroes");
    }
    if (!Array.isArray(requests) || requests.length === 0) {
      workflowFailure("targets", "NO_TEAM_TARGET", "至少启用一个阵容或手动搭配目标", "requests");
    }
    try {
      return calculateTeamTargetBatch(requests, this.items, this.heroBases, onProgress, onReport);
    } catch (error) {
      return sanitizeError("targets", error);
    }
  }

  estimateTeamCalculationWork(requests: readonly TeamCalculationRequest[]) {
    if (this.items === null) workflowFailure("snapshot", "SNAPSHOT_REQUIRED", "请先导入游戏快照");
    if (!Array.isArray(requests) || requests.length === 0) {
      workflowFailure("targets", "NO_TEAM_TARGET", "至少启用一个阵容或手动搭配目标", "requests");
    }
    return requests.map((request) => estimateTeamCalculationWork(request, this.items!));
  }

  getGateState(): Readonly<Record<string, boolean>> {
    const impact = this.planSummary?.retentionImpact;
    const strategy = this.planSummary?.strategyRetention;
    const extra = this.planSummary?.cleanupComparison?.extraCleanupCount;
    const affectedIds = new Set<string>();
    const affectedByStrategy = new Map<RetentionStrategyId, number>();
    const verifiedImpact = impact !== undefined && extra !== undefined &&
      impact.eligibleCount === this.impactEligibleIds.size && impact.percent === normalizeRetainedImpactPercent(impact.percent) &&
      impact.budget === retainedImpactBudget(impact.eligibleCount, impact.percent) && extra <= impact.budget &&
      impact.affectedItems.length === extra && impact.affectedItems.every(({ row }) => {
        const id = this.items?.[row - 1]?.id;
        if (id === undefined || !this.impactEligibleIds.has(id) || affectedIds.has(id)) return false;
        affectedIds.add(id);
        if (this.priorityAnalysis === null) return true;
        const strategyId = this.yuhunDecisions?.[row - 1]?.retentionStrategyId;
        if (strategyId === undefined || !this.priorityAnalysis.eligible.get(strategyId)?.has(id)) return false;
        affectedByStrategy.set(strategyId, (affectedByStrategy.get(strategyId) ?? 0) + 1);
        return true;
      });
    return {
      snapshotValid: this.summary !== null,
      targetsAndThresholdsValid: this.analysis !== null,
      staticPolicyConfirmed: this.draftPlan?.manifest.policy.confirmed === true,
      headerSourceValid: this.planSummary?.headerSourceValid === true,
      groupLimitValid: this.planSummary !== null && this.planSummary.discardGroupCount <= 60 && this.planSummary.rescueGroupCount <= 60,
      roundtripValid: this.planSummary?.roundtripWarnings.length === 0,
      previewComplete: this.planSummary !== null,
      retainedItemsProtected: this.planSummary?.protectedPresetConflictCount === 0 && verifiedImpact && (this.priorityAnalysis === null ||
        (this.planSummary?.presetRulesPreserved === true && this.planSummary.presetCoverage?.historicalRestoreCount === this.planSummary.incidentalRestoreCount &&
          strategy?.releasedCount === extra && strategy?.strategies.every(entry => entry.releasedCount === (affectedByStrategy.get(entry.id) ?? 0)) === true)),
    };
  }

  resetSession(): void {
    this.items = null;
    this.teamReports = [];
    this.accountKey = null;
    this.heroBases = new Map();
    this.summary = null;
    this.analysisKey = null;
    this.analysis = null;
    this.yuhunDecisions = null;
    this.markedDiscardIds = null;
    this.impactEligibleIds = new Set();
    this.priorityAnalysis = null;
    this.decision = null;
    this.decisionInput = null;
    this.draftPlan = null;
    this.planInput = null;
    this.planSummary = null;
    this.checklist = null;
    this.simulation = null;
    this.frequencyCache = null;
    this.comparisonCache = null;
    this.baselineCache.clear();
    this.decisionCache.clear();
    this.planCache.clear();
  }
}

export function createWorkflow(): YuhunWorkflow {
  return new YuhunWorkflow();
}
