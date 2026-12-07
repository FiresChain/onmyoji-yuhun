import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildCapacityDropProfile,
  forecastCapacity,
  hasForecastReserveAfter,
  MIN_CAPACITY_SOURCE_SAMPLE_SIZE,
  suggestLongTermFreeSlotTarget
} from "./capacity-forecast.js";
import { filterShareFromDraft } from "./rules.js";
import type { FilterCriteriaDraft } from "./types.js";
import type { YyxYuhun } from "./yyx.js";

function item(id: string, overrides: Partial<YyxYuhun> = {}): YyxYuhun {
  return {
    id, name: "招财猫", suitId: 300010, position: 1, star: 6, level: 0,
    mainStat: "attack", mainValue: 100, subStats: { speed: 2.4 }, intrinsicStats: {},
    initialSubStats: { speed: 2.4 }, born: 0, lock: false, garbage: false,
    ...overrides
  };
}

function criteria(filter: FilterCriteriaDraft) {
  return filterShareFromDraft({
    headerHex: "00".repeat(16), planKind: "discard", groups: [{ name: "test", criteria: filter }]
  }).groups[0]!.criteria;
}

const items = Array.from({ length: MIN_CAPACITY_SOURCE_SAMPLE_SIZE }, (_, index) =>
  item(String(index), {
    name: index < 75 ? "招财猫" : "火灵",
    suitId: index < 75 ? 300010 : 300019,
    position: index < 75 ? 1 : 3,
    mainStat: index < 75 ? "attack" : "defense",
    lock: index % 3 === 0,
    garbage: index % 4 === 0
  })
);
const profile = buildCapacityDropProfile(items);

test("the drop profile resamples whole six-star +0 items with new inventory state", () => {
  const source = [
    item("locked", { lock: true, equipped: true }),
    item("historical", { garbage: true, subStats: { speed: 2.9, crit: 0.028 }, intrinsicStats: { crit: 0.08 } }),
    item("five", { star: 5 }),
    item("enhanced", { level: 1 })
  ];
  const profile = buildCapacityDropProfile(source);
  assert.equal(profile.sampleSize, 2);
  assert.deepEqual(profile.samples.map(({ id, garbage, lock, equipped }) => [id, garbage, lock, equipped]), [
    ["locked", false, false, false], ["historical", false, false, false]
  ]);
  assert.deepEqual(profile.samples[1]!.subStats, source[1]!.subStats);
  assert.deepEqual(profile.samples[1]!.intrinsicStats, source[1]!.intrinsicStats);
  assert.equal(source[0]!.lock, true);
  assert.equal(source[1]!.garbage, true);
});

test("the same D then E acts on every future six-star +0 piece before occupancy increases", () => {
  const input = {
    profile,
    plan: { discard: [criteria({ stars: [6] })], rescue: [criteria({ positions: [3], types: ["火灵"] })] },
    firstFullDrops: 200,
    desiredFreeSlots: 100
  };
  const result = forecastCapacity(input);
  assert.deepEqual(result, forecastCapacity(input));
  assert.equal(result.status, "estimated");
  assert.equal(result.samplingMethod, "iid");
  assert.equal(result.samplingFallbackReason, "missing-born");
  assert.equal(result.sourceSampleSize, 100);
  assert.equal(result.retainedPer100, 25);
  assert.equal(result.modeledRetainedPer100, 100 * 25.5 / 101);
  const { p10: retentionP10, p90: retentionP90 } = result.retainedPer100Quantiles;
  assert.ok(retentionP10 !== null && retentionP10 < 25);
  assert.ok(retentionP90 !== null && retentionP90 > 25);
  assert.equal(result.firstFullDrops, 200);
  assert.equal(result.observedRuns, result.runCount);
  const { p10, median, p90 } = result.finalFullDrops;
  assert.ok(p10 !== null && median !== null && p90 !== null);
  assert.ok(p10 > result.firstFullDrops && p10 < median && median < p90);
  assert.ok(median > 700 && median < 900);
  const reserveMedian = result.reserveLossDrops?.median;
  assert.ok(reserveMedian !== undefined && reserveMedian !== null && reserveMedian < median);
});

