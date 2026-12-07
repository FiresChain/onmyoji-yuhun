import { FREQUENCY_BIAS_NOTICE } from "./decision.js";
import { compileFilterCriteria } from "./matcher.js";
import type { PlanCriteria } from "./plan-comparison.js";
import { DEFAULT_SIMULATION_SEED, mulberry32 } from "./simulate.js";
import type { YyxYuhun } from "./yyx.js";

export const MIN_CAPACITY_SOURCE_SAMPLE_SIZE = 100;
export const DEFAULT_CAPACITY_MAX_DROPS = 1_000_000;
export const DEFAULT_CAPACITY_BLOCK_SIZE = 100;
const CAPACITY_RUN_COUNT = 100;
const CAPACITY_LOWER_QUANTILE = 0.1;
const MIN_SOURCE_BLOCKS = 5;

export interface CapacityDropProfile {
  readonly sampleSize: number;
  /** Each row has equal weight and retains its source ID for current-item comparisons. */
  readonly samples: readonly YyxYuhun[];
  /** Sample indices in observed acquisition order, available only with complete timestamps. */
  readonly chronologicalOrder: readonly number[] | null;
  readonly distinctTimestamps: number;
  readonly timedSampleSize: number;
}

/** Resample whole +0 pieces to preserve the observed joint suit and attribute distribution. */
export function buildCapacityDropProfile(items: readonly YyxYuhun[]): CapacityDropProfile {
  const samples = items.filter(item => item.star === 6 && item.level === 0)
    .map(item => ({ ...item, lock: false, garbage: false, equipped: false }));
  const timestamps = new Set<number>();
  let timedSampleSize = 0;
  for (const { born } of samples) {
    if (Number.isSafeInteger(born) && born > 0) {
      timedSampleSize++;
      timestamps.add(born);
    }
  }
  const chronologicalOrder = timedSampleSize !== samples.length ? null
    : samples.map((_, index) => index).sort((a, b) => {
      const left = samples[a]!, right = samples[b]!;
      return left.born - right.born || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    });
  if (chronologicalOrder) {
    // Export order within a timestamp may be sorted by suit or lock state. Randomize
    // only ties from a stable ID ordering, so a file reorder cannot change a forecast.
    const random = mulberry32(DEFAULT_SIMULATION_SEED);
    for (let start = 0; start < chronologicalOrder.length;) {
      let end = start + 1;
      while (end < chronologicalOrder.length && samples[chronologicalOrder[end]!]!.born === samples[chronologicalOrder[start]!]!.born) end++;
      for (let last = end - 1; last > start; last--) {
        const next = start + Math.floor(random() * (last - start + 1));
        [chronologicalOrder[last], chronologicalOrder[next]] = [chronologicalOrder[next]!, chronologicalOrder[last]!];
      }
      start = end;
    }
  }
  return { sampleSize: samples.length, samples, chronologicalOrder, distinctTimestamps: timestamps.size, timedSampleSize };
}

export interface ForecastCapacityInput {
  readonly profile: CapacityDropProfile;
  readonly plan: PlanCriteria;
  /** Free slots from the first D/E preview after removing net new discards only. */
  readonly firstFullDrops: number;
  readonly desiredFreeSlots?: number;
  readonly maxDrops?: number;
  /** Optional sensitivity analysis of the chronological sampling window. */
  readonly blockSize?: number;
  readonly horizonDrops?: number;
  /** Turn off the uncapped retention count when only warehouse free slots are needed. */
  readonly includeRetainedAtHorizon?: boolean;
}

export interface CapacityDropQuantiles {
  readonly p10: number | null;
  readonly median: number | null;
  readonly p90: number | null;
}

export type CapacitySamplingMethod = "chronological-block" | "iid" | "fixed";
export type CapacitySamplingFallbackReason = "missing-born" | "insufficient-timed-sample" | "single-observed-outcome";

