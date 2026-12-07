import { canonicalYuhunName, INTRINSIC_STATS, SUB_STAT_MAX_ROLLS, SUB_STATS, YUHUN_TYPES } from "./mappings.js";
import { compileFilterCriteria } from "./matcher.js";
import { SIX_STAR_MAIN_STAT_MAX, type TeamCalculationReportDTO } from "./team-calculation.js";
import type { FilterCriteria, StatId, SubStatCount } from "./types.js";
import type { YyxYuhun } from "./yyx.js";
import { remainingUpgradeRolls } from "./yuhun-potential.js";

export interface FutureValueProtection {
  readonly protectedDrops: readonly YyxYuhun[];
  readonly targetShapeCount: number;
  readonly lockedShapeCount: number;
  readonly equippedShapeCount: number;
  readonly legacyTargetCount: number;
}

function dropShape(item: YyxYuhun): string {
  return JSON.stringify([canonicalYuhunName(item.name), item.position, item.mainStat, Object.keys(item.subStats).sort(), Object.keys(item.intrinsicStats).sort()]);
}

export function buildFutureValueProtection(items: readonly YyxYuhun[], reports: readonly TeamCalculationReportDTO[]): FutureValueProtection {
  const active = reports.flatMap(report => report.entities.filter(entity => entity.status === "success"));
  const legacy = active.filter(entity => entity.futurePotentialYuhunIds === undefined);
  const targets = new Set(active.flatMap(entity => entity.futurePotentialYuhunIds ?? []));
  for (const report of reports) for (const id of report.reservedYuhunIds ?? []) targets.add(id);
  for (const entity of active) for (const piece of entity.pieces) if (piece.yuhunId !== undefined) targets.add(piece.yuhunId);
  // Old reports did not record the initial-value probe. Recover conservative
  // speed evidence for the same slot, suit and main stat using the snapshot.
  const source = new Map(items.map(item => [item.id, item]));
  for (const entity of legacy) {
    if (entity.metricId !== 7) continue;
    for (const piece of entity.pieces) {
      if (piece.level !== 15 || piece.star !== 6) continue;
      const speed = piece.subStats?.find(entry => entry.stat === "speed")?.value ?? (piece.yuhunId === undefined ? undefined : source.get(piece.yuhunId)?.subStats.speed);
      if (speed === undefined) continue;
      for (const item of items) {
        if (item.star !== 6 || item.level > 2 || item.position !== piece.position || item.mainStat !== piece.mainStat || canonicalYuhunName(item.name) !== canonicalYuhunName(piece.suit)) continue;
        const current = item.subStats.speed ?? 0;
        if (current === 0) continue;
        const growth = remainingUpgradeRolls(item.level) * SUB_STAT_MAX_ROLLS.speed;
        if (SUB_STAT_MAX_ROLLS.speed + growth > speed && (item.level > 0 || current + growth <= speed)) targets.add(item.id);
      }
    }
  }
  const lockedShapes = new Set<string>(), targetShapes = new Set<string>(), equippedShapes = new Set<string>();
  const drops = new Map<string, YyxYuhun>();
  for (const item of items) {
    if (item.star !== 6 || item.level > 2 || (!item.lock && !item.equipped && !targets.has(item.id))) continue;
    const shape = dropShape(item);
    if (item.lock) lockedShapes.add(shape);
    if (item.equipped) equippedShapes.add(shape);
    if (targets.has(item.id)) targetShapes.add(shape);
    drops.set(shape, { ...item, level: 0, lock: false, garbage: false, equipped: false });
  }
  return { protectedDrops: [...drops.values()], targetShapeCount: targetShapes.size, lockedShapeCount: lockedShapes.size, equippedShapeCount: equippedShapes.size, legacyTargetCount: legacy.length };
}

const STAT_KEYS = SUB_STATS.map(([, , stat]) => stat);
const STAT_BITS = new Map(STAT_KEYS.map((stat, index) => [stat, 1 << index]));
const has = (bits: number, stat: StatId) => Boolean(bits & STAT_BITS.get(stat)!);
const BOSS_SUITS = new Set<string>(["土蜘蛛", "胧车", "荒骷髅", "地震鲶", "蜃气楼", "鬼灵歌伎"]);

function genericHighValue(mainStat: StatId, bits: number, count: number): boolean {
  if (has(bits, "speed") || (mainStat === "speed" && count < 4)) return true;
  if (count >= 3 && has(bits, "crit") && has(bits, "critDamage")) return true;
  return count >= 3 && (mainStat === "effectHit" || mainStat === "effectResist") && has(bits, "effectHit") && has(bits, "effectResist");
}