test("a strategy retaining every drop reaches the definitive full state on the first fill", () => {
  const result = forecastCapacity({ profile, plan: { discard: [], rescue: [] }, firstFullDrops: 500 });
  assert.equal(result.status, "estimated");
  assert.equal(result.samplingMethod, "fixed");
  assert.equal(result.retainedPer100, 100);
  assert.equal(result.modeledRetainedPer100, 100);
  assert.deepEqual(result.retainedPer100Quantiles, { p10: 100, median: 100, p90: 100 });
  assert.deepEqual(result.finalFullDrops, { p10: 500, median: 500, p90: 500 });
  assert.equal(result.reserveLossDrops, null);
});

test("the observation limit censors percentiles and never reports an infinite runway", () => {
  const capped = forecastCapacity({
    profile, plan: { discard: [criteria({ positions: [1] })], rescue: [] }, firstFullDrops: 2, maxDrops: 4
  });
  assert.equal(capped.status, "observation-limit");
  assert.ok(capped.observedRuns > 0 && capped.observedRuns < capped.runCount);
  assert.ok(capped.finalFullDrops.p10 !== null);
  assert.equal(capped.finalFullDrops.p90, null);
  const zeroRetained = forecastCapacity({
    profile, plan: { discard: [criteria({ positions: [1, 3] })], rescue: [] }, firstFullDrops: 2, maxDrops: 400
  });
  assert.equal(zeroRetained.retainedPer100, 0);
  assert.equal(zeroRetained.modeledRetainedPer100, 50 / 101);
  assert.equal(zeroRetained.samplingFallbackReason, "single-observed-outcome");
  assert.equal(zeroRetained.status, "observation-limit");
  assert.ok(zeroRetained.observedRuns > 0 && zeroRetained.observedRuns < zeroRetained.runCount);
  assert.equal(zeroRetained.finalFullDrops.p90, null);
  const allObservedRetained = forecastCapacity({
    profile, plan: { discard: [criteria({ positions: [6] })], rescue: [] }, firstFullDrops: 500
  });
  assert.equal(allObservedRetained.retainedPer100, 100);
  assert.equal(allObservedRetained.modeledRetainedPer100, 100 * 100.5 / 101);
  assert.equal(allObservedRetained.samplingFallbackReason, "single-observed-outcome");
  assert.ok(allObservedRetained.finalFullDrops.p90! > 500);
});

test("time-ordered windows reflect acquisition clusters, independent of snapshot row order", () => {
  const clustered = Array.from({ length: 1000 }, (_, index) => item(String(index), {
    position: index < 500 ? 1 : 3, born: 1_700_000_000 + index
  }));
  const simulate = (rows: YyxYuhun[], blockSize = 100) => forecastCapacity({
    profile: buildCapacityDropProfile(rows), plan: { discard: [criteria({ positions: [1] })], rescue: [] },
    firstFullDrops: 120, desiredFreeSlots: 100, horizonDrops: 100, maxDrops: 125, blockSize
  });
  const result = simulate(clustered);
  assert.deepEqual(result, simulate([...clustered].reverse()));
  assert.equal(result.samplingMethod, "chronological-block");
  assert.equal(result.blockSize, 100);
  assert.equal(result.timedSourceSampleSize, 1000);
  assert.equal(result.retainedPer100, 50);
  assert.equal(result.modeledRetainedPer100, 50);
  assert.deepEqual(result.retainedAtHorizon, result.retainedPer100Quantiles);
  assert.equal(result.retainedPer100Quantiles.p10, 0);
  assert.equal(result.retainedPer100Quantiles.p90, 100);
  assert.equal(result.finalFullDrops.median, null);
  assert.ok(result.reserveLossDrops!.p10! >= 21);

  const partial = simulate([{ ...clustered[0]!, born: 0 }, ...clustered.slice(1)]);
  assert.equal(partial.samplingFallbackReason, "missing-born");
  assert.equal(partial.timedSourceSampleSize, 999);
  assert.ok(partial.retainedPer100Quantiles.p10! > 35 && partial.retainedPer100Quantiles.p90! < 65);
  assert.equal(simulate(clustered.slice(300), 200).samplingFallbackReason, "insufficient-timed-sample");
});

test("nested IID plans preserve the retention and reserve ordering on shared paths", () => {
  const source = buildCapacityDropProfile(items.map((row, index) => index === 99 ? { ...row, position: 4 } : row));
  const simulate = (positions: number[]) => forecastCapacity({
    profile: source, plan: { discard: [criteria({ positions })], rescue: [] },
    firstFullDrops: 150, desiredFreeSlots: 100, horizonDrops: 200
  });
  const fewer = simulate([1, 4]);
  const more = simulate([1]);
  for (const rank of ["p10", "median", "p90"] as const) {
    assert.ok(fewer.retainedAtHorizon![rank]! <= more.retainedAtHorizon![rank]!);
    assert.ok(fewer.reserveLossDrops![rank]! >= more.reserveLossDrops![rank]!);
  }
});

