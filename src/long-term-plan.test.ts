import assert from "node:assert/strict";
import test from "node:test";
import { buildCapacityDropProfile, forecastCapacity } from "./capacity-forecast.js";
import { meetsLongTermGoal, warrantsLongTermSwitch, type LongTermCandidate } from "./long-term-plan.js";

const fixed = forecastCapacity({ profile: buildCapacityDropProfile([]), plan: { discard: [], rescue: [] }, firstFullDrops: 500, desiredFreeSlots: 100 });
function candidate(duration: number, rate: number, affectedCount = 0): LongTermCandidate {
  return { forecast: { ...fixed, modeledRetainedPer100: rate, reserveLossDrops: { p10: duration, median: duration, p90: duration } },
    releasedByPriority: [], affectedCount, ruleCount: 12, discardedCount: 100 };
}

test("keeps the verified pair for marginal gains and permits a switch when the stated goals are met", () => {
  const previous = candidate(700, 61);
  assert.equal(warrantsLongTermSwitch(previous, candidate(710, 60.8), 1000, 50), false);
  assert.equal(warrantsLongTermSwitch(previous, candidate(810, 61), 1000, 50), true);
  assert.equal(warrantsLongTermSwitch(previous, candidate(810, 61, 1), 1000, 50), false);
  assert.equal(warrantsLongTermSwitch(previous, candidate(660, 50), 1000, 50), false);
  assert.equal(warrantsLongTermSwitch(previous, candidate(700, 50), 1000, 50), true);
  assert.equal(warrantsLongTermSwitch(previous, candidate(1001, 50), 1000, 50), true);
});

test("uses the predictive mean for the retention cap even when the empirical sample retained zero", () => {
  const forecast = { ...candidate(2000, 50 / 101).forecast, retainedPer100: 0 };
  assert.equal(meetsLongTermGoal(forecast, 1000, 0), false);
  assert.equal(meetsLongTermGoal(forecast, 1000, 0.5), true);
});