export interface CapacityForecast {
  readonly status: "estimated" | "observation-limit" | "insufficient-sample";
  readonly sourceSampleSize: number;
  readonly timedSourceSampleSize: number;
  readonly minimumSourceSampleSize: number;
  readonly frequencyBiasNotice: typeof FREQUENCY_BIAS_NOTICE;
  readonly samplingMethod: CapacitySamplingMethod;
  readonly samplingFallbackReason: CapacitySamplingFallbackReason | null;
  readonly blockSize: number | null;
  /** Empirical mean; an observed boundary value does not establish the future rate. */
  readonly retainedPer100: number | null;
  /** Predictive mean used for the long-term rate target. */
  readonly modeledRetainedPer100: number | null;
  /** Predictive counts in a new batch of 100, even if the capacity event occurs earlier. */
  readonly retainedPer100Quantiles: CapacityDropQuantiles;
  readonly retainedAtHorizon: CapacityDropQuantiles | null;
  readonly freeSlotsAtHorizon?: CapacityDropQuantiles;
  /** Drops from the first cleanup to the next time the six-star inventory reaches capacity. */
  readonly firstFullDrops: number;
  /** Drops until free slots after D/E first fall below the requested reserve. */
  readonly reserveLossDrops: CapacityDropQuantiles | null;
  /** Drops from the first cleanup to capacity with no further space freed by the same D/E. */
  readonly finalFullDrops: CapacityDropQuantiles;
  readonly maxDrops: number;
  readonly runCount: number;
  readonly observedRuns: number;
}

/** Apply the same D/E to unlocked fresh drops. E affects D matches only. */
export function classifyCapacityDrops(samples: readonly YyxYuhun[], plan: PlanCriteria): Uint8Array {
  const discard = plan.discard.map(compileFilterCriteria);
  const rescue = plan.rescue.map(compileFilterCriteria);
  return Uint8Array.from(samples, item =>
    Number(!discard.some(matches => matches(item)) || rescue.some(matches => matches(item)))
  );
}

type RetentionSampling =
  | { method: "fixed" }
  | { method: "iid"; reason: CapacitySamplingFallbackReason; retained: number; sampleSize: number; logDiscardRates: number[] }
  | { method: "chronological-block"; prefix: Uint32Array; sampleSize: number; blockSize: number };

function buildRetentionSampling(
  profile: CapacityDropProfile, outcomes: Uint8Array, retained: number, fixed: boolean, blockSize: number
): RetentionSampling {
  if (fixed) return { method: "fixed" };
  const { sampleSize, chronologicalOrder: order } = profile;
  const iid = (reason: CapacitySamplingFallbackReason): RetentionSampling =>
    ({ method: "iid", reason, retained, sampleSize, logDiscardRates: [] });
  if (retained === 0 || retained === sampleSize) return iid("single-observed-outcome");
  if (order === null) return iid("missing-born");
  if (profile.sampleSize < blockSize * MIN_SOURCE_BLOCKS || profile.distinctTimestamps < MIN_SOURCE_BLOCKS) {
    return iid("insufficient-timed-sample");
  }

  // Circular windows give every source drop equal marginal weight. Extending
  // the prefix sum once lets each block contribute its total in constant time.
  const prefix = new Uint32Array(profile.sampleSize + blockSize + 1);
  for (let index = 0; index < prefix.length - 1; index++) {
    prefix[index + 1] = prefix[index]! + outcomes[order[index % profile.sampleSize]!]!;
  }
  return { method: "chronological-block", prefix, sampleSize: profile.sampleSize, blockSize };
}

interface RetentionRun {
  /** At the retention limit this is the drop on which the limit was reached. */
  readonly drops: number;
  readonly retained: number;
  readonly reserveLossDrops: number | null;
}

function sampleGamma(shape: number, random: () => number): number {
  // Marsaglia–Tsang gamma sampler. Raising a uniform draw accounts for shape < 1.
  if (shape < 1) return sampleGamma(shape + 1, random) * (1 - random()) ** (1 / shape);
  const offset = shape - 1 / 3;
  const scale = 1 / Math.sqrt(9 * offset);
  for (;;) {
    const normal = Math.sqrt(-2 * Math.log1p(-random())) * Math.cos(2 * Math.PI * random());
    const base = 1 + scale * normal;
    if (base <= 0) continue;
    const cube = base ** 3;
    const uniform = 1 - random();
    if (Math.log(uniform) < normal ** 2 / 2 + offset * (1 - cube + Math.log(cube))) return offset * cube;
  }
}

