import { matchFilterShare } from "./matcher.js";
import { filterShareFromDraft } from "./rules.js";
import { canonicalYuhunName } from "./mappings.js";
import type { RetentionStrategyId, RetentionStrategySetting } from "./retention-strategies.js";
import type { FilterCriteria, StatId, YuhunFilterShare } from "./types.js";
import type { TeamCalculationPieceDTO, TeamCalculationPotentialEvidenceDTO, TeamCalculationReportDTO, TeamCalculationYuhunDTO } from "./team-calculation.js";
import type { YyxYuhun } from "./yyx.js";
import type { YuhunPotentialStrategy } from "./yuhun-potential.js";

export type YuhunDecisionDisposition = "discard" | "retain";

export interface AnalysisRuleInput {
  readonly id: string;
  readonly pool: "discard" | "enhance";
  readonly label: string;
  readonly criteria: FilterCriteria;
}

export interface YuhunPotentialTarget {
  readonly comparisonNote?: string;
  readonly requiresNewSubstat?: boolean;
  readonly equivalentSuit?: boolean;
  readonly teamId?: string;
  readonly entityIndex?: number;
  readonly position: number;
  readonly teamLabel: string;
  readonly shikigamiName: string;
  readonly metricName: string;
  readonly score: number | null;
  readonly strategy: YuhunPotentialStrategy;
  readonly statesEvaluated: number;
  readonly referenceSuit: string | null;
  readonly referenceLevel: number | null;
  readonly exactEmbryo: boolean;
  readonly candidate: YuhunPotentialPieceDTO | null;
  readonly reference: YuhunPotentialPieceDTO | null;
  readonly upperScore: number | null;
  readonly baselineScore: number | null;
}

/** Display-only attributes for a private, in-browser potential-yuhun comparison. */
export interface YuhunPotentialPieceDTO {
  readonly position: number;
  readonly suit: string;
  readonly mainStat: StatId;
  readonly mainStatLabel: string;
  readonly mainValue?: number;
  readonly level: number;
  readonly star: number;
  readonly subStats?: readonly { readonly stat: StatId; readonly value: number }[];
  readonly intrinsicStats?: readonly { readonly stat: StatId; readonly value: number }[];
}

/** A privacy-safe, one-row-per-yuhun decision DTO. It intentionally omits the raw item ID. */
export interface YuhunDecisionRowDTO {
  readonly row: number;
  readonly suit: string;
  readonly position: number;
  readonly star: number;
  readonly level: number;
  readonly mainStat: StatId;
  readonly subStats: readonly StatId[];
  readonly mainValue?: number;
  readonly subStatValues?: readonly { stat: StatId; value: number }[];
  readonly intrinsicStats?: readonly { stat: StatId; value: number }[];
  readonly initialSubStatCount: number | null;
  readonly locked: boolean;
  readonly garbage: boolean;
  readonly disposition: YuhunDecisionDisposition;
  readonly teamSelected?: true;
  readonly equipped?: true;
  readonly retentionStrategyId?: RetentionStrategyId;
  readonly reason: string;
  readonly reasonTags?: readonly string[];
  readonly matchedRules?: readonly AnalysisRuleInput[];
  readonly matchedRuleNames: readonly string[];
  readonly potentialTargets: readonly YuhunPotentialTarget[];
}

export function selectedTeamYuhunIds(reports: readonly TeamCalculationReportDTO[]): ReadonlySet<string> {
  const selected = new Set<string>();
  for (const report of reports) {
    for (const id of report.reservedYuhunIds ?? []) selected.add(id);
    for (const entity of report.entities) {
      if (entity.status !== "success") continue;
      for (const piece of entity.pieces) if (piece.yuhunId !== undefined) selected.add(piece.yuhunId);
    }
  }
  return selected;
}

function upgradeStrategy(item: YyxYuhun, evidence: Pick<TeamCalculationPotentialEvidenceDTO, "requiresNewSubstat" | "referenceSuit" | "equivalentSuit">): RetentionStrategyId | undefined {
  if (evidence.requiresNewSubstat === true) return "new-substat";
  if (evidence.requiresNewSubstat !== false || evidence.referenceSuit === null) return undefined;
  const equivalentSuit = evidence.equivalentSuit ?? canonicalYuhunName(item.name) !== canonicalYuhunName(evidence.referenceSuit);
  return equivalentSuit ? "equivalent-suit" : "direct-improvement";
}

