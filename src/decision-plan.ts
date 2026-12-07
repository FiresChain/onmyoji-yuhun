import { calculateCleanupQuota } from "./capacity.js";
import { buildFutureValueProtection, futureValueDiscardGuard, validateFutureValueProtection, type FutureValueProtection } from "./future-value-protection.js";
import { filterShareFromDraft, previewDualFilterShares, validateGroupName, type DualFilterDrafts, DEFAULT_STATIC_RETENTION_POLICY, MAX_FILTER_GROUPS } from "./rules.js";
import { optimizeDecisionRules, type FutureCleanupEvidence, type PriorityPlanInput } from "./filter-optimization.js";
import { compileFilterCriteria, matchFilterShare } from "./matcher.js";
import type { RetentionStrategySetting } from "./retention-strategies.js";
import type { TeamCalculationReportDTO } from "./team-calculation.js";
import type { YuhunFilterDraft, YuhunFilterDraftGroup } from "./types.js";
import type { YyxYuhun } from "./yyx.js";
import { activeUpgradeYuhunIds, selectedTeamYuhunIds, type AnalysisRuleInput } from "./yuhun-decision.js";

export interface DecisionPlan extends Omit<DualFilterDrafts, "decision"> {
  readonly protectedPresetConflictCount: number;
  readonly protectedPresetConflictIds: readonly string[];
  readonly protectedPresetSelectedConflictCount: number;
  readonly protectedPresetUpgradeConflictCount: number;
  readonly protectedPresetEquippedConflictCount: number;
  readonly futureValueProtection?: Omit<FutureValueProtection, "protectedDrops"> & {
    readonly presetFutureRiskRuleCount: number;
    readonly presetFutureRiskRuleNames: readonly string[];
  };
}

export class DecisionPlanReuseError extends Error {
  constructor(message: string) {
    super(`旧双码无法复用：${message}`);
    this.name = "DecisionPlanReuseError";
  }
}

export interface DecisionPlanProtectionOptions {
  readonly teamReports?: readonly TeamCalculationReportDTO[];
  readonly retentionStrategies?: readonly RetentionStrategySetting[];
  readonly protection?: FutureValueProtection;
  readonly reuseSupplement?: {
    readonly discard: readonly YuhunFilterDraftGroup[];
    readonly rescue: readonly YuhunFilterDraftGroup[];
  };
}
export interface DecisionPlanFutureRanking {
  /** Complete collection of +0 drop samples, retaining the source inventory ID. */
  readonly samples: readonly YyxYuhun[];
  readonly historicalDiscardIds: ReadonlySet<string>;
  readonly includeHistoricalOnly?: boolean;
}

function draft(headerHex: string, kind: "discard" | "enhance", groups: YuhunFilterDraftGroup[]): YuhunFilterDraft | null {
  return groups.length ? { headerHex, planKind: kind, groups } : null;
}

const criteriaFor = (filterDraft: YuhunFilterDraft | null) => filterDraft === null ? [] : filterShareFromDraft(filterDraft).groups.map(group => group.criteria);

function collectFutureEvidence(
  items: readonly YyxYuhun[], ranking: DecisionPlanFutureRanking,
  presets: readonly (YuhunFilterDraft | null)[]
): FutureCleanupEvidence | undefined {
  if (ranking.historicalDiscardIds.size === 0) return undefined;
  const source = new Map(items.map(item => [item.id, item]));
  const presetMatches = presets.flatMap(preset => preset === null ? [] : filterShareFromDraft(preset).groups.map(group => compileFilterCriteria(group.criteria)));
  const historicalIds = new Set<string>();
  const historicalDiscardIds = new Set<string>();
  const protectedDrops: YyxYuhun[] = [];
  for (const sample of ranking.samples) {
    const original = source.get(sample.id);
    if (!original || (!original.garbage && !original.lock) || presetMatches.some(matches => matches(sample))) continue;
    if (original.lock) protectedDrops.push(sample);
    else {
      historicalIds.add(sample.id);
      if (ranking.historicalDiscardIds.has(sample.id)) historicalDiscardIds.add(sample.id);
    }
  }
  return historicalDiscardIds.size ? { historicalIds, historicalDiscardIds, protectedDrops, includeHistoricalOnly: ranking.includeHistoricalOnly ?? false } : undefined;
}