function iidLogDiscardRate(sampleSize: number, retained: number, seed: number): number {
  // Draw the cumulative mass of retained ordinary cells and one half-weight
  // prior cell. Beta splits lazily sample the same Dirichlet weights for every
  // candidate, so more observed retention always gives more retained mass.
  const end = sampleSize + 2;
  const cut = retained + 1;
  let low = 0, high = end;
  let kept = 0, remaining = 1;
  for (;;) {
    const middle = low + Math.floor((high - low) / 2);
    const draw = mulberry32(seed ^ Math.imul(low + 1, 0xb5297a4d) ^ Math.imul(high, 0x68e31da4));
    const left = sampleGamma(middle - low - (low === 0 ? 0.5 : 0), draw);
    const right = sampleGamma(high - middle - (high === end ? 0.5 : 0), draw);
    const leftMass = remaining * left / (left + right);
    if (middle === cut) return Math.log1p(-(kept + leftMass));
    if (cut < middle) {
      high = middle;
      remaining = leftMass;
    } else {
      low = middle;
      kept += leftMass;
      remaining -= leftMass;
    }
  }
}

function forecastIidRun(
  logDiscardProbability: number, maxDrops: number, stopAtRetained: number, reserveLossAt: number | null, seed: number
): RetentionRun {
  const random = mulberry32(seed);
  let drops = 0, retained = 0;
  let reserveLossDrops = reserveLossAt === 0 ? 0 : null;

  // Fixed criteria retain each success permanently. Geometric jumps skip runs
  // of discards without simulating each of the potentially millions of drops.
  while (retained < stopAtRetained) {
    const waiting = Math.floor(Math.log1p(-random()) / logDiscardProbability) + 1;
    if (waiting > maxDrops - drops) return { drops: maxDrops, retained, reserveLossDrops };
    drops += waiting;
    retained++;
    if (retained === reserveLossAt) reserveLossDrops = drops;
  }
  return { drops, retained, reserveLossDrops };
}