export function activeUpgradeYuhunIds(
  items: readonly YyxYuhun[], reports: readonly TeamCalculationReportDTO[], settings?: readonly RetentionStrategySetting[]
): ReadonlySet<string> {
  const source = new Map(items.map(item => [item.id, item]));
  const enabled = new Set(settings?.filter(setting => setting.enabled).map(setting => setting.id));
  const ids = new Set<string>();
  for (const report of reports) for (const entity of report.entities) {
    if (entity.status !== "success") continue;
    for (const evidence of entity.potentialEvidence ?? []) {
      if (evidence.strategy !== "upgrade-upper-bound" || evidence.upperScore === null || evidence.baselineScore === null || evidence.upperScore <= evidence.baselineScore) continue;
      const item = source.get(evidence.yuhunId);
      if (item === undefined) continue;
      const strategy = upgradeStrategy(item, evidence);
      if (settings === undefined || strategy === undefined || enabled.has(strategy)) ids.add(item.id);
    }
  }
  return ids;
}

function emptyRuleMatches(): { discard: string[]; enhance: string[] } {
  return { discard: [], enhance: [] };
}

function potentialPiece(item: TeamCalculationYuhunDTO | TeamCalculationPieceDTO | null): YuhunPotentialPieceDTO | null {
  if (item === null) return null;
  return {
    position: item.position,
    suit: item.suit,
    mainStat: item.mainStat,
    mainStatLabel: item.mainStatLabel,
    ...(item.mainValue === undefined ? {} : { mainValue: item.mainValue }),
    level: item.level,
    star: item.star,
    ...(item.subStats === undefined ? {} : { subStats: item.subStats }),
    ...(item.intrinsicStats === undefined ? {} : { intrinsicStats: item.intrinsicStats })
  };
}

function ruleShare(rule: AnalysisRuleInput): YuhunFilterShare {
  return {
    format: "onmyoji-yuhun-filter",
    schemaVersion: 1,
    headerHex: "",
    planKind: rule.pool,
    planKindValue: rule.pool === "discard" ? 0 : 1,
    groups: [{
      name: rule.label,
      raw: { typeMaskHex: "", optionMaskHex: "" },
      criteria: rule.criteria
    }],
    warnings: []
  };
}

function potentialTargetsByItem(
  reports: readonly TeamCalculationReportDTO[],
  excluded?: ReadonlyMap<string, unknown>
): ReadonlyMap<string, readonly YuhunPotentialTarget[]> {
  const result = new Map<string, YuhunPotentialTarget[]>();
  for (const report of reports) {
    for (const entity of report.entities) {
      if (entity.status !== "success") continue;
      const evidence = entity.potentialEvidence ?? (entity.potentialYuhunIds ?? []).map((yuhunId) => ({
        yuhunId,
        strategy: "candidate-build" as const,
        position: 0,
        referenceSuit: null,
        referenceYuhunId: null,
        referenceLevel: null,
        statesEvaluated: 0,
        upperScore: null,
        baselineScore: entity.score,
        exactEmbryo: false
      }));
      const improvementEvidence = evidence.filter((entry) => entry.strategy === "upgrade-upper-bound");
      if (improvementEvidence.length === 0) continue;
      for (const entry of improvementEvidence) {
        if (excluded?.has(entry.yuhunId)) continue;
        const reference = entry.strategy === "candidate-build"
          ? null
          : entry.referenceYuhunId === undefined || entry.referenceYuhunId === null
          ? entity.pieces.find((item) => item.position === entry.position) ?? null
          : entity.pieces.find((item) => item.yuhunId === entry.referenceYuhunId) ?? null;
        const target: YuhunPotentialTarget = {
          ...("comparisonNote" in entry && typeof entry.comparisonNote === "string" ? { comparisonNote: entry.comparisonNote } : {}),
          ...("requiresNewSubstat" in entry && typeof entry.requiresNewSubstat === "boolean" ? { requiresNewSubstat: entry.requiresNewSubstat } : {}),
          ...("equivalentSuit" in entry && typeof entry.equivalentSuit === "boolean" ? { equivalentSuit: entry.equivalentSuit } : {}),
          teamId: report.id,
          entityIndex: entity.entityIndex,
          position: entry.position,
          teamLabel: report.label,
          shikigamiName: entity.shikigamiName,
          metricName: entity.metricName,
          score: entity.score,
          strategy: entry.strategy,
          statesEvaluated: entry.statesEvaluated,
          referenceSuit: entry.referenceSuit,
          referenceLevel: entry.referenceLevel,
          exactEmbryo: entry.exactEmbryo,
          candidate: potentialPiece(entity.potentialYuhunDetails?.find((item) => item.yuhunId === entry.yuhunId) ?? null),
          reference: potentialPiece(reference),
          upperScore: entry.upperScore,
          baselineScore: entry.baselineScore
        };
        const id = entry.yuhunId;
        const values = result.get(id) ?? [];
        const duplicate = values.some((value) =>
          value.teamId === target.teamId &&
          value.entityIndex === target.entityIndex &&
          value.position === target.position &&
          value.metricName === target.metricName &&
          value.strategy === target.strategy
        );
        if (!duplicate) values.push(target);
        result.set(id, values);
      }
    }
  }
  return result;
}

