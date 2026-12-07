<script setup lang="ts">
import ModalTransition from "../components/ModalTransition.vue";
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { ArrowDown, ArrowUp, Clipboard, Download, Play, Save, ShieldCheck, Eye, X, LoaderCircle, Search, Settings2 } from "@lucide/vue";
import { STAT_LABELS, type PlanSummaryDTO, type InventoryRowDTO, type PageDTO, type StatId } from "../../../src/browser.js";
import { RETENTION_STRATEGIES, normalizeRetentionStrategies, type RetentionStrategySetting } from "../../../src/retention-strategies.js";
import YuhunConditionEditor from "../components/YuhunConditionEditor.vue";
import { yuhunImage, yuhunDisplayName } from "../manual-target-config.js";
import { useWorkbenchStore } from "../store.js";
import { formatStatValue, formatNumber } from "../number-format.js";

const store = useWorkbenchStore();
const forecast = computed(() => store.plan?.capacityForecast);
const plannedDrops = ref<number | string>(500);
const longTermReserve = ref<number | string>(500);
const retainedLimit = ref<number | string>("");
const reviewPlanId = ref("");
const reviewPlans = computed(() => store.savedPlans.filter(plan => plan.discardCode || plan.rescueCode));
const planLibraryUnavailable = ref(false);
onMounted(async () => {
  try { await store.loadPlanLibrary(); }
  catch { planLibraryUnavailable.value = true; }
});
watch(reviewPlans, plans => {
  if (reviewPlanId.value && !plans.some(plan => plan.id === reviewPlanId.value)) reviewPlanId.value = "";
});
watch(() => [store.previousLongTerm, store.plan?.longTermGoal, store.desiredFreeSlots] as const, ([previous, goal, desired]) => {
  if (!goal && store.busy === "正在生成并预演 D/E") return;
  plannedDrops.value = goal?.plannedDrops ?? previous?.horizon ?? 500;
  longTermReserve.value = goal?.reserve ?? previous?.reserve ?? (desired || 500);
  retainedLimit.value = goal?.maximumRetainedPer100 ?? previous?.maximumRetainedPer100 ?? "";
}, { immediate: true });
function generateLongTerm(): void {
  const goal = [Number(plannedDrops.value), Number(longTermReserve.value), retainedLimit.value === "" ? undefined : Number(retainedLimit.value)] as const;
  if (reviewPlanId.value) void store.generatePlan(...goal, reviewPlanId.value);
  else void store.generatePlan(...goal);
}
const forecastReserve = computed(() => store.plan?.longTermGoal?.reserve ?? store.plan?.desiredFreeSlots);
function forecastCount(value: number | null): string {
  if (value !== null) return `${value.toLocaleString("zh-CN")} 件`;
  if (!forecast.value || forecast.value.status === "insufficient-sample") return "样本不足";
  return `超过 ${forecast.value.maxDrops.toLocaleString("zh-CN")} 件`;
}
const saveOpen = ref(false);
const saveName = ref("");
const saveError = ref("");
const saving = ref(false);
function openSave(): void {
  saveName.value = `方案 ${new Date().toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}`;
  saveError.value = "";
  saveOpen.value = true;
}
async function savePlan(): Promise<void> {
  saving.value = true;
  saveError.value = "";
  try {
    await store.saveCurrentPlan(saveName.value);
    saveOpen.value = false;
    store.notice = "方案已保存";
  } catch (reason) {
    saveError.value = reason instanceof Error ? reason.message : "保存失败";
  } finally { saving.value = false; }
}
const retentionSettingsOpen = ref(false);
const retentionSettingsSaving = ref(false);
const retentionSettingsError = ref("");
const retentionSettingsTrigger = ref<HTMLButtonElement | null>(null);
const retentionDialog = ref<HTMLFormElement | null>(null);
const draftStrategies = ref<RetentionStrategySetting[]>([]);
const retentionStrategyLabels = new Map(RETENTION_STRATEGIES.map(({ id, label }) => [id, label]));
const hasLegacyPotentialEvidence = computed(() => store.teamCalculations.some(report =>
  report.entities.some(entity => entity.potentialEvidence?.some(evidence =>
    evidence.strategy === "upgrade-upper-bound" && evidence.requiresNewSubstat === undefined
  ))
));

async function openRetentionSettings(): Promise<void> {
  draftStrategies.value = normalizeRetentionStrategies(store.retentionStrategies);
  retentionSettingsError.value = "";
  retentionSettingsOpen.value = true;
  await nextTick();
  retentionDialog.value?.focus();
}

function closeRetentionSettings(): void {
  if (!retentionSettingsSaving.value) retentionSettingsOpen.value = false;
}

async function saveRetentionSettings(): Promise<void> {
  if (retentionSettingsSaving.value || store.busy) return;
  retentionSettingsSaving.value = true;
  retentionSettingsError.value = "";
  await nextTick();
  retentionDialog.value?.focus();
  try {
    if (await store.setRetentionStrategies(draftStrategies.value)) {
      retentionSettingsOpen.value = false;
    } else {
      retentionSettingsError.value = store.error?.message ?? "策略分析未更新，请重试。";
    }
  } finally {
    retentionSettingsSaving.value = false;
  }
}

function setDraftStrategyEnabled(index: number, enabled: boolean): void {
  draftStrategies.value[index] = { ...draftStrategies.value[index]!, enabled };
}

async function moveDraftStrategy(index: number, direction: -1 | 1, event: MouseEvent): Promise<void> {
  const destination = index + direction;
  const strategies = draftStrategies.value;
  if (destination < 0 || destination >= strategies.length) return;
  const button = event.currentTarget as HTMLButtonElement;
  [strategies[index], strategies[destination]] = [strategies[destination]!, strategies[index]!];
  await nextTick();
  const focusTarget = button.disabled
    ? button.parentElement?.querySelector<HTMLButtonElement>("button:enabled")
    : button;
  focusTarget?.focus();
}

