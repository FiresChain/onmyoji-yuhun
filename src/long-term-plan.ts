import { hasForecastReserveAfter, type CapacityForecast } from "./capacity-forecast.js";

export interface LongTermCandidate {
  forecast: CapacityForecast;
  releasedByPriority: readonly number[];
  affectedCount: number;
  ruleCount: number;
  discardedCount: number;
}

export function meetsLongTermGoal(forecast: CapacityForecast, horizon: number, maximumRetainedPer100?: number): boolean | null {
  if (forecast.status === "insufficient-sample") return null;
  const withinRetentionLimit = maximumRetainedPer100 === undefined ||
    (forecast.modeledRetainedPer100 !== null && forecast.modeledRetainedPer100 <= maximumRetainedPer100);
  return withinRetentionLimit && hasForecastReserveAfter(forecast, horizon);
}

/** Compare fixed codes on identical paths. Keep the incumbent on exact ties. */
export function preferLongTermCandidate(next: LongTermCandidate, current: LongTermCandidate, horizon: number, limit?: number): boolean {
  if (next.forecast.status === "insufficient-sample") return false;
  if (current.forecast.status === "insufficient-sample") return true;
  const passed = (item: LongTermCandidate) => meetsLongTermGoal(item.forecast, horizon, limit) === true;
  if (passed(next) !== passed(current)) return passed(next);
  const duration = (item: LongTermCandidate) => item.forecast.reserveLossDrops?.p10 ?? item.forecast.maxDrops + 1;
  const retention = (item: LongTermCandidate) => item.forecast.modeledRetainedPer100 ?? 100;
  if (!passed(next)) {
    // Compare fulfillment of both requested goals before balancing their costs.
    const fulfillment = (item: LongTermCandidate) => Math.min(1, (duration(item) - 1) / horizon,
      limit === undefined || retention(item) <= limit ? 1 : (limit + 1) / (retention(item) + 1));
    if (fulfillment(next) !== fulfillment(current)) return fulfillment(next) > fulfillment(current);
    if (duration(next) !== duration(current) && Math.min(duration(next), duration(current)) <= horizon) return duration(next) > duration(current);
    if (limit !== undefined && retention(next) !== retention(current)) return retention(next) < retention(current);
  }
  for (let i = 0; i < Math.max(next.releasedByPriority.length, current.releasedByPriority.length); i++) {
    const change = (next.releasedByPriority[i] ?? 0) - (current.releasedByPriority[i] ?? 0);
    if (change) return change < 0;
  }
  if (next.affectedCount !== current.affectedCount) return next.affectedCount < current.affectedCount;
  if (next.discardedCount !== current.discardedCount) return next.discardedCount < current.discardedCount;
  if (retention(next) !== retention(current)) return retention(next) < retention(current);
  return next.ruleCount < current.ruleCount;
}

/** Avoid asking for another code change for a gain smaller than a typical acquisition batch. */
export function warrantsLongTermSwitch(previous: LongTermCandidate, next: LongTermCandidate, horizon: number, limit?: number): boolean {
  if (meetsLongTermGoal(next.forecast, horizon, limit)) return true;
  if (next.affectedCount > previous.affectedCount) return false;
  const duration = (candidate: LongTermCandidate) => Math.min(horizon + 1, candidate.forecast.reserveLossDrops?.p10 ?? candidate.forecast.maxDrops + 1);
  const previousRate = previous.forecast.modeledRetainedPer100;
  const nextRate = next.forecast.modeledRetainedPer100;
  const gain = duration(next) - duration(previous);
  if (gain >= 100 && (limit === undefined || nextRate !== null && previousRate !== null && nextRate <= Math.max(limit, previousRate))) return true;
  return limit !== undefined && gain >= 0 && previousRate !== null && nextRate !== null &&
    previousRate > limit && (nextRate <= limit || previousRate - nextRate >= 1);
}

/** Quotas stop at whole game rules. Check multiple points and refine near a passing target. */
export function searchLongTermQuotas(start: number, maximum: number, guess: number | null, evaluate: (target: number) => boolean): void {
  const bounds = new Map<number, boolean>();
  const probe = (target: number) => {
    if (!bounds.has(target)) bounds.set(target, evaluate(target));
  };
  // A different pair at the same initial occupancy can retain fewer future drops.
  probe(start);
  if (maximum <= start) return;
  probe(start + 1);
  if (guess !== null) probe(guess);
  for (const fraction of [0.25, 0.5, 0.75, 1]) probe(start + Math.ceil((maximum - start) * fraction));
  for (let i = 0; i < 2; i++) {
    const firstPass = Math.min(...[...bounds].filter(([, passed]) => passed).map(([target]) => target));
    const below = Math.max(...[...bounds.keys()].filter(target => target < firstPass));
    if (!Number.isFinite(firstPass - below) || firstPass - below < 2) break;
    probe(Math.floor((below + firstPass) / 2));
  }
}