/**
 * Keep selected lineup pieces, then resolve explicit rules and improvement evidence.
 */
export function buildYuhunDecisionRows(
  items: readonly YyxYuhun[],
  rules: readonly AnalysisRuleInput[],
  teamReports: readonly TeamCalculationReportDTO[],
  defaultDisposition: YuhunDecisionDisposition = "retain",
  retentionStrategies?: readonly RetentionStrategySetting[]
): YuhunDecisionRowDTO[] {
  const matches = new Map<string, { discard: string[]; enhance: string[] }>();
  const matchedRules = new Map<string, AnalysisRuleInput[]>();
  for (const rule of rules) {
    const share = retentionStrategies === undefined ? ruleShare(rule) : filterShareFromDraft({
      headerHex: "", planKind: rule.pool, groups: [{ name: rule.label, criteria: rule.criteria }]
    });
    const report = matchFilterShare(share, items);
    const group = report.groups[0];
    for (const id of group?.matchedIds ?? []) {
      matchedRules.set(id, [...(matchedRules.get(id) ?? []), rule]);
      const entry = matches.get(id) ?? emptyRuleMatches();
      entry[rule.pool].push(rule.label);
      matches.set(id, entry);
    }
  }
  const selected = selectedTeamYuhunIds(teamReports);
  const potential = potentialTargetsByItem(teamReports, retentionStrategies ? matches : undefined);
  return items.map((item, index): YuhunDecisionRowDTO => {
    const ruleMatch = matches.get(item.id) ?? emptyRuleMatches();
    const matchedRuleNames = [...ruleMatch.enhance, ...ruleMatch.discard];
    const potentialTargets = potential.get(item.id) ?? [];
    const teamSelected = selected.has(item.id);
    let retentionStrategyId: RetentionStrategyId | undefined;
    let hasPotential = potentialTargets.length > 0;
    if (retentionStrategies && hasPotential) {
      const matchedStrategies = new Set<RetentionStrategyId>();
      let unclassified = false;
      for (const target of potentialTargets) {
        const strategy = upgradeStrategy(item, target);
        if (strategy === undefined) unclassified = true;
        else matchedStrategies.add(strategy);
      }
      // Older reports omit the enhancement-state evidence. Keep their items out of quota release.
      retentionStrategyId = unclassified ? undefined : retentionStrategies.find(strategy => strategy.enabled && matchedStrategies.has(strategy.id))?.id;
      hasPotential = unclassified || retentionStrategyId !== undefined;
    }
    let disposition: YuhunDecisionDisposition = "retain";
    let reason: string;
    if (item.lock) {
      reason = "已锁定";
    } else if (teamSelected) {
      reason = "阵容已选用";
    } else if (item.equipped) {
      reason = "式神已装备";
    } else if (ruleMatch.enhance.length > 0) {
      disposition = "retain";
      reason = ruleMatch.discard.length > 0 ? "弃置捞回" : "强化规则";
    } else if (ruleMatch.discard.length > 0) {
      disposition = hasPotential ? "retain" : "discard";
      reason = "弃置规则";
    } else if (hasPotential) {
      reason = "阵容提升";
    } else {
      disposition = defaultDisposition;
      reason = defaultDisposition === "discard" ? "默认弃置" : "默认保留";
    }
    return {
      row: index + 1,
      suit: item.name,
      position: item.position,
      star: item.star,
      level: item.level,
      mainStat: item.mainStat,
      subStats: Object.keys(item.subStats) as StatId[],
      mainValue: item.mainValue,
      subStatValues: Object.entries(item.subStats).map(([stat, value]) => ({ stat: stat as StatId, value })),
      intrinsicStats: Object.entries(item.intrinsicStats ?? {}).map(([stat, value]) => ({ stat: stat as StatId, value })),
      initialSubStatCount: item.initialSubStats === null ? null : Object.keys(item.initialSubStats).length,
      locked: item.lock,
      garbage: item.garbage,
      disposition,
      ...(teamSelected ? { teamSelected: true as const } : {}),
      ...(item.equipped ? { equipped: true as const } : {}),
      ...(retentionStrategyId === undefined || item.lock || teamSelected || item.equipped ? {} : { retentionStrategyId }),
      reason,
      reasonTags: [...new Set([reason, ...(hasPotential ? ["阵容提升"] : [])])],
      matchedRules: matchedRules.get(item.id) ?? [],
      matchedRuleNames,
      potentialTargets
    };
  });
}