function trapRetentionFocus(event: KeyboardEvent): void {
  const controls = retentionDialog.value?.querySelectorAll<HTMLElement>("button:enabled, input:enabled");
  const first = controls?.[0];
  const last = controls?.[controls.length - 1];
  const current = document.activeElement;
  if (!first || !last) {
    event.preventDefault();
  } else if (current === retentionDialog.value || current === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

const impactOpen = ref(false);
const impactPage = ref(1);
const impactRows = computed(() => store.plan?.retentionImpact?.affectedItems ?? []);
const impactPageRows = computed(() => impactRows.value.slice((impactPage.value - 1) * 20, impactPage.value * 20));
watch(() => store.plan, () => { impactOpen.value = false; impactPage.value = 1; });
function updateRetainedImpactPercent(event: Event): void {
  const input = event.target as HTMLInputElement;
  store.setRetainedImpactPercent(Number(input.value));
  input.value = String(store.retainedImpactPercent);
}
const finalSixStarDiscardCount = computed(() => store.plan?.capacityProjection?.discardCount ?? store.plan?.finalNewDiscardCount ?? 0);
const targetShortfall = computed(() => {
  const after = store.plan?.capacityProjection?.after;
  return after
    ? Math.max(0, after.totalCount + (store.plan?.desiredFreeSlots ?? 0) - after.capacity)
    : Math.max(0, (store.plan?.requiredRelease ?? 0) - finalSixStarDiscardCount.value);
});
function updateDesiredFreeSlots(event: Event): void {
  const input = event.target as HTMLInputElement;
  store.setDesiredFreeSlots(input.value === "" ? 500 : Number(input.value));
  input.value = String(store.desiredFreeSlots);
}
function presetRuleCount(pool: "discard" | "enhance"): number {
  return store.plan?.presetCoverage?.rules.filter(rule => rule.pool === pool).length ?? 0;
}
const codePools = computed(() => ([
  { kind: "discard" as const, code: "D", title: "弃置码", pool: "正常池", count: store.plan?.discardGroupCount ?? 0, presetCount: presetRuleCount("discard"), value: store.plan?.discardCode, groups: store.plan?.groups.filter(group => group.code === "D") ?? [] },
  { kind: "rescue" as const, code: "E", title: "捡回码", pool: "弃置池", count: store.plan?.rescueGroupCount ?? 0, presetCount: presetRuleCount("enhance"), value: store.plan?.rescueCode, groups: store.plan?.groups.filter(group => group.code === "E" && group.pool === "combined") ?? [] }
]));
const poolLabels = { normal: "正常池", "new-garbage": "新弃置池", "historical-garbage": "历史弃置池", combined: "合并弃置池" };
type PreviewGroup = PlanSummaryDTO["groups"][number];
type PresetPreviewRule = NonNullable<PlanSummaryDTO["presetCoverage"]>["rules"][number];
const presetPools = computed(() => (["discard", "enhance"] as const).map(pool => ({
  pool,
  title: pool === "discard" ? "预设弃置规则" : "预设强化规则",
  rules: store.plan?.presetCoverage?.rules.filter(rule => rule.pool === pool) ?? []
})));
const viewedRule = ref<PreviewGroup | PresetPreviewRule | null>(null);
const hitRule = ref<PreviewGroup | null>(null);
const hitPool = ref<PreviewGroup["pool"]>("normal");
const hitSearch = ref("");
const hitPage = ref<PageDTO<InventoryRowDTO> | null>(null);
const hitBusy = ref(false);
const hitError = ref("");
let hitRequest = 0;
const hitCounts = computed(() => store.plan?.groups.filter(group => group.code === hitRule.value?.code && group.index === hitRule.value?.index) ?? []);
function closeHits(): void {
  hitRequest++;
  hitRule.value = null;
  hitPage.value = null;
  hitBusy.value = false;
}
watch(() => store.plan, () => { viewedRule.value = null; closeHits(); });
async function loadHits(page = 1): Promise<void> {
  if (!hitRule.value) return;
  const sequence = ++hitRequest;
  hitBusy.value = true;
  hitError.value = "";
  hitPage.value = null;
  try {
    const result = await store.queryPreviewYuhun(hitRule.value.code, hitRule.value.index, hitPool.value, page, hitSearch.value);
    if (sequence === hitRequest) hitPage.value = result;
  } catch (reason) {
    if (sequence === hitRequest) hitError.value = reason instanceof Error ? reason.message : "读取命中御魂失败";
  } finally {
    if (sequence === hitRequest) hitBusy.value = false;
  }
}
function viewHits(group: PreviewGroup): void {
  viewedRule.value = null;
  hitRule.value = group;
  hitPool.value = group.pool;
  hitSearch.value = "";
  void loadHits();
}
function statValue(stat: StatId, value: number | undefined): string {
  return formatStatValue(stat, value, store.displayDecimalPlaces);
}
</script>

<template>
  <section class="page-heading"><div><span class="eyebrow">04 / CODES</span><h1>双码与预演</h1></div><span class="tag" :class="store.copyAllowed ? 'success-tag' : 'danger-tag'"><ShieldCheck :size="14" />{{ store.copyAllowed ? '复制门禁通过' : '复制已阻塞' }}</span></section>

  <div class="code-generation-actions">
    <div v-if="store.analysis" class="capacity-target">
      <label for="desired-free-slots">预期空位
        <input id="desired-free-slots" type="number" inputmode="numeric" min="0" :max="store.desiredFreeSlotsMaximum" step="100" :value="store.desiredFreeSlots" :disabled="!!store.busy || store.desiredFreeSlotsMaximum === 0" aria-describedby="capacity-target-help" @change="updateDesiredFreeSlots" />
      </label>
      <label for="retained-impact-percent">保留项允许影响比例
        <input id="retained-impact-percent" type="number" inputmode="decimal" min="0" max="100" step="0.1" :value="store.retainedImpactPercent" :disabled="!!store.busy" aria-describedby="retained-impact-help" @change="updateRetainedImpactPercent" /> %
      </label>
      <span id="retained-impact-help">正常池未锁定六星 +0 保留项共 {{ (store.analysis.impactEligibleCount ?? 0).toLocaleString() }} 件，已排除已装备、阵容用件和强化规则命中项。最多额外清理 {{ store.retainedImpactLimit.toLocaleString() }} 件。</span>
      <span id="capacity-target-help">本次至少需清理 {{ store.requiredReleaseForTarget.toLocaleString() }} 件六星御魂 · 空位目标上限 {{ store.desiredFreeSlotsMaximum.toLocaleString() }}</span>
      <span>优先级决定让步顺序，比例限制让步总量。</span>
    </div>
    <div class="code-generation-buttons">
      <button ref="retentionSettingsTrigger" type="button" class="secondary" aria-haspopup="dialog" :disabled="!store.snapshot || !!store.busy" @click="openRetentionSettings"><Settings2 :size="17" aria-hidden="true" />策略设置</button>
      <button v-if="store.plan" class="secondary" :disabled="!store.copyAllowed || !!store.busy || store.planLibraryBusy" @click="openSave"><Save :size="17" />保存方案</button>
      <button class="primary" :disabled="!store.analysis || !!store.busy || saving" @click="store.generatePlan()"><LoaderCircle v-if="store.busy === '正在生成并预演 D/E' || store.busy === '正在更新策略分析'" class="spin" :size="17" /><Play v-else :size="17" />{{ store.busy === '正在生成并预演 D/E' ? '正在生成…' : store.busy === '正在更新策略分析' ? '正在更新分析…' : store.plan ? '重新生成并预演' : '生成并预演' }}</button>
    </div>
  </div>

  <form v-if="store.analysis" class="forecast-form" aria-label="长期空位目标" @submit.prevent="generateLongTerm">
    <label for="planned-drops">计划再获取（件）<input id="planned-drops" v-model.number="plannedDrops" type="number" min="1" max="1000000" step="1" required :disabled="!!store.busy" /></label>
    <label for="long-term-reserve">整理后预留空位<input id="long-term-reserve" v-model.number="longTermReserve" type="number" min="1" :max="store.analysis.inventoryCapacity?.capacity" step="1" required :disabled="!!store.busy" /></label>
    <label for="retained-limit">每百件平均净留上限（选填）<input id="retained-limit" v-model.number="retainedLimit" type="number" min="0" max="100" step="0.1" placeholder="不限" :disabled="!!store.busy" /></label>
    <label for="long-term-review-plan">复核方案（选填）
      <select id="long-term-review-plan" v-model="reviewPlanId" :disabled="!!store.busy || !reviewPlans.length">
        <option value="">{{ planLibraryUnavailable ? '方案库暂不可用' : '自动' }}</option>
        <option v-for="entry in reviewPlans" :key="entry.id" :value="entry.id">{{ entry.name }}</option>
      </select>
    </label>
    <button class="secondary" type="submit" :disabled="!!store.busy">{{ reviewPlanId || store.previousLongTerm ? '复核并优化长期双码' : '按长期空位优化' }}</button>
  </form>

  <template v-if="store.plan">
    <div v-if="store.plan.desiredFreeSlots !== undefined" class="capacity-target-result" role="status" :class="{ 'target-unmet': !store.plan.desiredFreeSlotsReached }">
      <strong>预期空位 {{ store.plan.desiredFreeSlots.toLocaleString() }} · {{ store.plan.desiredFreeSlotsReached ? '预演达标' : `尚差 ${targetShortfall.toLocaleString()} 件六星御魂` }}</strong>
      <span v-if="!store.plan.longTermGoal && store.plan.requiredRelease === 0 && store.plan.finalNewDiscardCount > 0">当前库存已满足空位目标，本次仅执行预置方案，预计清理 {{ store.plan.finalNewDiscardCount.toLocaleString() }} 件。</span>
      <span v-else-if="!store.plan.longTermGoal && store.plan.requiredRelease === 0">当前库存已满足空位目标，本次无需弃置。</span>
      <span v-else-if="store.plan.desiredFreeSlotsReached">本次预计清理 {{ finalSixStarDiscardCount.toLocaleString() }} 件六星御魂。</span>
      <span v-else>当前规则和影响比例上限下，尚未达到空位目标。</span>
      <span>仅标记弃置不会立即增加空位；这里预估的是最终消耗或移除这些御魂后的容量。</span>
    </div>
    <div v-if="store.plan.protectedPresetConflictCount" class="inline-warning" role="alert">
      预设双码会净弃置 {{ store.plan.protectedPresetConflictCount }} 件已装备御魂、阵容用件或已启用策略的提升候选。请锁定冲突御魂并导入新快照，或调整预设。复制与导出已阻止。
      <details v-if="store.plan.presetConflicts?.length"><summary>查看冲突御魂与规则</summary><ul class="preset-conflicts"><li v-for="row in store.plan.presetConflicts" :key="row.row">第 {{ row.row }} 件 · {{ row.suit }} {{ row.position }} 号 · {{ STAT_LABELS[row.mainStat] }} · {{ row.subStatValues?.map(s => STAT_LABELS[s.stat] + ' ' + formatStatValue(s.stat, s.value)).join('、') }} · {{ row.matchedRuleNames.join('、') }}</li></ul></details>
    </div>
    <div v-if="store.plan.retentionImpact" class="capacity-target-result" data-testid="retained-impact-result" role="status">
      <strong>实际影响保留项 {{ impactRows.length.toLocaleString() }} 件 / {{ store.plan.retentionImpact.budget.toLocaleString() }} 件额度 · {{ formatNumber(store.plan.retentionImpact.actualPercent, store.displayDecimalPlaces) }}%</strong>
      <span>设置上限 {{ store.plan.retentionImpact.percent }}% · 强化规则命中项不计入额度。</span>
      <button v-if="impactRows.length" class="secondary" @click="impactOpen = true; impactPage = 1">查看影响明细</button>
    </div>
    <div v-if="store.plan.capacityProjection && store.plan.cleanupComparison" class="metric-strip six capacity-strip" aria-label="双码预演清理对账">
      <div data-testid="plan-marked-count"><span>标记数量</span><strong>{{ store.plan.cleanupComparison.markedCount.toLocaleString() }}</strong></div>
      <div data-testid="plan-cleanup-count"><span>方案清理数量</span><strong>{{ store.plan.cleanupComparison.planCleanupCount.toLocaleString() }}</strong></div>
      <div data-testid="plan-cleanup-difference"><span title="方案清理数量 - 全部标记数量；容量目标不要求清理所有标记">与标记数之差</span><strong>{{ store.plan.cleanupComparison.netDifference > 0 ? '+' : '' }}{{ store.plan.cleanupComparison.netDifference.toLocaleString() }}</strong></div>
      <div data-testid="plan-affected-count"><span :title="`未纳入方案 ${store.plan.cleanupComparison.missedMarkedCount.toLocaleString()} 件，额外清理 ${store.plan.cleanupComparison.extraCleanupCount.toLocaleString()} 件`">与标记不一致</span><strong>{{ store.plan.cleanupComparison.affectedCount.toLocaleString() }}</strong></div>
      <div data-testid="plan-capacity-after-count"><span>应用后御魂</span><strong>{{ store.plan.capacityProjection.after.totalCount.toLocaleString() }}</strong></div>
      <div data-testid="plan-capacity-after-free"><span>应用后空位</span><strong>{{ store.plan.capacityProjection.after.overCapacityCount > 0 ? `超出 ${store.plan.capacityProjection.after.overCapacityCount.toLocaleString()}` : store.plan.capacityProjection.after.freeSlots.toLocaleString() }}</strong></div>
    </div>
    <div v-if="store.plan.cleanupComparison && store.plan.cleanupComparison.affectedCount > 0" class="inline-warning cleanup-difference-note">未纳入方案 {{ store.plan.cleanupComparison.missedMarkedCount.toLocaleString() }} 件 · 额外清理 {{ store.plan.cleanupComparison.extraCleanupCount.toLocaleString() }} 件。达到空位目标即可，无需清理全部标记。</div>
    <section v-if="forecast" class="capacity-forecast" aria-labelledby="forecast-title">
      <h2 id="forecast-title">持续获取御魂后，多久再满仓？</h2>
      <dl>
        <div><dt>每百件预计净留（占用空位）</dt><dd>{{ forecast.modeledRetainedPer100 == null ? '样本不足' : formatNumber(forecast.modeledRetainedPer100, store.displayDecimalPlaces) + ' 件' }}</dd></div>
        <div v-if="forecast.retainedPer100Quantiles?.median != null"><dt>每百件净留（P10 / 中位 / P90）</dt><dd>{{ forecast.retainedPer100Quantiles.p10 }} / {{ forecast.retainedPer100Quantiles.median }} / {{ forecast.retainedPer100Quantiles.p90 }} 件</dd></div>
        <div v-if="forecast.freeSlotsAtHorizon?.p10 != null && store.plan.longTermGoal"><dt>再获取 {{ store.plan.longTermGoal.plannedDrops.toLocaleString() }} 件后整理可留空位（保守 P10 / 中位）</dt><dd>{{ forecast.freeSlotsAtHorizon.p10.toLocaleString() }} / {{ forecast.freeSlotsAtHorizon.median?.toLocaleString() }} 格</dd></div>
        <div><dt>首次满仓前可再获取</dt><dd>{{ forecastCount(forecast.firstFullDrops) }}</dd></div>
        <div v-if="forecast.reserveLossDrops"><dt>整理后首次低于 {{ forecastReserve?.toLocaleString() }} 空位（保守 P10）</dt><dd>{{ forecastCount(forecast.reserveLossDrops.p10) }}</dd></div>
        <div><dt>累计获取至整理后仍满仓（中位数）</dt><dd>{{ forecastCount(forecast.finalFullDrops.median) }}</dd></div>
      </dl>
      <p v-if="forecast.status === 'insufficient-sample'">快照中有 {{ forecast.sourceSampleSize.toLocaleString() }} 件六星 +0 御魂，估算后续掉落至少需要 {{ forecast.minimumSourceSampleSize }} 件。</p>
      <template v-else>
        <p v-if="forecast.runCount && forecast.finalFullDrops.p10 !== null">整理后仍满仓的第 10 至 90 百分位为 {{ forecastCount(forecast.finalFullDrops.p10) }} 至 {{ forecastCount(forecast.finalFullDrops.p90) }}。</p>
        <p v-if="forecast.observedRuns < forecast.runCount">{{ forecast.runCount - forecast.observedRuns }} / {{ forecast.runCount }} 次模拟在累计 {{ forecast.maxDrops.toLocaleString() }} 件时仍能腾出空位。</p>
      </template>
      <p v-if="forecast.samplingMethod === 'fixed'">当前没有 D 弃置规则，每新增一件六星御魂就占用一个空位。</p>
      <p v-else-if="forecast.samplingMethod === 'chronological-block'">按获取时间连续抽取 {{ forecast.blockSize }} 件一批，保留集中刷取时的波动。</p>
      <p v-else-if="forecast.samplingMethod === 'iid'">{{ forecast.samplingFallbackReason === 'single-observed-outcome' ? '样本只出现一种筛选结果，估算已计入未观测结果的可能。' : '获取时间或连续批次数量不足，按单件随机估算，集中刷取时的波动可能更大。' }}</p>
      <p v-if="store.plan.futureValueProtection?.legacyTargetCount">有 {{ store.plan.futureValueProtection.legacyTargetCount }} 个式神沿用旧搭配结果，重新计算可补齐高初值御魂的提升评估。</p>
      <p v-if="store.plan.futureValueProtection?.presetFutureRiskRuleCount">现有预设中有 {{ store.plan.futureValueProtection.presetFutureRiskRuleCount }} 条弃置规则可能命中以后获得的受保护形态，捡回码未完全覆盖。涉及{{ store.plan.futureValueProtection.presetFutureRiskRuleNames?.join('、') }}。</p>
      <p v-if="store.plan.longTermGoal && forecastReserve && forecast.firstFullDrops >= forecastReserve">要一直留足 {{ forecastReserve.toLocaleString() }} 格，本轮再获取 {{ Math.max(0, forecast.firstFullDrops - forecastReserve).toLocaleString() }} 件就应整理；后续可复用同一双码。</p>
      <p v-if="!store.teamCalculations.some(report => report.successfulCount > 0)">当前未纳入个人阵容搭配结果，阵容专属提升需要先计算搭配。</p>
      <p>按 {{ forecast.sourceSampleSize.toLocaleString() }} 件六星 +0 的套装和属性组合估算，样本受以往筛选影响。每次整理先用 D 标记，再用 E 捡回，核对后移除本轮净弃置。预测期间按强化、锁定和阵容目标均无变动估算。</p>
      <p v-if="store.plan.longTermGoal" role="status">再获取 {{ store.plan.longTermGoal.plannedDrops.toLocaleString() }} 件后预留 {{ forecastReserve?.toLocaleString() }} 个空位<span v-if="store.plan.longTermGoal.maximumRetainedPer100 !== undefined">，每百件平均净留上限 {{ store.plan.longTermGoal.maximumRetainedPer100 }} 件</span>。{{ store.plan.protectedPresetConflictCount ? '本次有保护冲突，不能使用此方案。' : store.plan.longTermGoal.reached === null ? '样本不足，无法判断。' : store.plan.longTermGoal.reached ? '本方案达到长期目标。' : '已比较的方案未达到全部目标。' }}常规首清空位 {{ store.plan.longTermGoal.baselineFreeSlots.toLocaleString() }} 个，本方案 {{ forecast.firstFullDrops.toLocaleString() }} 个。</p>
      <p v-if="store.plan.longTermGoal?.previousPlan === 'reused'">复核通过，本次沿用原码。</p>
      <p v-else-if="store.plan.longTermGoal?.previousPlan === 'replaced'">本次复核生成了新的长期方案。</p>
    </section>
    <p v-else-if="store.plan.capacityProjection" class="forecast-legacy">重新生成双码即可查看持续入库预估。</p>
    <section v-if="store.plan.presetCoverage?.rules.length" aria-labelledby="preset-preview-title">
      <div class="section-toolbar unframed">
        <div>
          <h2 id="preset-preview-title">预置方案命中</h2>
          <span>正常池未锁定御魂命中 {{ store.plan.presetCoverage.coveredCount.toLocaleString() }} 件 · 历史弃置池捡回 {{ (store.plan.presetCoverage.historicalRestoreCount ?? 0).toLocaleString() }} 件</span>
          <span>未命中预置规则的正常池未锁定六星 +0 御魂 {{ store.plan.presetCoverage.uncoveredCount.toLocaleString() }} 件</span>
        </div>
      </div>
      <div class="preset-pools generated-code-pools">
        <article v-for="pool in presetPools" :key="pool.pool" class="preset-pool preset-preview-pool" :class="{ 'discard-pool': pool.pool === 'discard' }">
          <header class="preset-pool-header"><div><h3>{{ pool.title }}</h3><p>{{ pool.rules.length }} 条 · 原始条件</p></div></header>
          <div v-for="rule in pool.rules" :key="rule.id" class="generated-rule">
            <div class="generated-rule-row">
              <span class="generated-rule-name"><strong>{{ rule.label }}</strong><small>{{ rule.criteria.types.join(' / ') || '全部御魂套装' }}</small></span>
              <span class="generated-rule-count">命中 {{ rule.matchedCount.toLocaleString() }} 件</span>
              <button class="icon-button" type="button" :title="`查看${rule.label}规则`" :aria-label="`查看${rule.label}规则`" @click="viewedRule = rule"><Eye :size="16" aria-hidden="true" /></button>
            </div>
          </div>
        </article>
      </div>
    </section>
    <section v-if="store.plan.strategyRetention" class="strategy-preview" aria-labelledby="strategy-preview-title">
      <div class="section-toolbar unframed"><div><h2 id="strategy-preview-title">策略优先级结果</h2><span>策略让步共 {{ store.plan.strategyRetention.releasedCount.toLocaleString() }} 件</span></div></div>
      <div v-if="store.plan.strategyRetention.strategies.length > 0" class="table-wrap">
        <table>
          <thead><tr><th scope="col">优先级</th><th scope="col">策略</th><th scope="col">保留</th><th scope="col">让步</th></tr></thead>
          <tbody><tr v-for="strategy in store.plan.strategyRetention.strategies" :key="strategy.id"><td>{{ strategy.priority }}</td><td>{{ strategy.label }}<small v-if="store.retentionStrategies.some(entry => entry.id === strategy.id && !entry.enabled)"> · 已停用</small></td><td>{{ strategy.retainedCount.toLocaleString() }} 件</td><td>{{ strategy.releasedCount.toLocaleString() }} 件</td></tr></tbody>
        </table>
      </div>
      <div v-else class="preset-empty">未启用保留策略</div>
    </section>
    <div class="section-toolbar unframed"><div><h2>双码规则</h2><span v-if="store.plan.presetRulesPreserved">保留预置规则的名称、条件和顺序，补充规则追加在末尾。</span></div><span class="tag">只读</span></div>
    <div class="preset-pools generated-code-pools">
      <article v-for="pool in codePools" :key="pool.code" class="preset-pool" :class="{ 'discard-pool': pool.kind === 'discard' }" :aria-label="pool.title">
        <header class="preset-pool-header">
          <div><span>{{ pool.code === 'D' ? 'DISCARD / D' : 'RESCUE / E' }}</span><h3>{{ pool.title }}</h3><p v-if="store.plan.presetRulesPreserved">预置 {{ pool.presetCount }} 组 · 追加 {{ pool.count - pool.presetCount }} 组 · {{ pool.pool }}</p><p v-else>{{ pool.count }} 组 · {{ pool.pool }}</p></div>
          <div class="code-actions">
            <button class="icon-button" :title="`复制${pool.title}`" :disabled="!store.copyAllowed || !pool.value" @click="store.copyCode(pool.kind)"><Clipboard :size="17" /></button>
            <button class="icon-button" :title="`导出${pool.title}二维码图片`" :disabled="!store.copyAllowed || !pool.value" @click="store.downloadCode(pool.kind)"><Download :size="17" /></button>
          </div>
        </header>
        <div v-if="store.copyAllowed" class="generated-code-value"><label :for="`generated-code-${pool.code}`">{{ pool.title }}</label><textarea :id="`generated-code-${pool.code}`" readonly :value="pool.value ?? `当前方案无需 ${pool.code} 码`" rows="3"></textarea></div>
        <div class="generated-rule-list">
          <div v-for="group in pool.groups" :key="`${pool.code}:${group.index}`" class="generated-rule" :data-testid="`preview-rule-${pool.code}-${group.index}`">
            <div class="generated-rule-row"><span class="generated-rule-name"><strong>{{ group.name }}</strong><small><template v-if="store.plan.presetRulesPreserved">{{ group.index < pool.presetCount ? '预置' : '追加' }} · </template>{{ group.criteria?.types.join(' / ') || '全部御魂套装' }}</small></span><span class="generated-rule-count">命中 {{ group.expected.toLocaleString() }} 件</span>
              <div class="generated-rule-actions"><button class="icon-button" title="查看规则" aria-label="查看规则" @click="viewedRule = group"><Eye :size="16" /></button><button class="icon-button" title="查看命中御魂" aria-label="查看命中御魂" @click="viewHits(group)"><Search :size="16" /></button></div>
            </div>
          </div>
          <div v-if="pool.groups.length === 0" class="preset-empty"><strong>暂无{{ pool.title }}规则</strong><span>当前方案无需执行此步骤。</span></div>
        </div>
      </article>
    </div>
  </template>
  <div v-else class="empty-state"><ShieldCheck :size="32" /><strong>尚未生成双码</strong><span>完成账号分析后，即可生成并预演。</span></div>
  <ModalTransition :trigger="retentionSettingsTrigger">
  <div v-if="retentionSettingsOpen" class="modal-backdrop" @click.self="closeRetentionSettings" @keydown.esc.prevent.stop="closeRetentionSettings" @keydown.tab="trapRetentionFocus">
    <form ref="retentionDialog" class="import-dialog retention-settings-dialog" role="dialog" aria-modal="true" aria-labelledby="retention-settings-title" aria-describedby="retention-settings-help" :aria-busy="retentionSettingsSaving" tabindex="-1" @submit.prevent="saveRetentionSettings">
      <header>
        <h2 id="retention-settings-title">策略优先级</h2>
        <button type="button" class="icon-button" aria-label="关闭策略设置" :disabled="retentionSettingsSaving" @click="closeRetentionSettings"><X :size="18" aria-hidden="true" /></button>
      </header>
      <div class="rule-form">
        <p id="retention-settings-help">从高到低排列。空位不足时，低优先级先让步。</p>
        <p v-if="hasLegacyPotentialEvidence">旧阵容结果中的未分类御魂继续保留。重新计算阵容后可按策略排序。</p>
        <ol class="retention-order" role="list">
          <li v-for="(strategy, index) in draftStrategies" :key="strategy.id" :data-strategy="strategy.id">
            <label>
              <span class="tag neutral" :aria-label="`优先级 ${index + 1}`">{{ index + 1 }}</span>
              <input type="checkbox" :checked="strategy.enabled" :disabled="retentionSettingsSaving || !!store.busy"
                @change="setDraftStrategyEnabled(index, ($event.target as HTMLInputElement).checked)" />
              <span>{{ retentionStrategyLabels.get(strategy.id) }}</span>
            </label>
            <div class="retention-order-actions">
              <button type="button" class="icon-button" :aria-label="`上移${retentionStrategyLabels.get(strategy.id)}`"
                :disabled="index === 0 || retentionSettingsSaving || !!store.busy" @click="moveDraftStrategy(index, -1, $event)"><ArrowUp :size="16" aria-hidden="true" /></button>
              <button type="button" class="icon-button" :aria-label="`下移${retentionStrategyLabels.get(strategy.id)}`"
                :disabled="index === draftStrategies.length - 1 || retentionSettingsSaving || !!store.busy" @click="moveDraftStrategy(index, 1, $event)"><ArrowDown :size="16" aria-hidden="true" /></button>
            </div>
          </li>
        </ol>
        <p v-if="retentionSettingsError" class="inline-warning" role="alert">{{ retentionSettingsError }}</p>
      </div>
      <footer>
        <button type="button" :disabled="retentionSettingsSaving" @click="closeRetentionSettings">{{ retentionSettingsError ? '关闭' : '取消' }}</button>
        <button class="primary" type="submit" :disabled="retentionSettingsSaving || !!store.busy">
          <LoaderCircle v-if="retentionSettingsSaving" class="spin" :size="16" aria-hidden="true" /><Save v-else :size="16" aria-hidden="true" />
          {{ retentionSettingsSaving ? '正在更新分析…' : retentionSettingsError ? '重试' : '保存' }}
        </button>
      </footer>
    </form>
  </div>
  </ModalTransition>
  <ModalTransition>
  <div v-if="impactOpen" class="modal-backdrop" @click.self="impactOpen = false" @keydown.esc="impactOpen = false">
    <section class="import-dialog hit-dialog" role="dialog" aria-modal="true" aria-labelledby="impact-title">
      <header><h2 id="impact-title">额外清理的保留项 · {{ impactRows.length }} 件</h2><button class="icon-button" aria-label="关闭" @click="impactOpen = false"><X :size="18" /></button></header>
      <div class="table-wrap"><table class="inventory-table"><thead><tr><th>#</th><th>套装</th><th>位置</th><th>主属性</th><th>副属性</th><th>原保留原因</th></tr></thead><tbody>
        <tr v-for="row in impactPageRows" :key="row.row"><td>{{ row.row }}</td><td>{{ yuhunDisplayName(row.suit) }}</td><td>{{ row.position }} 号</td><td>{{ STAT_LABELS[row.mainStat] }} {{ statValue(row.mainStat, row.mainValue) }}</td><td><div class="inventory-stat-list"><span v-for="stat in row.subStatValues" :key="stat.stat" class="inventory-stat"><small>{{ STAT_LABELS[stat.stat] }}</small><strong>{{ statValue(stat.stat, stat.value) }}</strong></span></div></td><td>{{ (row.reasonTags ?? [row.reason]).join(' / ') }}</td></tr>
      </tbody></table></div>
      <div class="pagination"><button :disabled="impactPage <= 1" @click="impactPage--">上一页</button><span>{{ impactPage }} / {{ Math.max(1, Math.ceil(impactRows.length / 20)) }}</span><button :disabled="impactPage * 20 >= impactRows.length" @click="impactPage++">下一页</button></div>
    </section>
  </div>
  </ModalTransition>
  <ModalTransition>
  <div v-if="saveOpen" class="modal-backdrop" @click.self="!saving && (saveOpen = false)" @keydown.esc="!saving && (saveOpen = false)">
    <form class="import-dialog save-plan-dialog" role="dialog" aria-modal="true" aria-labelledby="save-plan-title" @submit.prevent="savePlan">
      <header><h2 id="save-plan-title">保存方案</h2><button type="button" class="icon-button" aria-label="关闭" :disabled="saving" @click="saveOpen = false"><X :size="18" /></button></header>
      <div class="rule-form"><label class="rule-name"><span>方案名称</span><input v-model="saveName" maxlength="80" required :disabled="saving" /></label><p v-if="saveError" class="inline-warning" role="alert">{{ saveError }}</p></div>
      <footer><button type="button" :disabled="saving" @click="saveOpen = false">取消</button><button class="primary" type="submit" :disabled="saving || !saveName.trim()"><Save :size="16" />{{ saving ? '正在保存…' : '保存' }}</button></footer>
    </form>
  </div>
  </ModalTransition>
  <ModalTransition>
  <div v-if="viewedRule" class="modal-backdrop" @click.self="viewedRule = null" @keydown.esc="viewedRule = null">
    <section class="import-dialog rule-dialog" role="dialog" aria-modal="true" aria-labelledby="preview-rule-title">
      <header><div><h2 id="preview-rule-title">{{ 'code' in viewedRule ? (viewedRule.code === 'D' ? '查看弃置规则' : '查看捡回规则') : (viewedRule.pool === 'discard' ? '预设弃置规则' : '预设强化规则') }}</h2></div><button class="icon-button" title="关闭" aria-label="关闭" @click="viewedRule = null"><X :size="18" /></button></header>
      <div class="rule-form"><label class="rule-name"><span>规则名称</span><input :value="'name' in viewedRule ? viewedRule.name : viewedRule.label" readonly /></label><YuhunConditionEditor v-if="viewedRule.criteria" :model-value="viewedRule.criteria" readonly /><p v-else class="inline-warning">此方案未保存筛选条件，请重新生成双码后查看详情。</p></div>
      <footer v-if="'code' in viewedRule" class="icon-footer"><button class="icon-button" title="查看命中御魂" aria-label="查看命中御魂" @click="viewHits(viewedRule)"><Search :size="16" /></button></footer>
    </section>
  </div>
  </ModalTransition>
  <ModalTransition>
  <div v-if="hitRule" class="modal-backdrop" @click.self="closeHits" @keydown.esc="closeHits">
    <section class="import-dialog hit-dialog" role="dialog" aria-modal="true" aria-labelledby="preview-hits-title" :aria-busy="hitBusy">
      <header><div><span class="eyebrow">{{ hitRule.code }} / MATCHED YUHUN</span><h2 id="preview-hits-title">命中御魂 · {{ hitRule.name }}</h2></div><button class="icon-button" title="关闭" @click="closeHits"><X :size="18" /></button></header>
      <div class="target-entry-tabs" role="tablist" aria-label="命中御魂池"><button v-for="group in hitCounts" :key="group.pool" role="tab" :aria-selected="hitPool === group.pool" :class="{ active: hitPool === group.pool }" @click="hitPool = group.pool; loadHits()">{{ poolLabels[group.pool] }} · {{ group.expected.toLocaleString() }} 件</button></div>
      <form class="hit-search" @submit.prevent="loadHits()"><input v-model="hitSearch" aria-label="搜索命中御魂套装" placeholder="搜索御魂套装" /><button class="icon-button" type="submit" title="搜索" aria-label="搜索"><Search :size="16" /></button></form>
      <div v-if="hitBusy" class="empty-state" role="status"><LoaderCircle class="spin" :size="24" /><span>正在读取命中御魂…</span></div>
      <div v-else-if="hitError" class="inline-warning" role="alert">{{ hitError }} <button @click="loadHits()">重试</button></div>
      <template v-else-if="hitPage">
        <div class="table-wrap"><table class="inventory-table"><thead><tr><th>#</th><th>套装</th><th>位置</th><th>星级</th><th>等级</th><th>主属性 / 固有属性</th><th>副属性</th><th>原始状态</th></tr></thead><tbody>
          <tr v-for="row in hitPage.rows" :key="row.row"><td>{{ row.row }}</td><td><span class="inventory-suit"><img v-if="yuhunImage(row.suit)" :src="yuhunImage(row.suit)!" :alt="yuhunDisplayName(row.suit)" /><span>{{ yuhunDisplayName(row.suit) }}</span></span></td><td>{{ row.position }} 号</td><td>{{ row.star }}★</td><td>+{{ row.level }}</td><td><div class="inventory-stat-list"><span class="inventory-stat"><small>{{ STAT_LABELS[row.mainStat] }}</small><strong>{{ statValue(row.mainStat, row.mainValue) }}</strong></span><span v-for="stat in row.intrinsicStats" :key="stat.stat" class="inventory-stat intrinsic"><small>{{ STAT_LABELS[stat.stat] }}</small><strong>{{ statValue(stat.stat, stat.value) }}</strong></span></div></td><td><div class="inventory-stat-list"><span v-for="stat in row.subStatValues" :key="stat.stat" class="inventory-stat"><small>{{ STAT_LABELS[stat.stat] }}</small><strong>{{ statValue(stat.stat, stat.value) }}</strong></span></div></td><td>{{ row.garbage ? '历史弃置池' : '正常池' }}</td></tr>
          <tr v-if="hitPage.rows.length === 0"><td colspan="8" class="empty-cell">{{ hitSearch ? '没有符合搜索条件的命中御魂' : '此规则在当前池中没有命中御魂' }}</td></tr>
        </tbody></table></div>
        <div class="pagination"><button :disabled="hitPage.page <= 1" @click="loadHits(hitPage.page - 1)">上一页</button><span>{{ hitPage.total }} 件 · {{ hitPage.page }} / {{ Math.max(1, Math.ceil(hitPage.total / hitPage.pageSize)) }}</span><button :disabled="hitPage.page * hitPage.pageSize >= hitPage.total" @click="loadHits(hitPage.page + 1)">下一页</button></div>
      </template>

    </section>
  </div>
  </ModalTransition>

</template>

<style scoped>
.capacity-forecast { margin-bottom: 22px; }
.preset-conflicts { max-height: 240px; overflow: auto; padding-left: 20px; }
.capacity-forecast h2 { margin: 0 0 10px; }
.capacity-forecast dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr)); gap: 12px 18px; margin: 0; padding: 14px; border: 1px solid var(--line); background: var(--paper); }
.capacity-forecast dt, .capacity-forecast p, .forecast-legacy { color: var(--muted); font-size: 12px; line-height: 1.6; }
.capacity-forecast dd { margin: 4px 0 0; font-size: 18px; font-variant-numeric: tabular-nums; }
.capacity-forecast p { margin: 6px 0; }
.forecast-form { display: flex; align-items: end; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
.forecast-form label { display: grid; gap: 4px; color: var(--muted); font-size: 12px; }
.forecast-form input { width: 100%; max-width: 160px; box-sizing: border-box; padding: 8px; border: 1px solid var(--line); border-radius: 6px; }
.forecast-form select { width: 100%; max-width: 220px; }
.code-generation-actions { display: flex; align-items: center; justify-content: space-between; gap: 18px; flex-wrap: wrap; margin-bottom: 16px; }
.code-generation-buttons { display: flex; gap: 10px; margin-left: auto; flex-wrap: wrap; }
.retention-settings-dialog { width: min(460px, 100%); }
.retention-settings-dialog .rule-form > p:not(.inline-warning) { margin: 0; color: var(--muted); }
.retention-order { display: grid; gap: 1px; margin: 0; padding: 0; list-style: none; border: 1px solid var(--line); background: var(--line); }
.retention-order li { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 5px 10px; background: var(--fc-surface); }
.retention-order label, .retention-order-actions { display: flex; align-items: center; gap: 8px; }
.retention-order label { flex: 1; min-height: 34px; }
.retention-order input { accent-color: var(--green); }
.save-plan-dialog { width: min(460px, 100%); }
.capacity-target { display: grid; gap: 7px; flex: 1; min-width: 240px; }
.capacity-target label { display: flex; align-items: center; gap: 12px; font-weight: 600; }
.capacity-target input { width: 110px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 6px; }
.capacity-target > span, .capacity-target-result > span { font-size: 12px; color: var(--muted); line-height: 1.6; }
.capacity-target-result { display: grid; gap: 5px; padding: 12px 14px; margin-bottom: 16px; border: 1px solid var(--line); border-left: 3px solid var(--green); border-radius: 6px; }
.capacity-target-result.target-unmet { border-left-color: var(--fc-danger, var(--red)); }
.preset-preview-pool { min-height: 0; }
.preset-preview-pool .preset-pool-header { min-height: 56px; }
.strategy-preview { margin-bottom: 18px; }
.strategy-preview th, .strategy-preview td { white-space: nowrap; }
.strategy-preview small { color: var(--muted); }
.generated-code-pools { margin-bottom: 18px; align-items: start; }
.generated-code-value { display: grid; gap: 6px; padding: 12px 13px; border-bottom: 1px solid var(--line); }
.generated-code-value label { font-size: 10px; color: var(--muted); }
.generated-code-value textarea { width: 100%; resize: vertical; }
.generated-rule + .generated-rule { border-top: 1px solid var(--line); }
.generated-rule { padding: 12px 13px; }
.generated-rule-row { display: flex; align-items: center; gap: 9px; }
.generated-rule-name { display: grid; gap: 4px; min-width: 0; flex: 1; }
.generated-rule-name strong { font-size: 11px; overflow-wrap: anywhere; }
.generated-rule-name small { color: var(--muted); font-size: 10px; overflow-wrap: anywhere; }
.generated-rule-count { font-size: 10px; white-space: nowrap; color: var(--green); }
.discard-pool .generated-rule-count { color: var(--fc-danger, var(--red)); }
.generated-rule-actions { display: flex; flex-shrink: 0; gap: 5px; }
.icon-footer { justify-content: flex-end; }
.hit-dialog { width: min(1120px,100%); }
.hit-dialog h2 { overflow-wrap: anywhere; }
.hit-dialog .target-entry-tabs { flex-wrap: wrap; }
.hit-search { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 12px 14px; }

.hit-dialog .table-wrap { max-height: 55vh; overflow: auto; }
.hit-dialog table { min-width: 760px; }
@media (max-width: 760px) { .generated-code-pools { grid-template-columns: 1fr; } }
</style>
