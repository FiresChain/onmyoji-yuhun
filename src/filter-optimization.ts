import { canonicalYuhunName, STAT_LABELS } from "./mappings.js";
import { futureValueDiscardGuard, type FutureValueProtection } from "./future-value-protection.js";
import { compileFilterCriteria } from "./matcher.js";
import { MAX_FILTER_GROUPS } from "./rules.js";
import type { FilterCriteria, IntrinsicStatId, StatId, SubStatCount, YuhunFilterDraftGroup } from "./types.js";
import type { YyxYuhun } from "./yyx.js";

const STATS = Object.keys(STAT_LABELS) as StatId[];
const baseCriteria = (): FilterCriteria => ({
  types: [], positions: [], stars: [6], levelRanges: ["0-2"], mainStats: [],
  subStats: [], subStatCounts: [], intrinsicStats: [], unknownTypeBits: [], unknownOptionBits: []
});

interface Rule {
  readonly criteria: FilterCriteria;
  readonly matches: bigint;
  readonly complexity: number;
}

export interface PriorityPlanInput {
  /** Release order, weakest retention first. Each ID belongs to only one tier. */
  readonly tiers: readonly ReadonlySet<string>[];
}

export interface FutureCleanupEvidence {
  readonly historicalIds: ReadonlySet<string>;
  readonly historicalDiscardIds: ReadonlySet<string>;
  readonly protectedDrops: readonly YyxYuhun[];
  readonly includeHistoricalOnly?: boolean;
}

export interface FutureRuleSafety {
  readonly protection: FutureValueProtection;
  readonly presetDiscard: readonly FilterCriteria[];
  readonly presetRescue: readonly FilterCriteria[];
}

interface Selection {
  readonly rules: readonly Rule[];
  readonly matches: bigint;
  readonly count: number;
}

interface Solution {
  readonly discard: Selection;
  readonly rescue: Selection;
  readonly alternatives: readonly Rule[];
}

