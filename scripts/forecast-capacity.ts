/** Replay a local yyx/OnmyojiHub snapshot with the built-in preset. Output aggregates only. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createBuiltinPresetRules } from "../src/builtin-preset.js";
import {
  buildCapacityDropProfile, classifyCapacityDrops, DEFAULT_CAPACITY_MAX_DROPS,
  forecastCapacity, hasForecastReserveAfter, MIN_CAPACITY_SOURCE_SAMPLE_SIZE
} from "../src/capacity-forecast.js";
import type { PlanCriteria } from "../src/plan-comparison.js";
import { defaultRetentionStrategies } from "../src/retention-strategies.js";
import { DEFAULT_STATIC_RETENTION_POLICY, filterShareFromDraft } from "../src/rules.js";
import { YuhunWorkflow, type GeneratedPlanDTO } from "../src/workflow.js";
import { parseGameSnapshot, type YyxYuhun } from "../src/yyx.js";

const [path, targetText = "500", horizonText = "500", reserveText, rateText] = process.argv.slice(2);
if (!path) throw new Error("请提供本地御魂快照路径，可依次填写首轮目标空位、计划获取件数、长期预留空位和每百件平均净留上限。");
const desiredFreeSlots = Number(targetText);
const plannedDrops = Number(horizonText);
const longTermReserve = reserveText === undefined ? undefined : Number(reserveText);
const maximumRetainedPer100 = rateText === undefined ? undefined : Number(rateText);
if (!Number.isSafeInteger(desiredFreeSlots) || desiredFreeSlots < 0) throw new Error("目标空位必须为非负整数");
if (!Number.isSafeInteger(plannedDrops) || plannedDrops < 0 || plannedDrops > DEFAULT_CAPACITY_MAX_DROPS) {
  throw new Error(`计划获取件数须为 0 至 ${DEFAULT_CAPACITY_MAX_DROPS} 的整数`);
}
if (longTermReserve !== undefined && (!Number.isSafeInteger(longTermReserve) || longTermReserve < 1)) {
  throw new Error("长期预留空位必须为正整数");
}
if (maximumRetainedPer100 !== undefined && (!Number.isFinite(maximumRetainedPer100) || maximumRetainedPer100 < 0 || maximumRetainedPer100 > 100)) {
  throw new Error("每百件平均净留上限须在 0 至 100 之间");
}

const contents = await readFile(path);
const snapshot = JSON.parse(contents.toString("utf8"));
const parsed = parseGameSnapshot(snapshot);
const rules = createBuiltinPresetRules();
const settings = {
  staticPolicy: DEFAULT_STATIC_RETENTION_POLICY, desiredFreeSlots, retainedImpactPercent: 0,
  ...(longTermReserve === undefined ? {} : { longTermReserve }),
  ...(maximumRetainedPer100 === undefined ? {} : { maximumRetainedPer100 })
};
const horizons = [...new Set([0, plannedDrops])];

function analyzeSnapshot(input: unknown, sha256: string): YuhunWorkflow {
  const workflow = new YuhunWorkflow();
  workflow.importSnapshot(input, sha256);
  workflow.analyze({
    templateIds: [], riskTier: "tier0", defaultDisposition: "discard",
    rules, retentionStrategies: defaultRetentionStrategies()
  });
  return workflow;
}

const workflow = analyzeSnapshot(snapshot, createHash("sha256").update(contents).digest("hex"));
for (const horizon of horizons) {
  const { summary } = workflow.generatePlan({ ...settings, plannedDrops: horizon });
  console.log(JSON.stringify({
    plannedDrops: horizon, desiredFreeSlots: summary.desiredFreeSlots,
    capacity: summary.capacityProjection, forecast: summary.capacityForecast,
    protectedPresetConflictCount: summary.protectedPresetConflictCount,
    goal: summary.longTermGoal, groups: { discard: summary.discardGroupCount, rescue: summary.rescueGroupCount }
  }));
}

function criteriaFor({ discardDraft, rescueDraft }: GeneratedPlanDTO): PlanCriteria {
  return {
    discard: discardDraft ? filterShareFromDraft(discardDraft).groups.map(group => group.criteria) : [],
    rescue: rescueDraft ? filterShareFromDraft(rescueDraft).groups.map(group => group.criteria) : []
  };
}

function trainingSnapshot(cutoff: number): unknown {
  const knownEarlier = ({ born }: { born?: number }) =>
    typeof born === "number" && Number.isSafeInteger(born) && born > 0 && born < cutoff;
  if (parsed.format === "yyx") {
    // Retain only the equipped flags of training pieces from the full export.
    const equips = parsed.items.filter(item => knownEarlier(item) && item.equipped).map(item => item.id);
    return {
      version: snapshot.version, timestamp: snapshot.timestamp,
      data: { hero_equips: snapshot.data.hero_equips.filter(knownEarlier), heroes: [{ equips }] }
    };
  }
  const payload = typeof snapshot.equip_desc === "string" ? JSON.parse(snapshot.equip_desc) : snapshot.equip_desc;
  // Hub fallback IDs depend on object order, so mark equipped rows before reindexing.
  const inventory = Object.entries<{ born?: number }>(payload.inventory).flatMap(([id, row], index) =>
    knownEarlier(row) ? [[id, parsed.items[index]!.equipped ? { ...row, herouid: "" } : row] as const] : []);
  return { equip_desc: { inventory: Object.fromEntries(inventory) } };
}

function evaluateHeldOut(items: readonly YyxYuhun[], plan: PlanCriteria, initialFreeSlots: number, reserve: number) {
  const outcomes = classifyCapacityDrops(items, plan);
  const prefix = new Uint32Array(outcomes.length + 1);
  for (let index = 0; index < outcomes.length; index++) prefix[index + 1] = prefix[index]! + outcomes[index]!;
  const thresholdEvent = (retained: number) => {
    const observed = retained <= 0 ? 0 : prefix.indexOf(retained);
    return observed === -1 ? null : observed;
  };
  const per100: number[] = [];
  for (let end = 100; end <= outcomes.length; end += 100) per100.push(prefix[end]! - prefix[end - 100]!);
  const atHorizon = plannedDrops && plannedDrops <= outcomes.length ? prefix[plannedDrops]! : null;
  const freeSlotsAtHorizon = atHorizon === null ? null : Math.max(0, initialFreeSlots - atHorizon);
  return {
    retainedPer100: prefix[outcomes.length]! * 100 / outcomes.length,
    complete100DropBatches: per100,
    retainedAtHorizon: atHorizon,
    freeSlotsAtHorizon,
    reserveIntactAtHorizon: freeSlotsAtHorizon === null || reserve === 0 ? null : freeSlotsAtHorizon >= reserve,
    reserveLossDrops: reserve === 0 ? null : thresholdEvent(initialFreeSlots - reserve + 1),
    finalFullDrops: thresholdEvent(initialFreeSlots)
  };
}

function chronologicalCheck() {
  const fullProfile = buildCapacityDropProfile(parsed.items);
  if (fullProfile.chronologicalOrder === null) return { status: "missing-born" };
  const ordered = fullProfile.chronologicalOrder.map(index => fullProfile.samples[index]!);
  const cutoff = ordered[Math.floor(ordered.length * 0.8)]?.born;
  if (cutoff === undefined) return { status: "insufficient-sample" };
  // Never split equal timestamps between training and holdout.
  const heldOut = ordered.filter(item => item.born >= cutoff);
  const rawTraining = trainingSnapshot(cutoff);
  const trainingItems = parseGameSnapshot(rawTraining).items;
  const profile = buildCapacityDropProfile(trainingItems);
  if (Math.min(profile.sampleSize, heldOut.length) < MIN_CAPACITY_SOURCE_SAMPLE_SIZE) {
    return { status: "insufficient-sample", trainingSamples: profile.sampleSize, heldOutSamples: heldOut.length };
  }
  const training = analyzeSnapshot(rawTraining, createHash("sha256").update(JSON.stringify(rawTraining)).digest("hex"));
  return {
    status: "evaluated",
    trainingSamples: profile.sampleSize,
    heldOutSamples: heldOut.length,
    observedThroughDrops: heldOut.length,
    timestampSplitNotice: "按获取时间留出后段。导出文件记录当前的库存和状态，无法重建历史库存。",
    candidates: horizons.map(horizon => {
      const generated = training.generatePlan({ ...settings, plannedDrops: horizon });
      const plan = criteriaFor(generated);
      const summary = generated.summary;
      if (summary.capacityProjection === null) throw new Error("训练方案未生成容量测算");
      const firstFullDrops = summary.capacityProjection.after.freeSlots;
      const reserve = plannedDrops > 0 ? longTermReserve ?? Math.max(1, summary.desiredFreeSlots ?? 0) : summary.desiredFreeSlots ?? 0;
      const actual = evaluateHeldOut(heldOut, plan, firstFullDrops, reserve);
      return {
        plannedDrops: horizon,
        firstFullDrops,
        desiredFreeSlots: summary.desiredFreeSlots,
        reserve,
        groups: { discard: plan.discard.length, rescue: plan.rescue.length },
        protectedPresetConflictCount: summary.protectedPresetConflictCount,
        goal: summary.longTermGoal,
        actual,
        predictions: [50, 100, 200].map(blockSize => {
          const predictHorizon = plannedDrops > 0 && plannedDrops <= heldOut.length ? plannedDrops : undefined;
          const forecast = forecastCapacity({
            profile, plan, firstFullDrops, desiredFreeSlots: reserve, blockSize,
            ...(predictHorizon === undefined ? {} : { horizonDrops: predictHorizon })
          });
          const { p10, p90 } = forecast.retainedPer100Quantiles;
          return {
            requestedBlockSize: blockSize,
            samplingMethod: forecast.samplingMethod,
            samplingFallbackReason: forecast.samplingFallbackReason,
            retainedPer100: forecast.retainedPer100,
            modeledRetainedPer100: forecast.modeledRetainedPer100,
            retainedPer100Quantiles: forecast.retainedPer100Quantiles,
            heldOutBatchesInsideP10P90: p10 === null || p90 === null ? null : actual.complete100DropBatches
              .filter(value => p10 <= value && value <= p90).length,
            retainedAtHorizon: forecast.retainedAtHorizon,
            ...(forecast.freeSlotsAtHorizon === undefined ? {} : { freeSlotsAtHorizon: forecast.freeSlotsAtHorizon }),
            reserveIntactAtHorizon: reserve && predictHorizon !== undefined ? hasForecastReserveAfter(forecast, predictHorizon) : null,
            reserveLossDrops: forecast.reserveLossDrops,
            finalFullDrops: forecast.finalFullDrops
          };
        })
      };
    })
  };
}

console.log(JSON.stringify({ chronologicalCheck: chronologicalCheck() }));
