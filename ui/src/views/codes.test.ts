import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";
import { defaultRetentionStrategies, type RetentionStrategySetting } from "../../../src/retention-strategies.js";
import { emptyYuhunFilter } from "../yuhun-filter.js";
import Codes from "./codes.vue";

const { mockStore } = vi.hoisted(() => ({ mockStore: { plan: null as any, analysis: null as any, snapshot: {} as object | null, gateState: {}, retentionStrategies: [] as RetentionStrategySetting[], teamCalculations: [], setRetentionStrategies: vi.fn(), retainedImpactPercent: 0, retainedImpactLimit: 0, setRetainedImpactPercent: vi.fn(), displayDecimalPlaces: 2, copyAllowed: false, busy: null as string | null, desiredFreeSlots: 500, desiredFreeSlotsMaximum: 2800, requiredReleaseForTarget: 316, setDesiredFreeSlots: vi.fn(), queryPreviewYuhun: vi.fn(), generatePlan: vi.fn(), loadPlanLibrary: vi.fn(async () => {}), savedPlans: [] as Array<{ id: string; name: string; discardCode: string | null; rescueCode: string | null }> } }));
vi.mock("../store.js", () => ({ useWorkbenchStore: () => mockStore }));
vi.mock("../manual-target-config.js", () => ({ yuhunImage: () => null, yuhunDisplayName: (name: string) => name, yuhunCategory: () => "其他" }));