/** Build current-inventory-safe rules, preferring additional coverage where past drops support it. */
export function buildDecisionPlan(
  items: readonly YyxYuhun[], discardIds: ReadonlySet<string>, headerHex: string, requiredRelease = Infinity,
  impactIds: ReadonlySet<string> = new Set(), impactBudget = 0,
  priority?: PriorityPlanInput & { readonly presetRules: readonly AnalysisRuleInput[]; readonly desiredFreeSlots?: number },
  futureRanking?: DecisionPlanFutureRanking,
  options?: DecisionPlanProtectionOptions
): DecisionPlan {
  if (!/^[0-9a-f]{32}$/i.test(headerHex)) throw new Error("Header 必须是 16 字节十六进制");
  if (requiredRelease !== Infinity && (!Number.isSafeInteger(requiredRelease) || requiredRelease < 0)) throw new Error("清理目标必须为非负整数");
  const reports = options?.teamReports ?? [];
  const selected = selectedTeamYuhunIds(reports);
  const equipped = new Set(items.filter(item => item.equipped).map(item => item.id));
  const hardProtected = new Set([...selected, ...equipped]);
  const protection = options === undefined && !futureRanking?.includeHistoricalOnly ? undefined : options?.protection ?? buildFutureValueProtection(items, reports);
  const reused = options?.reuseSupplement;
  const failCoverage = (message: string): never => {
    if (reused !== undefined) throw new DecisionPlanReuseError(message);
    throw new Error(`双码覆盖验证失败：${message}`);
  };
  const domain = items.filter(item => !item.lock && !item.garbage && item.star === 6 && item.level <= 2);
  const wanted = new Set(domain.filter(item => item.level === 0 && discardIds.has(item.id) && !hardProtected.has(item.id)).map(item => item.id));
  if (!Number.isSafeInteger(impactBudget) || impactBudget < 0) throw new Error("允许影响数量必须为非负整数");
  const eligibleImpact = new Set(domain.filter(item => item.level === 0 && !wanted.has(item.id) && impactIds.has(item.id) && !hardProtected.has(item.id)).map(item => item.id));
  const previewDrafts = (discard: YuhunFilterDraft | null, rescue: YuhunFilterDraft | null) => previewDualFilterShares({
    items, discardShare: discard && filterShareFromDraft(discard), rescueShare: rescue && filterShareFromDraft(rescue)
  });
  const baseDiscard: YuhunFilterDraftGroup[] = [], baseRescue: YuhunFilterDraftGroup[] = [];
  for (const { label, criteria, pool } of priority?.presetRules ?? []) {
    validateGroupName(label);
    (pool === "discard" ? baseDiscard : baseRescue).push({ name: label, criteria });
  }
  if (baseDiscard.length > MAX_FILTER_GROUPS || baseRescue.length > MAX_FILTER_GROUPS) throw new Error("预设 D 码和 E 码各最多允许 60 条规则");
  const originalDiscardDraft = draft(headerHex, "discard", baseDiscard);
  const originalRescueDraft = draft(headerHex, "enhance", baseRescue);
  const basePreview = originalDiscardDraft || originalRescueDraft ? previewDrafts(originalDiscardDraft, originalRescueDraft) : null;
  const baseDiscardIds = new Set(basePreview?.finalNewDiscardIds);
  const activeUpgrade = baseDiscardIds.size === 0 ? new Set<string>() : activeUpgradeYuhunIds(items, reports, options?.retentionStrategies);
  const protectedPresetSelectedConflictCount = [...baseDiscardIds].filter(id => selected.has(id)).length;
  const protectedPresetUpgradeConflictCount = [...baseDiscardIds].filter(id => activeUpgrade.has(id)).length;
  const protectedPresetEquippedConflictCount = [...baseDiscardIds].filter(id => equipped.has(id)).length;
  const protectedPresetConflictIds = [...baseDiscardIds].filter(id => hardProtected.has(id) || activeUpgrade.has(id));
  const protectedPresetConflictCount = protectedPresetConflictIds.length;
  // Only uncovered normal items are optimization targets. Make original D
  // drops look historical to the optimizer so appended E cannot undo them.
  let baseSixStarCount = 0, remainingSixStarCount = 0, remainingLevel15Count = 0;
  const supplementItems = priority ? items.map(item => {
    const discarded = baseDiscardIds.has(item.id);
    if (item.star === 6) {
      if (discarded) baseSixStarCount++;
      else {
        remainingSixStarCount++;
        if (item.level === 15) remainingLevel15Count++;
      }
    }
    return discarded ? { ...item, garbage: true } : item;
  }) : items;
  const baseCovered = new Set(basePreview?.newDiscardIds);
  if (originalRescueDraft) for (const id of matchFilterShare(filterShareFromDraft(originalRescueDraft), items.filter(item => !item.garbage)).unionIds) baseCovered.add(id);
  const supplementalTargets = new Set([...wanted].filter(id => !baseCovered.has(id)));
  const tiers = priority?.tiers.map(tier => new Set([...tier].filter(id => eligibleImpact.has(id) && !baseCovered.has(id))));
  const supplementQuota = priority?.desiredFreeSlots === undefined
    ? Math.max(0, requiredRelease - baseSixStarCount)
    : calculateCleanupQuota({ totalCount: remainingSixStarCount, level15Count: remainingLevel15Count, desiredFreeSlots: priority.desiredFreeSlots }).requiredRelease;
  const presetDiscard = criteriaFor(originalDiscardDraft), presetRescue = criteriaFor(originalRescueDraft);
  const optimized = reused === undefined ? optimizeDecisionRules(
    supplementItems, supplementalTargets, supplementQuota, eligibleImpact, impactBudget,
    tiers === undefined ? undefined : { tiers },
    { discard: MAX_FILTER_GROUPS - baseDiscard.length, rescue: MAX_FILTER_GROUPS - baseRescue.length },
    futureRanking && (supplementQuota > 0 || futureRanking.includeHistoricalOnly) ? collectFutureEvidence(items, futureRanking, [originalDiscardDraft, originalRescueDraft]) : undefined,
    protection === undefined ? undefined : { protection, presetDiscard, presetRescue }
  ) : { ...reused, cellCount: reused.discard.length + reused.rescue.length, activeTierCount: 0 };
  if (baseDiscard.length + optimized.discard.length > MAX_FILTER_GROUPS || baseRescue.length + optimized.rescue.length > MAX_FILTER_GROUPS) failCoverage("D 码和 E 码各最多允许 60 条规则");
  if (reused !== undefined && [...reused.discard, ...reused.rescue].some(group =>
    group.criteria?.stars?.length !== 1 || group.criteria.stars[0] !== 6 || group.criteria.levelRanges?.length !== 1 || group.criteria.levelRanges[0] !== "0-2"
  )) failCoverage("旧追加规则超出六星 +0～+2 范围");
  const discardDraft = draft(headerHex, "discard", [...baseDiscard, ...optimized.discard]);
  const rescueDraft = draft(headerHex, "enhance", [...baseRescue, ...optimized.rescue]);
  if (!baseDiscard.every((group, i) => discardDraft?.groups[i] === group) || !baseRescue.every((group, i) => rescueDraft?.groups[i] === group)) failCoverage("预设规则发生改变");
  const preview = previewDrafts(discardDraft, rescueDraft);
  const extraDiscard = preview.finalNewDiscardIds.filter(id => !baseDiscardIds.has(id));
  const affected = extraDiscard.filter(id => !supplementalTargets.has(id));
  const allowed = tiers === undefined ? eligibleImpact : new Set(tiers.slice(0, optimized.activeTierCount).flatMap(tier => [...tier]));
  const cleanupDomain = new Set(domain.filter(item => item.level === 0).map(item => item.id));
  const finalDiscard = new Set(preview.finalNewDiscardIds);
  if (reused !== undefined && affected.length > 0) failCoverage("旧规则会弃置本次保留御魂");
  if (affected.length > impactBudget || affected.some(id => !allowed.has(id)) || extraDiscard.some(id => !cleanupDomain.has(id) || hardProtected.has(id))) failCoverage("额外规则超出允许影响范围或数量");
  if ([...baseCovered].some(id => finalDiscard.has(id) !== baseDiscardIds.has(id))) failCoverage("额外规则改变了预设清理结果");
  const baseRestoredIds = new Set(basePreview?.incidentalRestoreIds);
  if (preview.incidentalRestoreIds.length !== baseRestoredIds.size || preview.incidentalRestoreIds.some(id => !baseRestoredIds.has(id))) failCoverage("额外规则改变了历史弃置御魂的捞回结果");
  if (protection !== undefined && !validateFutureValueProtection(protection, criteriaFor(discardDraft).slice(baseDiscard.length), criteriaFor(rescueDraft), presetDiscard)) failCoverage("额外规则会弃置高价值形态");
  const presetGuard = protection === undefined || presetDiscard.length === 0 ? null : futureValueDiscardGuard(protection, presetRescue);
  const presetFutureRiskRuleNames = presetGuard === null ? [] : baseDiscard.filter((_, index) => !presetGuard(presetDiscard[index]!)).map(group => group.name);
  const futureValueProtection = protection === undefined ? undefined : {
    targetShapeCount: protection.targetShapeCount,
    lockedShapeCount: protection.lockedShapeCount,
    equippedShapeCount: protection.equippedShapeCount,
    legacyTargetCount: protection.legacyTargetCount,
    presetFutureRiskRuleCount: presetFutureRiskRuleNames.length,
    presetFutureRiskRuleNames
  };
  const dCount = discardDraft?.groups.length ?? 0, eCount = rescueDraft?.groups.length ?? 0;
  return { discardDraft, rescueDraft, protectedPresetConflictCount, protectedPresetConflictIds, protectedPresetSelectedConflictCount, protectedPresetUpgradeConflictCount, protectedPresetEquippedConflictCount, ...(futureValueProtection === undefined ? {} : { futureValueProtection }), manifest: { policy: DEFAULT_STATIC_RETENTION_POLICY, discardSuitIds: [], protectedSuitIds: [], discardGroupCount: dCount, rescueGroupCount: eCount, decisionRescueGroupCount: eCount, staticRescueGroupCount: 0, decisionCellCount: optimized.cellCount, discardDomainDecisionCellCount: domain.length, requiredDecisionRetainCellCount: domain.length - wanted.size - affected.length, auditedDecisionRetainCellCount: domain.length - wanted.size - affected.length, groups: [...(discardDraft?.groups ?? []).map((group, i) => ({ name: group.name, kind: "discard-domain" as const, description: i < baseDiscard.length ? "预设弃置规则" : "按本次分析生成的低等级清理规则" })), ...(rescueDraft?.groups ?? []).map((group, i) => ({ name: group.name, kind: "decision" as const, description: i < baseRescue.length ? "预设捞回规则" : "保护额度外保留项及无法区分的高价值形态" }))] } };
}