function popcount(value: number): number {
  value -= (value >>> 1) & 0x55555555;
  value = (value & 0x33333333) + ((value >>> 2) & 0x33333333);
  return (((value + (value >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function words(mask: bigint, length: number): Uint32Array {
  const result = new Uint32Array(length);
  const hex = mask.toString(16);
  for (let end = hex.length, i = 0; end > 0; end -= 8, i++) {
    result[i] = Number.parseInt(hex.slice(Math.max(0, end - 8), end), 16);
  }
  return result;
}

function selectRules(candidates: readonly Rule[], target: bigint, quota: number, limit: number): Selection {
  const length = Math.ceil(target.toString(16).length / 8);
  const uncovered = words(target, length);
  const remaining = candidates.map(rule => ({ rule, coverage: words(rule.matches & target, length) }));
  const rules: Rule[] = [];
  let matches = 0n, total = 0;
  while (rules.length < limit && total < quota) {
    let bestIndex = -1, bestGain = 0;
    const required = quota - total;
    for (let i = 0; i < remaining.length; i++) {
      const candidate = remaining[i]!;
      let gain = 0;
      for (let j = 0; j < length; j++) gain += popcount(candidate.coverage[j]! & uncovered[j]!);
      if (gain === 0) continue;
      const finishes = gain >= required, bestFinishes = bestGain >= required;
      const betterGain = finishes === bestFinishes
        ? (finishes ? gain < bestGain : gain > bestGain)
        : finishes;
      if (bestIndex < 0 || betterGain || (gain === bestGain && candidate.rule.complexity < remaining[bestIndex]!.rule.complexity)) {
        bestIndex = i;
        bestGain = gain;
      }
    }
    if (bestIndex < 0) break;
    const selected = remaining.splice(bestIndex, 1)[0]!;
    rules.push(selected.rule);
    matches |= selected.rule.matches;
    total += bestGain;
    for (let j = 0; j < length; j++) uncovered[j] = uncovered[j]! & ~selected.coverage[j]!;
  }
  return { rules, matches, count: total };
}

function bitCount(mask: bigint): number {
  return [...words(mask, Math.ceil(mask.toString(16).length / 8))].reduce((sum, word) => sum + popcount(word), 0);
}

function prepareBudgetCandidates(candidates: readonly Rule[], targets: bigint, affected: bigint, activeTier?: bigint) {
  const length = Math.ceil((targets | affected).toString(16).length / 8);
  const sparse = (mask: bigint) => {
    const result: { value: number; index: number }[] = [];
    const hex = mask.toString(16);
    for (let end = hex.length, index = 0; end > 0; end -= 8, index++) {
      const value = Number.parseInt(hex.slice(Math.max(0, end - 8), end), 16);
      if (value) result.push({ value, index });
    }
    return result;
  };
  return {
    targets: words(targets, length), affected: words(affected, length),
    activeTier: activeTier === undefined ? undefined : words(activeTier, length),
    rules: candidates.map(rule => ({ rule, good: sparse(rule.matches & targets), loss: sparse(rule.matches & affected) }))
  };
}

/** Counts the union of final affected retain items, never per-rule duplicate hits. */
function selectWithBudget(prepared: ReturnType<typeof prepareBudgetCandidates>, budget: number, quota: number, penalty: number, limit: number, tierBudget?: number): Selection {
  const uncovered = prepared.targets.slice(), unspent = prepared.affected.slice();
  const remaining = [...prepared.rules];
  const rules: Rule[] = [];
  let matches = 0n, total = 0, spent = 0, tierSpent = 0;
  while (rules.length < limit && total < quota) {
    let best = -1, bestGood = 0, bestLoss = 0, bestTierLoss = 0, bestScore = -1;
    for (let i = 0; i < remaining.length; i++) {
      const entry = remaining[i]!;
      let good = 0, loss = 0, tierLoss = 0;
      for (const word of entry.good) good += popcount(word.value & uncovered[word.index]!);
      for (const word of entry.loss) {
        const newLoss = word.value & unspent[word.index]!;
        loss += popcount(newLoss);
        if (prepared.activeTier) tierLoss += popcount(newLoss & prepared.activeTier[word.index]!);
      }
      const gain = good + loss;
      if (spent + loss > budget || (tierBudget === undefined ? good === 0 : gain === 0 || tierSpent + tierLoss > tierBudget)) continue;
      const finishes = total + gain >= quota;
      const bestFinishes = best >= 0 && total + bestGood + bestLoss >= quota;
      const score = (tierBudget === undefined ? good : gain) / (1 + penalty * (loss + tierLoss));
      const lossOrder = tierLoss - bestTierLoss || loss - bestLoss;
      const better = finishes !== bestFinishes ? finishes : finishes
        ? lossOrder < 0 || (lossOrder === 0 && good < bestGood)
        : score > bestScore || (score === bestScore && lossOrder < 0);
      if (best < 0 || better) { best = i; bestGood = good; bestLoss = loss; bestTierLoss = tierLoss; bestScore = score; }
    }
    if (best < 0) break;
    const entry = remaining.splice(best, 1)[0]!;
    rules.push(entry.rule);
    matches |= entry.rule.matches;
    total += bestGood + bestLoss;
    spent += bestLoss;
    tierSpent += bestTierLoss;
    for (const word of entry.good) uncovered[word.index] = uncovered[word.index]! & ~word.value;
    for (const word of entry.loss) unspent[word.index] = unspent[word.index]! & ~word.value;
  }
  return { rules, matches, count: total };
}

function addDisjunctions<Key extends "types" | "positions">(
  source: Iterable<Rule>, key: Key, valid: (matches: bigint) => boolean, add: (rule: Rule) => void
): void {
  // Rules with identical remaining conditions can share an OR mask in one
  // field. Combining multiple fields at once would create cross matches.
  const groups = new Map<string, { rule: Rule; values: Set<FilterCriteria[Key][number]>; matches: bigint }>();
  for (const rule of source) {
    if (!rule.criteria[key].length) continue;
    const groupKey = JSON.stringify({ ...rule.criteria, [key]: [] });
    let group = groups.get(groupKey);
    if (!group) {
      group = { rule, values: new Set(), matches: 0n };
      groups.set(groupKey, group);
    }
    for (const value of rule.criteria[key]) group.values.add(value);
    group.matches |= rule.matches;
  }
  for (const { rule, values, matches } of groups.values()) {
    if (values.size > rule.criteria[key].length && valid(matches)) {
      add({ criteria: { ...rule.criteria, [key]: [...values] }, matches, complexity: rule.complexity });
    }
  }
}

function prefer(a: Solution, b: Solution, quota: number): Solution {
  const reachedA = a.discard.count >= quota, reachedB = b.discard.count >= quota;
  if (reachedA !== reachedB) return reachedA ? a : b;
  const imports = (s: Solution) => Number(s.discard.rules.length > 0) + Number(s.rescue.rules.length > 0);
  if (reachedA && imports(a) !== imports(b)) return imports(a) < imports(b) ? a : b;
  if (a.discard.count !== b.discard.count) {
    return (reachedA ? a.discard.count < b.discard.count : a.discard.count > b.discard.count) ? a : b;
  }
  if (imports(a) !== imports(b)) return imports(a) < imports(b) ? a : b;
  const groupCount = (solution: Solution) => solution.discard.rules.length + solution.rescue.rules.length;
  return groupCount(a) <= groupCount(b) ? a : b;
}

function dropShape(item: YyxYuhun): string {
  return JSON.stringify([
    canonicalYuhunName(item.name), item.position, item.mainStat,
    Object.keys(item.subStats).sort(), Object.keys(item.intrinsicStats).sort()
  ]);
}

function preferRepeatableDiscardRules(
  solution: Solution, targets: bigint, protectedItems: bigint, safeHistory: bigint,
  protectedReplays: bigint, protectedDrops: readonly YyxYuhun[], guard?: (criteria: FilterCriteria) => boolean
): readonly Rule[] {
  const rules = [...solution.discard.rules];
  const rescue = solution.rescue.matches;
  const reachableHistory = safeHistory & ~rescue;
  if (!(reachableHistory & ~solution.discard.matches)) return rules;

  const rescuePredicates = solution.rescue.rules.map(rule => compileFilterCriteria(rule.criteria));
  const lockedDrops = protectedDrops.filter(item => !rescuePredicates.some(matches => matches(item)));
  const lockedMasks = new Map<Rule, bigint>();
  const matchesLocked = (rule: Rule) => {
    if (!lockedDrops.length) return 0n;
    const cached = lockedMasks.get(rule);
    if (cached !== undefined) return cached;
    const matches = compileFilterCriteria(rule.criteria);
    let mask = 0n;
    for (let start = Math.floor((lockedDrops.length - 1) / 32) * 32; start >= 0; start -= 32) {
      let word = 0;
      for (let i = start; i < Math.min(start + 32, lockedDrops.length); i++) {
        if (matches(lockedDrops[i]!)) word |= 1 << (i - start);
      }
      mask = (mask << 32n) | BigInt(word >>> 0);
    }
    lockedMasks.set(rule, mask);
    return mask;
  };
  const suffixMatches = Array<bigint>(rules.length + 1).fill(0n);
  const suffixLocked = Array<bigint>(rules.length + 1).fill(0n);
  for (let index = rules.length - 1; index >= 0; index--) {
    suffixMatches[index] = suffixMatches[index + 1]! | rules[index]!.matches;
    suffixLocked[index] = suffixLocked[index + 1]! | matchesLocked(rules[index]!);
  }
  let prefixMatches = 0n, prefixLocked = 0n;
  for (const [index, original] of rules.entries()) {
    const outsideOthers = ~(prefixMatches | suffixMatches[index + 1]! | rescue);
    const additionalHistory = reachableHistory & outsideOthers;
    const novelHistory = additionalHistory & ~original.matches;
    if (novelHistory) {
      const requiredTargetCount = bitCount(original.matches & targets & outsideOthers);
      // Keep every ineligible/currently retained disposition and every
      // unauthorised forecast hit exactly as before, including affected items.
      const fixedDisposition = (protectedItems | protectedReplays) & outsideOthers;
      const requiredMatches = original.matches & fixedDisposition;
      const outsideLocked = ~(prefixLocked | suffixLocked[index + 1]!);
      const requiredLocked = matchesLocked(original) & outsideLocked;
      let bestHistoryCount = bitCount(original.matches & additionalHistory);
      for (const candidate of solution.alternatives) {
        if (!(candidate.matches & novelHistory) || (candidate.matches & fixedDisposition) !== requiredMatches) continue;
        const historyCount = bitCount(candidate.matches & additionalHistory);
        if (historyCount <= bestHistoryCount || bitCount(candidate.matches & targets & outsideOthers) !== requiredTargetCount) continue;
        if ((matchesLocked(candidate) & outsideLocked) !== requiredLocked || (guard !== undefined && !guard(candidate.criteria))) continue;
        rules[index] = candidate;
        bestHistoryCount = historyCount;
      }
    }
    prefixMatches |= rules[index]!.matches;
    prefixLocked |= matchesLocked(rules[index]!);
  }
  return rules;
}

/** Bounded current-inventory search with optional ranking by approved drop evidence. */
export function optimizeDecisionRules(
  items: readonly YyxYuhun[], discardIds: ReadonlySet<string>, quota: number,
  impactIds: ReadonlySet<string> = new Set(), impactBudget = 0, priority?: PriorityPlanInput,
  limits = { discard: MAX_FILTER_GROUPS, rescue: MAX_FILTER_GROUPS }, future?: FutureCleanupEvidence, safety?: FutureRuleSafety
): {
  discard: YuhunFilterDraftGroup[];
  rescue: YuhunFilterDraftGroup[];
  cellCount: number;
  activeTierCount: number;
} {
  const selectDiscard = (candidates: readonly Rule[], wanted: bigint) => selectRules(candidates, wanted, quota, limits.discard);
  const selectRescue = (candidates: readonly Rule[], wanted: bigint) => selectRules(candidates, wanted, Infinity, limits.rescue);
  const rescueGuards = new Map<string, (criteria: FilterCriteria) => boolean>();
  const guardFor = (rules: readonly Rule[]) => {
    if (safety === undefined) return undefined;
    const key = JSON.stringify(rules.map(rule => rule.criteria));
    const cached = rescueGuards.get(key);
    if (cached !== undefined) return cached;
    const guard = futureValueDiscardGuard(safety.protection, [...safety.presetRescue, ...rules.map(rule => rule.criteria)], safety.presetDiscard);
    rescueGuards.set(key, guard);
    return guard;
  };
  const defaultGuard = guardFor([]);
  const retainFutureRescues = (discard: Selection, rescue: Selection, needed: bigint): Selection => {
    const pruned = selectRescue(rescue.rules, needed);
    const guard = guardFor(pruned.rules);
    return guard === undefined || discard.rules.every(rule => guard(rule.criteria)) ? pruned : rescue;
  };
  const domain = items.filter(item => !item.lock && item.star === 6 && item.level <= 2);
  const universe = (1n << BigInt(domain.length)) - 1n;
  let targets = 0n, protectedItems = 0n, historical = 0n, soft = 0n, safeHistory = 0n, protectedHistory = 0n;
  const atoms: Rule[] = [];
  const atomIds = new Map<string, number>();
  const seeds = new Map<string, { ids: number[]; members: bigint }>();
  const releaseTiers = priority?.tiers.map(() => 0n) ?? [];
  const tierById = new Map(priority?.tiers.flatMap((tier, index) => [...tier].map(id => [id, index] as const)));
  const atom = (criteria: FilterCriteria): number => {
    const key = JSON.stringify(criteria);
    const existing = atomIds.get(key);
    if (existing !== undefined) return existing;
    const predicate = compileFilterCriteria(criteria);
    let matches = 0n;
    for (let i = 0; i < domain.length; i++) if (predicate(domain[i]!)) matches |= 1n << BigInt(i);
    const id = atoms.length;
    atoms.push({ criteria, matches, complexity: 1 });
    atomIds.set(key, id);
    return id;
  };
  for (let i = 0; i < domain.length; i++) {
    const item = domain[i]!, bit = 1n << BigInt(i);
    if (item.garbage) {
      historical |= bit;
      if (future?.historicalIds.has(item.id)) {
        if (future.historicalDiscardIds.has(item.id)) safeHistory |= bit;
        else protectedHistory |= bit;
      }
    } else if (item.level === 0 && discardIds.has(item.id)) targets |= bit;
    else {
      protectedItems |= bit;
      if (item.level === 0) {
        if (impactIds.has(item.id)) soft |= bit;
        const tier = tierById.get(item.id);
        if (tier !== undefined) releaseTiers[tier] = releaseTiers[tier]! | bit;
      }
    }
    const subCount = Object.keys(item.subStats).length;
    const parts: FilterCriteria[] = [
      { ...baseCriteria(), types: [canonicalYuhunName(item.name)] },
      { ...baseCriteria(), positions: [item.position] },
      { ...baseCriteria(), mainStats: [item.mainStat] },
      ...STATS.map(stat => ({ ...baseCriteria(), subStats: [{ stat, requirement: Object.hasOwn(item.subStats, stat) ? "include" as const : "exclude" as const }] }))
    ];
    if (subCount <= 4) parts.push({ ...baseCriteria(), subStatCounts: [subCount < 2 ? "lessThan2" : String(subCount) as SubStatCount] });
    if (Object.keys(item.intrinsicStats).length) parts.push({ ...baseCriteria(), intrinsicStats: Object.keys(item.intrinsicStats).sort() as IntrinsicStatId[] });
    const key = JSON.stringify(parts);
    const existing = seeds.get(key);
    if (existing) existing.members |= bit;
    else seeds.set(key, { ids: parts.map(atom), members: bit });
  }
  const intersect = (ids: readonly number[]): bigint => ids.reduce((mask, id) => mask & atoms[id]!.matches, universe);
  const rule = (ids: readonly number[], matches: bigint): Rule => {
    const criteria = baseCriteria();
    for (const id of ids) {
      const part = atoms[id]!.criteria;
      criteria.types.push(...part.types);
      criteria.positions.push(...part.positions);
      criteria.mainStats.push(...part.mainStats);
      criteria.subStats.push(...part.subStats);
      criteria.subStatCounts.push(...part.subStatCounts);
      criteria.intrinsicStats.push(...part.intrinsicStats);
    }
    return { criteria, matches, complexity: ids.length };
  };
  const orderedSeeds = [...seeds].sort(([a], [b]) => a.localeCompare(b));
  const groups = (rules: readonly Rule[], kind: "discard" | "rescue", historicalOnlyCount = 0): YuhunFilterDraftGroup[] => rules.map(({ criteria }, index) => ({
    criteria,
    name: `${kind === "discard" ? "D" : "E"}${String(MAX_FILTER_GROUPS - limits[kind] + index + 1).padStart(2, "0")}|${kind === "rescue" ? "保留" : index < rules.length - historicalOnlyCount ? "清理" : "历史"}`
  }));
  const historicalOnlyRules = (discard: readonly Rule[], rescue: readonly Rule[]): readonly Rule[] => {
    const slots = limits.discard - discard.length;
    if (!future?.includeHistoricalOnly || !safeHistory || slots <= 0) return [];
    const covered = [...discard, ...rescue].reduce((mask, entry) => mask | entry.matches, 0n);
    const wanted = safeHistory & ~covered;
    if (!wanted) return [];
    const guard = guardFor(rescue);
    const candidates: Rule[] = [];
    for (const [, seed] of orderedSeeds) {
      const examples = seed.members & wanted;
      if (!examples || (examples & (examples - 1n)) === 0n) continue;
      const matches = intersect(seed.ids);
      // Never generalize historical-only evidence or make a new D hit on
      // a normal item, an unapproved old discard, or an existing preset.
      if (matches & ~safeHistory) continue;
      const candidate = rule(seed.ids, matches);
      if (guard === undefined || guard(candidate.criteria)) candidates.push(candidate);
    }
    return selectRules(candidates, wanted, Infinity, slots).rules;
  };
  const search = (wanted: bigint, forbidden: bigint, affected = 0n, budget = 0, guard = defaultGuard as ReturnType<typeof guardFor> | null) => {
    const valid = (matches: bigint) => !(matches & forbidden) && (!affected || bitCount(matches & affected) <= budget);
    const exact = new Map<bigint, Rule>(), merged = new Map<bigint, Rule>();
    const add = (map: Map<bigint, Rule>, ids: readonly number[], matches: bigint) => {
      const previous = map.get(matches);
      if (!previous || previous.complexity > ids.length) map.set(matches, rule(ids, matches));
    };
    for (const [, seed] of orderedSeeds) {
      if (!(seed.members & wanted)) continue;
      const initial = intersect(seed.ids);
      if (!valid(initial)) continue;
      if (guard && !guard(rule(seed.ids, initial).criteria)) continue;
      add(exact, seed.ids, initial);
      add(merged, seed.ids, initial);
      // Opposite elimination orders retain different useful generalizations.
      // Each removal checks all blockers, including the game's +1/+2 level band.
      for (const order of [seed.ids, [...seed.ids].reverse()]) {
        let ids = [...seed.ids], matches = initial;
        for (const removed of order) {
          const next = ids.filter(id => id !== removed), widened = intersect(next);
          if (!valid(widened)) continue;
          if (guard && !guard(rule(next, widened).criteria)) continue;
          ids = next;
          matches = widened;
          if (affected) add(merged, ids, matches);
        }
        add(merged, ids, matches);
      }
    }
    const addRule = (candidate: Rule) => {
      if (guard && !guard(candidate.criteria)) return;
      const previous = merged.get(candidate.matches);
      if (!previous || previous.complexity > candidate.complexity) merged.set(candidate.matches, candidate);
    };
    addDisjunctions([...exact.values(), ...merged.values()], "types", valid, addRule);
    addDisjunctions([...exact.values(), ...merged.values()], "positions", valid, addRule);
    return { exact: [...exact.values()], merged: [...merged.values()] };
  };
  const empty: Selection = { rules: [], matches: 0n, count: 0 };
  if ((!targets && !releaseTiers.some(Boolean)) || quota === 0 || limits.discard === 0) {
    const only = historicalOnlyRules([], []);
    return { discard: groups(only, "discard", only.length), rescue: [], cellCount: seeds.size, activeTierCount: 0 };
  }
  const originalTargets = targets, originalProtected = protectedItems;
  const safe = search(targets, protectedItems);
  // A target indistinguishable from a retained item cannot be discarded by
  // either code. Allow E to protect that entire conflicting class as well.
  const separable = safe.exact.reduce((mask, rule) => mask | rule.matches, 0n) & targets;
  protectedItems |= targets & ~separable;
  targets = separable;
  const alternatives = future === undefined ? [] : [...safe.exact, ...safe.merged];
  let best = prefer(
    { discard: selectDiscard(safe.exact, targets), rescue: empty, alternatives },
    { discard: selectDiscard(safe.merged, targets), rescue: empty, alternatives },
    quota
  );
  if (best.discard.count < quota && (targets & ~best.discard.matches) !== 0n && protectedItems) {
    // E cannot match a target or any previous discard. D may then expand only
    // into the retained region covered by those independently safe E rules.
    const rescue = selectRescue(search(protectedItems, targets | historical, 0n, 0, null).merged, protectedItems);
    if (rescue.matches) {
      const expanded = search(targets, protectedItems & ~rescue.matches, 0n, 0, guardFor(rescue.rules));
      const discard = selectDiscard(expanded.merged, targets);
      const needed = discard.matches & protectedItems;
      const prunedRescue = retainFutureRescues(discard, rescue, needed);
      if ((needed & ~prunedRescue.matches) === 0n) best = prefer(best, { discard, rescue: prunedRescue, alternatives: expanded.merged }, quota);
    }
  }
  if (priority === undefined && best.discard.count < quota && impactBudget > 0 && soft) {
    // Start with the zero-impact result; relaxation must improve it. E never
    // restores historical discards. Previously inseparable target classes
    // rescued by the zero-impact solution are excluded from release counts.
    const hard = originalProtected & ~soft;
    const rescue = selectRescue(search(originalProtected, originalTargets | historical, 0n, 0, null).merged, originalProtected);
    const loss = (solution: Solution) => bitCount(solution.discard.matches & ~solution.rescue.matches & soft);
    const consider = (candidate: Solution) => {
      const reached = candidate.discard.count >= quota, bestReached = best.discard.count >= quota;
      if (reached !== bestReached ? reached : reached
        ? loss(candidate) < loss(best) || (loss(candidate) === loss(best) && candidate.discard.count < best.discard.count)
        : candidate.discard.count > best.discard.count || (candidate.discard.count === best.discard.count && loss(candidate) < loss(best))) best = candidate;
    };
    const protections = new Map([empty, best.rescue, rescue].map(protection => [protection.matches, protection]));
    for (const protection of protections.values()) {
      const affected = soft & ~protection.matches;
      const releasableTargets = originalTargets & ~protection.matches;
      const guard = guardFor(protection.rules);
      const candidatesByMask = new Map<bigint, Rule>();
      // Preserve the zero-impact generalizations too: relaxed elimination can
      // take a different path and otherwise lose these efficient safe rules.
      for (const candidate of [
        ...search(releasableTargets, originalProtected & ~protection.matches, 0n, 0, guard).merged,
        ...search(releasableTargets, hard & ~protection.matches, affected, impactBudget, guard).merged
      ]) {
        const previous = candidatesByMask.get(candidate.matches);
        if (!previous || previous.complexity > candidate.complexity) candidatesByMask.set(candidate.matches, candidate);
      }
      const alternatives = [...candidatesByMask.values()];
      const candidates = prepareBudgetCandidates(alternatives, releasableTargets, affected);
      for (const penalty of [0, 0.1, 0.5, 2]) {
        const trials = new Map<number, Solution>();
        const trial = (budget: number): Solution => {
          const previous = trials.get(budget);
          if (previous) return previous;
          const discard = selectWithBudget(candidates, budget, quota, penalty, limits.discard);
          const needed = discard.matches & protection.matches & (originalProtected | originalTargets);
          const pruned = retainFutureRescues(discard, protection, needed);
          const candidate = (needed & ~pruned.matches) === 0n
            ? { discard, rescue: pruned, alternatives }
            : { discard: empty, rescue: empty, alternatives: [] };
          trials.set(budget, candidate);
          consider(candidate);
          return candidate;
        };
        for (const budget of [...new Set([Math.max(1, Math.floor(impactBudget / 4)), Math.max(1, Math.floor(impactBudget / 2)), impactBudget])]) trial(budget);
        // Once a trial reaches the quota, try smaller budgets as well. This
        // refines the bounded heuristic; it is not a global optimality proof.
        const reached = [...trials.values()].filter(candidate => candidate.discard.count >= quota);
        if (reached.length) {
          let lower = 0, upper = Math.min(...reached.map(loss));
          for (let iteration = 0; lower < upper && iteration < 8; iteration++) {
            const middle = Math.floor((lower + upper) / 2);
            const candidate = trial(middle);
            if (candidate.discard.count >= quota) upper = Math.min(middle, loss(candidate));
            else lower = middle + 1;
          }
        }
      }
    }
  }
  let activeTierCount = 0;
  let weakerTiers = 0n;
  if (impactBudget > 0 && Number.isFinite(quota)) for (const [index, activeTier] of releaseTiers.entries()) {
    if (best.discard.count >= quota) break;
    if (!activeTier) continue;
    activeTierCount = index + 1;
    const allowed = weakerTiers | activeTier;
    const hard = originalProtected & ~allowed;
    const rescue = selectRescue(search(hard, originalTargets | allowed | historical, 0n, 0, null).merged, hard);
    const losses = (solution: Solution, tier: bigint) => bitCount(solution.discard.matches & ~solution.rescue.matches & tier);
    const consider = (candidate: Solution) => {
      const reached = candidate.discard.count >= quota;
      const bestReached = best.discard.count >= quota;
      if (reached !== bestReached || (!reached && candidate.discard.count !== best.discard.count)) {
        if (candidate.discard.count > best.discard.count) best = candidate;
        return;
      }
      for (let i = index; i >= 0; i--) {
        const delta = losses(candidate, releaseTiers[i]!) - losses(best, releaseTiers[i]!);
        if (delta < 0) best = candidate;
        if (delta !== 0) return;
      }
      best = prefer(best, candidate, quota);
    };
    const protections = new Map([empty, best.rescue, rescue].map(protection => [protection.matches, protection]));
    for (const protection of protections.values()) {
      // Every enabled release tier shares the same union-counted limit. The
      // separate active-tier limit tries to minimize the newest, stronger loss.
      const affected = allowed & ~protection.matches;
      const activeAffected = affected & activeTier;
      const maxTierBudget = Math.min(impactBudget, bitCount(activeAffected));
      const free = originalTargets & ~protection.matches;
      const candidates = search(free | affected, hard & ~protection.matches, affected, impactBudget, guardFor(protection.rules)).merged;
      const prepared = prepareBudgetCandidates(candidates, free, affected, activeAffected);
      for (const penalty of [0, 0.5, 2, 8]) {
        let lower = 0, upper = maxTierBudget;
        let tierBudget = maxTierBudget;
        for (let trial = 0; lower <= upper && trial < 9; trial++) {
          const discard = selectWithBudget(prepared, impactBudget, quota, penalty, limits.discard, tierBudget);
          const needed = discard.matches & protection.matches & (originalProtected | originalTargets);
          const pruned = retainFutureRescues(discard, protection, needed);
          if ((needed & ~pruned.matches) !== 0n) break;
          const candidate = { discard, rescue: pruned, alternatives: candidates };
          consider(candidate);
          if (discard.count >= quota) upper = losses(candidate, activeTier) - 1;
          else lower = tierBudget + 1;
          tierBudget = Math.floor((lower + upper) / 2);
        }
      }
    }
    weakerTiers = allowed;
  }
  let discard = best.discard.rules;
  if (future && discard.length && (safeHistory & ~(best.discard.matches | best.rescue.matches))) {
    // Supplemental rules share a single star and level band, so a locked
    // replay with an equivalent filter shape can reuse an existing mask bit.
    const unrepresented = new Map(future.protectedDrops.map(item => [dropShape(item), item]));
    let protectedReplays = protectedHistory;
    for (let i = 0; i < domain.length && unrepresented.size; i++) {
      if (unrepresented.delete(dropShape(domain[i]!))) protectedReplays |= 1n << BigInt(i);
    }
    discard = preferRepeatableDiscardRules(best, originalTargets, originalProtected, safeHistory, protectedReplays, [...unrepresented.values()], guardFor(best.rescue.rules));
  }
  const only = historicalOnlyRules(discard, best.rescue.rules);
  return {
    discard: groups([...discard, ...only], "discard", only.length),
    rescue: groups(best.rescue.rules, "rescue"),
    cellCount: seeds.size,
    activeTierCount
  };
}