function makeShapeMasks() {
  const byPosition = new Map<number, bigint>(), byMain = new Map<StatId, bigint>();
  const bySub = new Map<StatId, bigint>(), byCount = new Map<SubStatCount, bigint>();
  const add = <Key>(map: Map<Key, bigint>, key: Key, bit: bigint) => map.set(key, (map.get(key) ?? 0n) | bit);
  let total = 0n, index = 0n;
  for (const [position, mains] of Object.entries(SIX_STAR_MAIN_STAT_MAX)) for (const main of Object.keys(mains) as StatId[]) {
    for (let shape = 0; shape < (1 << STAT_KEYS.length); shape++) {
      const stats = STAT_KEYS.filter(stat => has(shape, stat));
      if (stats.length > 4 || !genericHighValue(main, shape, stats.length)) continue;
      const bit = 1n << index++;
      total |= bit;
      add(byPosition, Number(position), bit);
      add(byMain, main, bit);
      add(byCount, stats.length < 2 ? "lessThan2" : String(stats.length) as SubStatCount, bit);
      for (const stat of stats) add(bySub, stat, bit);
    }
  }
  return { byPosition, byMain, bySub, byCount, total };
}

let genericMasks: ReturnType<typeof makeShapeMasks> | undefined;

function shapeMask(criteria: FilterCriteria): bigint {
  if ((criteria.stars.length > 0 && !criteria.stars.includes(6)) || (criteria.levelRanges.length > 0 && !criteria.levelRanges.includes("0-2"))) return 0n;
  const { byPosition, byMain, bySub, byCount, total } = genericMasks ??= makeShapeMasks();
  const union = <Key>(map: ReadonlyMap<Key, bigint>, keys: readonly Key[]) => keys.length ? keys.reduce((mask, key) => mask | (map.get(key) ?? 0n), 0n) : total;
  let matched = union(byPosition, criteria.positions) & union(byMain, criteria.mainStats) & union(byCount, criteria.subStatCounts);
  for (const { stat, requirement } of criteria.subStats) {
    const mask = bySub.get(stat) ?? 0n;
    matched &= requirement === "include" ? mask : ~mask;
  }
  return matched;
}

/** A game filter can see the shape but cannot see raw roll values or distinguish levels 0, 1 and 2. */
export function futureValueDiscardGuard(
  protection: FutureValueProtection,
  rescue: readonly FilterCriteria[], baselineDiscard: readonly FilterCriteria[] = []
): (discard: FilterCriteria) => boolean {
  // E protects a drop after D. A drop already discarded by the untouched
  // preset cannot become a new loss through one of the appended rules.
  const safe = [...rescue, ...baselineDiscard];
  const safePredicates = safe.map(compileFilterCriteria);
  const protectedDrops = protection.protectedDrops.filter(item => !safePredicates.some(matches => matches(item)));
  const suitMask = safe.map(criteria => ({ criteria, mask: shapeMask(criteria) })).filter(({ mask }) => mask !== 0n);
  const axesOnly = (criteria: FilterCriteria): FilterCriteria => ({
    ...criteria, positions: [], stars: [6], levelRanges: ["0-2"], mainStats: [], subStats: [], subStatCounts: []
  });
  const covering = suitMask.map(({ criteria, mask }) => ({ matches: compileFilterCriteria(axesOnly(criteria)), mask }));
  const contexts = [...YUHUN_TYPES, ""].flatMap(name => {
    const intrinsicOptions = BOSS_SUITS.has(name) ? INTRINSIC_STATS.map(([, stat]) => ({ [stat]: 1 }))
      : name === "" ? [{}, ...INTRINSIC_STATS.map(([, stat]) => ({ [stat]: 1 }))] : [{}];
    return intrinsicOptions.map(intrinsicStats => {
      const item: YyxYuhun = { id: "", name, suitId: 0, position: 1, star: 6, level: 0, mainStat: "attack", mainValue: 0, subStats: {}, intrinsicStats, initialSubStats: null, lock: false, garbage: false, born: 0 };
      return { item, covered: covering.reduce((mask, entry) => entry.matches(item) ? mask | entry.mask : mask, 0n) };
    });
  });
  const cache = new Map<string, boolean>();
  return criteria => {
    const key = JSON.stringify(criteria);
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    const matches = compileFilterCriteria(criteria);
    const generic = shapeMask(criteria);
    const matchesContext = generic === 0n ? null : compileFilterCriteria(axesOnly(criteria));
    const allowed = !protectedDrops.some(matches) && (matchesContext === null || !contexts.some(({ item, covered }) => (generic & ~covered) !== 0n && matchesContext(item)));
    cache.set(key, allowed);
    return allowed;
  };
}

export function validateFutureValueProtection(
  protection: FutureValueProtection, discard: readonly FilterCriteria[], rescue: readonly FilterCriteria[], baselineDiscard: readonly FilterCriteria[] = []
): boolean {
  return discard.length === 0 || discard.every(futureValueDiscardGuard(protection, rescue, baselineDiscard));
}