describe("generated rule inspection", () => {
  it("shows censored reserve estimates and submits the chosen drop horizon", async () => {
    mockStore.analysis = {};
    mockStore.plan = { groups: [], desiredFreeSlots: 500, desiredFreeSlotsReached: true,
      capacityForecast: { sourceSampleSize: 100, status: "observation-limit", maxDrops: 1_000_000,
        samplingMethod: "chronological-block", blockSize: 100, retainedPer100Quantiles: { p10: 0, median: 1, p90: 4 }, retainedPer100: 0.1, firstFullDrops: 1800, reserveLossDrops: { p10: 900000, median: null, p90: null },
        finalFullDrops: { p10: 950000, median: null, p90: null }, runCount: 100, observedRuns: 10 } };
    const wrapper = mount(Codes);
    const forecast = wrapper.get('section[aria-labelledby="forecast-title"]');
    expect(forecast.text()).toContain('1,800 件');
    expect(forecast.text()).toContain('超过 1,000,000 件');
    expect(forecast.text()).toContain('90 / 100 次模拟');
    expect(forecast.text()).toContain("0 / 1 / 4 件");
    expect(forecast.text()).toContain("连续抽取 100 件");
    await wrapper.get('#planned-drops').setValue(2500);
    await wrapper.get('#long-term-reserve').setValue(600);
    await wrapper.get('#retained-limit').setValue(35);
    await wrapper.get('form[aria-label="长期空位目标"]').trigger('submit');
    expect(mockStore.generatePlan).toHaveBeenCalledWith(2500, 600, 35);
    wrapper.unmount();
    mockStore.analysis = null;
  });
  it("lets the user pick a code pair from the library for long-term review", async () => {
    mockStore.analysis = {};
    mockStore.plan = null;
    mockStore.savedPlans = [
      { id: "saved", name: "正在使用", discardCode: "old-d", rescueCode: "old-e" },
      { id: "empty", name: "空方案", discardCode: null, rescueCode: null }
    ];
    const wrapper = mount(Codes);
    expect(mockStore.loadPlanLibrary).toHaveBeenCalled();
    const select = wrapper.get('#long-term-review-plan');
    expect(select.findAll('option').map(option => option.text())).toEqual(["自动", "正在使用"]);
    expect((select.element as HTMLSelectElement).value).toBe("");
    await select.setValue("saved");
    const form = wrapper.get('form[aria-label="长期空位目标"]');
    expect(form.get('button[type="submit"]').text()).toBe("复核并优化长期双码");
    await form.trigger('submit');
    expect(mockStore.generatePlan).toHaveBeenLastCalledWith(500, 500, undefined, "saved");
    wrapper.unmount();
    mockStore.savedPlans = [];
    mockStore.analysis = null;
  });
  it("shows the conflicting inventory and withholds the code text as well as the copy controls", () => {
    mockStore.copyAllowed = false;
    mockStore.plan = { groups: [], discardCode: "blocked-example", protectedPresetConflictCount: 1,
      presetConflicts: [{ row: 5, position: 2, suit: "招财猫", mainStat: "speed", matchedRuleNames: ["旧预设"] }] };
    const wrapper = mount(Codes);
    expect(wrapper.get('[role="alert"]').text()).toContain("第 5 件 · 招财猫 2 号");
    expect(wrapper.get('[role="alert"]').text()).toContain("旧预设");
    expect(wrapper.find("#generated-code-D").exists()).toBe(false);
    expect(wrapper.get('button[title="复制弃置码"]').attributes("disabled")).toBeDefined();
    expect(wrapper.get('button[title="导出弃置码二维码图片"]').attributes("disabled")).toBeDefined();
    wrapper.unmount();
  });
  it("shows final free-slot controls and a shortfall independently of copy gates", async () => {
    mockStore.analysis = {};
    mockStore.plan = {
      desiredFreeSlots: 500, requiredRelease: 316, finalNewDiscardCount: 316, desiredFreeSlotsReached: false, groups: [],
      capacityProjection: { discardCount: 126, after: { totalCount: 5690, capacity: 6000 } }
    };
    mockStore.setDesiredFreeSlots.mockImplementation(value => { mockStore.desiredFreeSlots = Math.max(0, Math.min(2800, Math.round(value / 100) * 100)); });
    const wrapper = mount(Codes);
    const input = wrapper.get('#desired-free-slots');
    expect(input.attributes('max')).toBe('2800');
    expect(input.attributes('step')).toBe('100');
    expect(wrapper.text()).toContain('尚差 190 件六星御魂');
    await input.setValue('3000');
    expect(mockStore.setDesiredFreeSlots).toHaveBeenCalledWith(3000);
    expect((input.element as HTMLInputElement).value).toBe('2800');
    wrapper.unmount();
    mockStore.analysis = null;
    mockStore.desiredFreeSlots = 500;
  });
  it("shows the impact cap, affected items, strategy results and preset criteria together", async () => {
    mockStore.analysis = { impactEligibleCount: 10, strategyEligibleCount: 9 };
    mockStore.retainedImpactPercent = 20;
    mockStore.retainedImpactLimit = 2;
    mockStore.setRetainedImpactPercent.mockImplementation(value => { mockStore.retainedImpactPercent = value; });
    const criteria = { ...emptyYuhunFilter(), positions: [2], mainStats: ["speed"] };
    mockStore.plan = {
      presetRulesPreserved: true,
      discardGroupCount: 2,
      rescueGroupCount: 1,
      groups: [
        { code: "D", pool: "normal", index: 0, name: "二号防御加成", expected: 5 },
        { code: "D", pool: "normal", index: 1, name: "补充弃置", expected: 2 },
        { code: "E", pool: "combined", index: 0, name: "二号双速", expected: 4 }
      ],
      retentionImpact: {
        percent: 20, eligibleCount: 10, budget: 2, actualPercent: 20,
        affectedItems: [1, 2].map(row => ({ row, suit: "招财猫", position: 2, mainStat: "speed", mainValue: 12, reason: "补出新属性潜力" }))
      },
      presetCoverage: {
        rules: [
          { id: "preset-d", label: "二号防御加成", pool: "discard", criteria: emptyYuhunFilter(), matchedCount: 5 },
          { id: "preset-e", label: "二号双速", pool: "enhance", criteria, matchedCount: 1 }
        ],
        coveredCount: 6,
        uncoveredCount: 9,
        historicalRestoreCount: 3
      },
      strategyRetention: {
        strategies: [{ id: "new-substat", label: "补出新属性潜力", priority: 3, retainedCount: 7, releasedCount: 2 }],
        releasedCount: 2
      }
    };
    const wrapper = mount(Codes, { global: { stubs: { YuhunSuitPicker: true } } });
    const presets = wrapper.get('[aria-labelledby="preset-preview-title"]');
    expect(presets.text()).toContain("正常池未锁定御魂命中 6 件 · 历史弃置池捡回 3 件");
    expect(presets.text()).toContain("未命中预置规则的正常池未锁定六星 +0 御魂 9 件");
    expect(wrapper.get('[aria-label="弃置码"]').text()).toContain("预置 1 组 · 追加 1 组");
    expect(wrapper.get('[data-testid="preview-rule-D-0"]').text()).toContain("预置 · 全部御魂套装");
    expect(wrapper.get('[data-testid="preview-rule-D-1"]').text()).toContain("追加 · 全部御魂套装");
    expect(presets.text()).toContain("命中 5 件");
    const strategy = wrapper.get('[aria-labelledby="strategy-preview-title"]');
    expect(strategy.text()).toContain("策略让步共 2 件");
    expect(strategy.text()).toContain("补出新属性潜力");
    const cap = wrapper.get('#retained-impact-percent');
    expect(cap.attributes("min")).toBe("0");
    expect(cap.attributes("max")).toBe("100");
    expect(wrapper.text()).toContain("优先级决定让步顺序，比例限制让步总量");
    expect(wrapper.get('#retained-impact-help').text()).toContain("最多额外清理 2 件");
    expect(wrapper.get('[data-testid="retained-impact-result"]').text()).toContain("实际影响保留项 2 件 / 2 件额度 · 20.00%");
    await cap.setValue('12.5');
    expect(mockStore.setRetainedImpactPercent).toHaveBeenCalledWith(12.5);
    await wrapper.findAll('button').find(button => button.text() === '查看影响明细')!.trigger('click');
    const impactDialog = wrapper.get('[aria-labelledby="impact-title"]');
    expect(impactDialog.text()).toContain("招财猫");
    expect(impactDialog.text()).toContain("补出新属性潜力");
    await impactDialog.get('button[aria-label="关闭"]').trigger('click');
    await presets.get('button[aria-label="查看二号双速规则"]').trigger('click');
    const dialog = wrapper.get('[aria-labelledby="preview-rule-title"]');
    expect(dialog.text()).toContain("预设强化规则");
    expect(dialog.findAll('input[type="checkbox"]').some(input => (input.element as HTMLInputElement).checked)).toBe(true);
    expect(dialog.findAll('input[type="checkbox"]').every(input => input.element.matches(":disabled"))).toBe(true);
    wrapper.unmount();
    mockStore.analysis = null;
    mockStore.retainedImpactPercent = 0;
    mockStore.retainedImpactLimit = 0;
  });
  it("edits priorities in a draft modal and applies them only when saved", async () => {
    mockStore.analysis = { impactEligibleCount: 10 };
    mockStore.plan = { groups: [] };
    mockStore.retentionStrategies = defaultRetentionStrategies();
    mockStore.setRetentionStrategies.mockResolvedValueOnce(true);
    const wrapper = mount(Codes, { attachTo: document.body });
    try {
      const trigger = wrapper.get('button[aria-haspopup="dialog"]');
      expect(trigger.text()).toContain("策略设置");
    expect(wrapper.find('#retained-impact-percent').exists()).toBe(true);
      await trigger.trigger('click');
      const dialogSelector = '[aria-labelledby="retention-settings-title"]';
      let dialog = wrapper.get(dialogSelector);
      expect(document.activeElement).toBe(dialog.element);
      const order = () => dialog.findAll("[data-strategy]").map(row => row.attributes("data-strategy"));
      expect(order()).toEqual(["direct-improvement", "equivalent-suit", "new-substat"]);
      expect(dialog.get('button[aria-label="上移现有属性提升"]').attributes("disabled")).toBeDefined();
      await dialog.get('button[aria-label="上移补出新属性潜力"]').trigger('click');
      await dialog.get('[data-strategy="new-substat"] input').setValue(false);
      expect(order()).toEqual(["direct-improvement", "new-substat", "equivalent-suit"]);
      expect(mockStore.retentionStrategies).toEqual(defaultRetentionStrategies());
      await dialog.trigger('keydown', { key: "Escape" });
      expect(wrapper.find(dialogSelector).exists()).toBe(false);
      expect(mockStore.setRetentionStrategies).not.toHaveBeenCalled();

      await trigger.trigger('click');
      dialog = wrapper.get(dialogSelector);
      expect(order()).toEqual(["direct-improvement", "equivalent-suit", "new-substat"]);
      expect(dialog.get('button[aria-label="下移补出新属性潜力"]').attributes("disabled")).toBeDefined();
      await dialog.get('button[aria-label="上移补出新属性潜力"]').trigger('click');
      await dialog.get('[data-strategy="new-substat"] input').setValue(false);
      await dialog.trigger('submit');
      await flushPromises();
      expect(wrapper.find(dialogSelector).exists()).toBe(false);
      expect(mockStore.setRetentionStrategies).toHaveBeenCalledWith([
        { id: "direct-improvement", enabled: true },
        { id: "new-substat", enabled: false },
        { id: "equivalent-suit", enabled: true }
      ]);
    } finally {
      wrapper.unmount();
      mockStore.analysis = null;
    }
  });
  it("opens the shared editor read-only and shows queried hit inventory", async () => {
    const criteria = { ...emptyYuhunFilter(), positions: [2], mainStats: ["speed"], subStats: [{ stat: "crit", requirement: "include" }] };
    mockStore.plan = { discardGroupCount: 1, rescueGroupCount: 0, discardCode: "example", rescueCode: null, groups: [{ code: "D", index: 0, name: "测试规则", pool: "normal", expected: 1, criteria }] };
    mockStore.queryPreviewYuhun.mockResolvedValue({ page: 1, pageSize: 25, total: 1, rows: [{ row: 1, suit: "招财猫", position: 2, star: 6, level: 0, mainStat: "speed", mainValue: 12, subStatValues: [{ stat: "crit", value: .03 }], intrinsicStats: [], garbage: false }] });
    const wrapper = mount(Codes, { global: { stubs: { YuhunSuitPicker: true } } });
    const ruleButtons = wrapper.findAll('[data-testid="preview-rule-D-0"] .icon-button');
    expect(ruleButtons).toHaveLength(2);
    expect(ruleButtons.every(button => button.text() === "" && button.attributes("aria-label"))).toBe(true);
    await ruleButtons[0]!.trigger("click");
    const dialog = wrapper.find('[aria-labelledby="preview-rule-title"]');
    expect(dialog.exists()).toBe(true);
    expect(dialog.find('[data-testid="open-rule-yuhun-picker"]').exists()).toBe(false);
    expect(dialog.findAll('input[type="checkbox"]').every(input => input.element.matches(":disabled"))).toBe(true);
    expect(dialog.findAll('.rule-sub-stat-option button').every(button => (button.element as HTMLButtonElement).disabled)).toBe(true);
    expect(dialog.findAll('input[type="checkbox"]').some(input => (input.element as HTMLInputElement).checked)).toBe(true);
    await dialog.find('footer button').trigger("click");
    await nextTick();
    expect(mockStore.queryPreviewYuhun).toHaveBeenCalledWith("D", 0, "normal", 1, "");
    expect(wrapper.find('[aria-labelledby="preview-rule-title"]').exists()).toBe(false);
    const hits = wrapper.find('[aria-labelledby="preview-hits-title"]');
    expect(hits.text()).toContain("招财猫");
    expect(hits.text()).toContain("+3.00%");
    expect(wrapper.find('button[title="复制弃置码"]').attributes('disabled')).toBeDefined();
    wrapper.unmount();
  });
});