test("the reserve falls below its target on the next retained drop after equality", () => {
  const plan = { discard: [], rescue: [] };
  const forecast = (desiredFreeSlots: number) => forecastCapacity({
    profile, plan, firstFullDrops: 500, desiredFreeSlots, maxDrops: 200
  });
  assert.deepEqual(forecast(501).reserveLossDrops, { p10: 0, median: 0, p90: 0 });
  assert.deepEqual(forecast(500).reserveLossDrops, { p10: 1, median: 1, p90: 1 });
  assert.deepEqual(forecast(301).reserveLossDrops, { p10: 200, median: 200, p90: 200 });
  assert.deepEqual(forecast(300).reserveLossDrops, { p10: null, median: null, p90: null });
  assert.deepEqual(forecast(301).finalFullDrops, { p10: null, median: null, p90: null });
  assert.equal(forecast(0).reserveLossDrops, null);
});

test("few sources suppress extrapolation while deterministic capacity remains known", () => {
  const fixedPlan = { discard: [], rescue: [] };
  const mixedPlan = { discard: [criteria({ positions: [1] })], rescue: [] };
  const smallProfile = buildCapacityDropProfile(items.slice(1));
  const noProfile = buildCapacityDropProfile([]);
  const small = forecastCapacity({
    profile: smallProfile, plan: mixedPlan, firstFullDrops: 100, desiredFreeSlots: 101, horizonDrops: 20
  });
  assert.equal(small.firstFullDrops, 100);
  assert.equal(small.status, "insufficient-sample");
  assert.equal(small.runCount, 0);
  assert.equal(small.modeledRetainedPer100, null);
  assert.deepEqual(small.retainedPer100Quantiles, { p10: null, median: null, p90: null });
  assert.deepEqual(small.freeSlotsAtHorizon, { p10: null, median: null, p90: null });
  assert.deepEqual(small.finalFullDrops, { p10: null, median: null, p90: null });
  assert.deepEqual(small.reserveLossDrops, { p10: 0, median: 0, p90: 0 });
  for (const sparse of [smallProfile, noProfile]) {
    const fixed = forecastCapacity({
      profile: sparse, plan: fixedPlan, firstFullDrops: 100, desiredFreeSlots: 80, horizonDrops: 20
    });
    assert.equal(fixed.status, "estimated");
    assert.equal(fixed.modeledRetainedPer100, 100);
    assert.deepEqual(fixed.retainedPer100Quantiles, { p10: 100, median: 100, p90: 100 });
    assert.deepEqual(fixed.freeSlotsAtHorizon, { p10: 80, median: 80, p90: 80 });
    assert.deepEqual(fixed.finalFullDrops, { p10: 100, median: 100, p90: 100 });
    assert.equal(hasForecastReserveAfter(fixed, 20), true);
    assert.equal(hasForecastReserveAfter(fixed, 21), false);
  }
  const full = forecastCapacity({ profile: noProfile, plan: fixedPlan, firstFullDrops: 0 });
  assert.equal(full.status, "estimated");
  assert.equal(full.retainedPer100, null);
  assert.deepEqual(full.finalFullDrops, { p10: 0, median: 0, p90: 0 });
});

test("a long-term candidate adds the upper retained-drop count to the original reserve", () => {
  const plan = { discard: [criteria({ positions: [1] })], rescue: [] };
  const desiredFreeSlots = 100;
  const horizonDrops = 200;
  const predict = (firstFullDrops: number, includeRetainedAtHorizon = true) => forecastCapacity({
    profile, plan, firstFullDrops, desiredFreeSlots, horizonDrops, includeRetainedAtHorizon
  });
  const baseline = predict(120);
  const target = suggestLongTermFreeSlotTarget({ baseline, desiredFreeSlots, horizonDrops, maximumInitialFreeSlots: 300 });
  assert.ok(target !== null && target > 150 && target < 170);
  assert.equal(hasForecastReserveAfter(predict(target), horizonDrops), true);
  assert.equal(predict(target).freeSlotsAtHorizon?.p10, desiredFreeSlots);
  assert.equal(hasForecastReserveAfter(predict(target - 1), horizonDrops), false);
  assert.equal(predict(target - 1).freeSlotsAtHorizon?.p10, desiredFreeSlots - 1);
  assert.deepEqual(predict(target, false).freeSlotsAtHorizon, predict(target).freeSlotsAtHorizon);
  assert.equal(predict(target, false).retainedAtHorizon, null);
});