function dropAtRetainedCount(prefix: Uint32Array, start: number, length: number, count: number): number {
  const target = prefix[start]! + count;
  let low = 1, high = length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (prefix[start + middle]! < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

function forecastBlockRun(
  sampling: Extract<RetentionSampling, { method: "chronological-block" }>,
  maxDrops: number, stopAtRetained: number, reserveLossAt: number | null, seed: number
): RetentionRun {
  const { blockSize, prefix, sampleSize } = sampling;
  const random = mulberry32(seed);
  let drops = 0, retained = 0;
  let reserveLossDrops = reserveLossAt === 0 ? 0 : null;
  while (drops < maxDrops && retained < stopAtRetained) {
    const start = Math.floor(random() * sampleSize);
    const length = Math.min(blockSize, maxDrops - drops);
    const nextRetained = retained + prefix[start + length]! - prefix[start]!;
    if (reserveLossAt !== null && retained < reserveLossAt && reserveLossAt <= nextRetained) {
      reserveLossDrops = drops + dropAtRetainedCount(prefix, start, length, reserveLossAt - retained);
    }
    if (nextRetained >= stopAtRetained) {
      return {
        drops: drops + dropAtRetainedCount(prefix, start, length, stopAtRetained - retained),
        retained: stopAtRetained,
        reserveLossDrops
      };
    }
    retained = nextRetained;
    drops += length;
  }
  return { drops, retained, reserveLossDrops };
}

function runRetentionPath(
  sampling: RetentionSampling, run: number, maxDrops: number, stopAtRetained = maxDrops, reserveLossAt: number | null = null
): RetentionRun {
  const seed = DEFAULT_SIMULATION_SEED + run;
  switch (sampling.method) {
    case "fixed": {
      const drops = Math.min(stopAtRetained, maxDrops);
      return { drops, retained: drops, reserveLossDrops: reserveLossAt !== null && reserveLossAt <= drops ? reserveLossAt : null };
    }
    case "iid": {
      // One rate per path models the uncertainty of the sample mean. Jeffreys'
      // two half-weight prior cells permit outcomes missing from the sample.
      const rate = sampling.logDiscardRates[run] ??= iidLogDiscardRate(sampling.sampleSize, sampling.retained, seed);
      return forecastIidRun(rate, maxDrops, stopAtRetained, reserveLossAt, seed);
    }
    case "chronological-block": return forecastBlockRun(sampling, maxDrops, stopAtRetained, reserveLossAt, seed);
  }
}

function dropQuantiles(completed: number[], runCount: number): CapacityDropQuantiles {
  completed.sort((a, b) => a - b);
  // Unfinished runs are past the upper limit. Keep them in the percentile denominator.
  const percentile = (fraction: number): number | null => completed[Math.ceil(runCount * fraction) - 1] ?? null;
  return { p10: percentile(CAPACITY_LOWER_QUANTILE), median: percentile(0.5), p90: percentile(0.9) };
}

const forecastSampling = new WeakMap<CapacityForecast, RetentionSampling>();

/** Forecast fixed-code cleanups on filling the warehouse, with the initial D/E already applied. */
export function forecastCapacity(input: ForecastCapacityInput): CapacityForecast {
  const {
    profile, plan, firstFullDrops, desiredFreeSlots = 0,
    maxDrops = DEFAULT_CAPACITY_MAX_DROPS, blockSize = DEFAULT_CAPACITY_BLOCK_SIZE, horizonDrops,
    includeRetainedAtHorizon = true
  } = input;
  if (!Number.isSafeInteger(firstFullDrops) || firstFullDrops < 0) throw new Error("首次清理后的空位必须为非负整数");
  if (!Number.isSafeInteger(desiredFreeSlots) || desiredFreeSlots < 0) throw new Error("空位目标必须为非负整数");
  if (!Number.isSafeInteger(maxDrops) || maxDrops < 1) throw new Error("观测件数上限必须为正整数");
  if (!Number.isSafeInteger(blockSize) || blockSize < 1) throw new Error("采样分块大小必须为正整数");
  if (horizonDrops !== undefined && (!Number.isSafeInteger(horizonDrops) || horizonDrops < 0 || horizonDrops > maxDrops)) {
    throw new Error("预测获取件数必须介于零与观测上限之间");
  }

  const outcomes = classifyCapacityDrops(profile.samples, plan);
  const retained = outcomes.reduce((sum, outcome) => sum + outcome, 0);
  const observedMean = profile.sampleSize ? 100 * retained / profile.sampleSize : null;
  const sampling = buildRetentionSampling(profile, outcomes, retained, plan.discard.length === 0, blockSize);
  const enoughSamples = profile.sampleSize >= MIN_CAPACITY_SOURCE_SAMPLE_SIZE;
  const canPredict = enoughSamples || sampling.method === "fixed";
  const modeledMean = sampling.method === "fixed" ? 100
    : !enoughSamples ? null
    : sampling.method === "iid" ? 100 * (retained + 0.5) / (profile.sampleSize + 1)
    : observedMean;
  const runCount = canPredict ? CAPACITY_RUN_COUNT : 0;
  const reserveLossAt = desiredFreeSlots === 0 ? null : Math.max(0, firstFullDrops - desiredFreeSlots + 1);
  const completed: number[] = [];
  const reserveCompleted: number[] = [];
  const per100: number[] = [];
  const atHorizon: number[] = [];
  const freeAtHorizon: number[] = [];
  for (let run = 0; run < runCount; run++) {
    const outcome = runRetentionPath(sampling, run, maxDrops, firstFullDrops, reserveLossAt);
    const full = outcome.retained === firstFullDrops;
    if (full) completed.push(outcome.drops);
    if (outcome.reserveLossDrops !== null) reserveCompleted.push(outcome.reserveLossDrops);
    const firstHundred = runRetentionPath(sampling, run, 100).retained;
    per100.push(firstHundred);
    if (horizonDrops !== undefined) {
      const retainedAtHorizon = horizonDrops === 100 ? firstHundred
        : !includeRetainedAtHorizon && full && outcome.drops <= horizonDrops ? firstFullDrops
        : !full && horizonDrops === maxDrops ? outcome.retained
        : runRetentionPath(sampling, run, horizonDrops, includeRetainedAtHorizon ? horizonDrops : firstFullDrops).retained;
      if (includeRetainedAtHorizon) atHorizon.push(retainedAtHorizon);
      freeAtHorizon.push(Math.max(0, firstFullDrops - retainedAtHorizon));
    }
  }
  const atZero = { p10: 0, median: 0, p90: 0 };
  const finalFullDrops = firstFullDrops === 0 ? atZero : dropQuantiles(completed, runCount);
  const reserveLossDrops = reserveLossAt === null ? null
    : reserveLossAt === 0 ? atZero : dropQuantiles(reserveCompleted, runCount);
  const freeSlotsAtHorizon = horizonDrops === undefined ? undefined
    : horizonDrops === 0 ? { p10: firstFullDrops, median: firstFullDrops, p90: firstFullDrops }
    : firstFullDrops === 0 ? atZero : dropQuantiles(freeAtHorizon, runCount);
  const result: CapacityForecast = {
    status: !canPredict && firstFullDrops > 0 ? "insufficient-sample" : finalFullDrops.p90 === null ? "observation-limit" : "estimated",
    sourceSampleSize: profile.sampleSize,
    timedSourceSampleSize: profile.timedSampleSize,
    minimumSourceSampleSize: MIN_CAPACITY_SOURCE_SAMPLE_SIZE,
    frequencyBiasNotice: FREQUENCY_BIAS_NOTICE,
    samplingMethod: sampling.method,
    samplingFallbackReason: sampling.method === "iid" ? sampling.reason : null,
    blockSize: sampling.method === "chronological-block" ? sampling.blockSize : null,
    retainedPer100: observedMean,
    modeledRetainedPer100: modeledMean,
    retainedPer100Quantiles: dropQuantiles(per100, runCount),
    retainedAtHorizon: horizonDrops === undefined || !includeRetainedAtHorizon ? null : dropQuantiles(atHorizon, runCount),
    ...(freeSlotsAtHorizon === undefined ? {} : { freeSlotsAtHorizon }),
    firstFullDrops,
    reserveLossDrops,
    finalFullDrops,
    maxDrops,
    runCount,
    observedRuns: completed.length
  };
  forecastSampling.set(result, sampling);
  return result;
}

/** The reserve still holds at the stated drop count in at least 91 of 100 paths. */
export function hasForecastReserveAfter(forecast: CapacityForecast, horizonDrops: number): boolean {
  const reserve = forecast.reserveLossDrops;
  if (reserve === null || !Number.isSafeInteger(horizonDrops) || horizonDrops < 0 || horizonDrops > forecast.maxDrops) return false;
  if (horizonDrops === 0) return reserve.p10 !== 0;
  return reserve.p10 === null ? forecast.runCount > 0 : reserve.p10 > horizonDrops;
}

/** Suggest an initial cleanup target that buffers later retention without raising any impact allowance. */
export function suggestLongTermFreeSlotTarget(input: {
  readonly baseline: CapacityForecast;
  readonly desiredFreeSlots: number;
  readonly horizonDrops: number;
  readonly maximumInitialFreeSlots: number;
}): number | null {
  const { baseline, desiredFreeSlots, horizonDrops, maximumInitialFreeSlots } = input;
  const sampling = forecastSampling.get(baseline);
  if (sampling === undefined || !Number.isSafeInteger(horizonDrops) || horizonDrops <= 0 || horizonDrops > baseline.maxDrops ||
      !Number.isSafeInteger(desiredFreeSlots) || desiredFreeSlots <= 0 ||
      !Number.isSafeInteger(maximumInitialFreeSlots) || maximumInitialFreeSlots <= Math.max(desiredFreeSlots, baseline.firstFullDrops) ||
      baseline.reserveLossDrops === null || baseline.runCount === 0 ||
      hasForecastReserveAfter(baseline, horizonDrops)) return null;

  // Only retention up to the feasible buffer can change the suggested target.
  const maximumBuffer = maximumInitialFreeSlots - desiredFreeSlots;
  const retentions = Array.from({ length: baseline.runCount }, (_, run) =>
    runRetentionPath(sampling, run, horizonDrops, maximumBuffer).retained
  ).sort((a, b) => a - b);
  // A loss on the horizon counts against P10. The 91st smallest count permits
  // at most nine paths to lose the reserve by the horizon.
  const rank = baseline.runCount - Math.ceil(baseline.runCount * CAPACITY_LOWER_QUANTILE);
  const target = desiredFreeSlots + retentions[rank]!;
  return target > Math.max(desiredFreeSlots, baseline.firstFullDrops) ? target : null;
}