test("horizon free slots are clipped at zero and reuse the right-censored terminal count", () => {
  const plan = { discard: [criteria({ positions: [1] })], rescue: [] };
  const horizonDrops = 300;
  const predict = (firstFullDrops: number, includeRetainedAtHorizon: boolean) => forecastCapacity({
    profile, plan, firstFullDrops, horizonDrops, maxDrops: horizonDrops, includeRetainedAtHorizon
  });
  assert.deepEqual(predict(2, false).freeSlotsAtHorizon, { p10: 0, median: 0, p90: 0 });
  assert.deepEqual(predict(2, true).freeSlotsAtHorizon, predict(2, false).freeSlotsAtHorizon);
  const censored = predict(500, false);
  assert.equal(censored.observedRuns, 0);
  assert.deepEqual(censored.freeSlotsAtHorizon, predict(500, true).freeSlotsAtHorizon);
  assert.ok(censored.freeSlotsAtHorizon!.p10! > 0);
});

test("an exact horizon tie needs one more slot, bounded by the current target limit", () => {
  const plan = { discard: [], rescue: [] };
  const desiredFreeSlots = 100;
  const baseline = forecastCapacity({ profile, plan, firstFullDrops: 120, desiredFreeSlots });
  const suggest = (horizonDrops: number, maximumInitialFreeSlots: number) =>
    suggestLongTermFreeSlotTarget({ baseline, desiredFreeSlots, horizonDrops, maximumInitialFreeSlots });
  assert.equal(suggest(20, 300), null);
  assert.equal(suggest(21, 300), 121);
  assert.equal(suggest(100, 131), 131);
  assert.equal(suggest(100, 120), null);
  assert.equal(suggest(baseline.maxDrops + 1, 300), null);
});

test("long-term cleanup skips absent targets, small profiles and right-censored reserves that meet the horizon", () => {
  const firstFullDrops = 150;
  const desiredFreeSlots = 100;
  const horizonDrops = 100;
  const maximumInitialFreeSlots = 300;
  const plan = { discard: [], rescue: [] };
  const suggest = (baseline: ReturnType<typeof forecastCapacity>) =>
    suggestLongTermFreeSlotTarget({ baseline, desiredFreeSlots, horizonDrops, maximumInitialFreeSlots });
  assert.equal(suggest(forecastCapacity({ profile, plan, firstFullDrops })), null);
  assert.equal(suggest(forecastCapacity({
    profile: buildCapacityDropProfile(items.slice(1)), plan: { discard: [criteria({ positions: [1] })], rescue: [] },
    firstFullDrops, desiredFreeSlots
  })), null);
  const allDiscard = forecastCapacity({
    profile, plan: { discard: [criteria({ stars: [6] })], rescue: [] }, firstFullDrops, desiredFreeSlots, maxDrops: horizonDrops
  });
  assert.equal(allDiscard.reserveLossDrops?.p10, null);
  assert.equal(hasForecastReserveAfter(allDiscard, horizonDrops), true);
  assert.equal(hasForecastReserveAfter(allDiscard, horizonDrops + 1), false);
  assert.equal(suggest(allDiscard), null);
});

test("simultaneous drops are mixed consistently regardless of the inventory export's row order", () => {
  const drops = Array.from({ length: 600 }, (_, i) => item(String(i), { born: Math.floor(i / 100) + 1, position: i % 100 < 50 ? 1 : 3 }));
  const result = (rows: YyxYuhun[]) => {
    const profile = buildCapacityDropProfile(rows);
    const order = profile.chronologicalOrder!.map(i => profile.samples[i]!.id);
    return { order, forecast: forecastCapacity({ profile, plan: { discard: [criteria({ positions: [1] })], rescue: [] }, firstFullDrops: 500 }) };
  };
  const original = result(drops);
  assert.deepEqual(original, result([...drops].reverse()));
  assert.notDeepEqual(original.order, drops.map(piece => piece.id));
});
