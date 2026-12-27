import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  groupUnifiedActions,
  normalizeConstraintsPatch,
  sortActionsByExecutionOrder,
  validateConstraintsPatch,
  validatePeriodTable,
  validateTermStartDate,
} from '../src/core/ai/compoundValidator';
import {
  COPILOT_STARTER_CAPSULES,
  matchReplayResponse,
} from '../src/core/demo/replayLibrary';
import {
  DEFAULT_CONSTRAINTS,
  DEFAULT_LLM_CONFIG,
  DEFAULT_PERIODS,
  DEFAULT_SETTINGS,
  type AdjustmentPlan,
  type AiConversationTurn,
  type UnifiedAiAction,
} from '../src/core/types';
import {
  buildLlmRequestPayload,
  callLlm,
  getOutboundFieldsPreview,
  type LlmMessageContentPart,
} from '../src/services/llm';
import { useAppStore } from '../src/store/useAppStore';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

const FIXED_NOW = new Date(2026, 9, 5, 8, 0, 0); // 2026-10-05 (Monday)

describe('compoundValidator (src/core/ai/compoundValidator.ts)', () => {
  it('validates termStartDate, detects non-Monday dates, and computes aligned Monday', () => {
    const mon = validateTermStartDate('2026-09-07');
    expect(mon.valid).toBe(true);
    expect(mon.isMonday).toBe(true);
    expect(mon.normalizedDate).toBe('2026-09-07');
    expect(mon.alignedMonday).toBe('2026-09-07');
    expect(mon.warning).toBeUndefined();

    // 2026-09-09 is Wednesday -> aligns back to Monday 2026-09-07
    const wed = validateTermStartDate('2026-9-9');
    expect(wed.valid).toBe(true);
    expect(wed.isMonday).toBe(false);
    expect(wed.normalizedDate).toBe('2026-09-09');
    expect(wed.alignedMonday).toBe('2026-09-07');
    expect(wed.warning).toContain('2026-09-07');

    // Invalid calendar dates
    expect(validateTermStartDate('2026-02-30').valid).toBe(false);
    expect(validateTermStartDate('not-a-date').valid).toBe(false);
    expect(validateTermStartDate('').valid).toBe(false);
  });

  it('validates period tables and rejects overlaps, inversions, duplicates, and invalid times', () => {
    const validRes = validatePeriodTable(DEFAULT_PERIODS);
    expect(validRes.valid).toBe(true);
    expect(validRes.normalizedPeriods).toHaveLength(12);

    // Empty array
    expect(validatePeriodTable([]).valid).toBe(false);

    // endTime <= startTime
    const inverted = validatePeriodTable([
      { period: 1, startTime: '09:00', endTime: '08:45' },
    ]);
    expect(inverted.valid).toBe(false);
    expect(inverted.errors[0]).toContain('晚于');

    // Adjacent overlap
    const overlap = validatePeriodTable([
      { period: 1, startTime: '08:00', endTime: '08:50' },
      { period: 2, startTime: '08:45', endTime: '09:30' },
    ]);
    expect(overlap.valid).toBe(false);
    expect(overlap.errors.some((e) => e.includes('重叠'))).toBe(true);

    // Duplicate period number
    const dup = validatePeriodTable([
      { period: 1, startTime: '08:00', endTime: '08:45' },
      { period: 1, startTime: '08:55', endTime: '09:40' },
    ]);
    expect(dup.valid).toBe(false);
    expect(dup.errors.some((e) => e.includes('重复'))).toBe(true);

    // Non-increasing period order
    const outOfOrder = validatePeriodTable([
      { period: 2, startTime: '08:00', endTime: '08:45' },
      { period: 1, startTime: '08:55', endTime: '09:40' },
    ]);
    expect(outOfOrder.valid).toBe(false);
    expect(outOfOrder.errors.some((e) => e.includes('递增'))).toBe(true);
  });

  it('validates and normalizes constraints patches including alias keys and hard boundaries', () => {
    const aliased = normalizeConstraintsPatch({
      availableStart: '07:30',
      availableEnd: '23:00',
      dailyMaxMinutes: 300,
      minBlockMinutes: 30,
      maxBlockMinutes: 90,
      restBetweenBlocksMinutes: 20,
      bufferRatio: 0.15,
      examWeightingEnabled: true,
    });
    const okRes = validateConstraintsPatch(aliased, DEFAULT_CONSTRAINTS);
    expect(okRes.valid).toBe(true);
    expect(okRes.normalizedPatch).toEqual({
      dailyStartTime: '07:30',
      dailyEndTime: '23:00',
      maxDailyMinutes: 300,
      minBlockMinutes: 30,
      maxBlockMinutes: 90,
      breakMinutes: 20,
      bufferRatio: 0.15,
      enableExamBoost: true,
    });

    // Boundary rejections
    expect(validateConstraintsPatch({ maxDailyMinutes: 30 }).valid).toBe(false);
    expect(validateConstraintsPatch({ maxDailyMinutes: 1000 }).valid).toBe(false);
    expect(validateConstraintsPatch({ minBlockMinutes: 10 }).valid).toBe(false);
    expect(validateConstraintsPatch({ maxBlockMinutes: 400 }).valid).toBe(false);
    expect(
      validateConstraintsPatch({ minBlockMinutes: 120, maxBlockMinutes: 60 })
        .valid
    ).toBe(false);
    expect(
      validateConstraintsPatch(
        { minBlockMinutes: 180 },
        { ...DEFAULT_CONSTRAINTS, maxBlockMinutes: 120 }
      ).valid
    ).toBe(false);
    expect(validateConstraintsPatch({ breakMinutes: 150 }).valid).toBe(false);
    expect(validateConstraintsPatch({ bufferRatio: 0.6 }).valid).toBe(false);
    expect(
      validateConstraintsPatch({
        dailyStartTime: '22:00',
        dailyEndTime: '08:00',
      }).valid
    ).toBe(false);
    expect(validateConstraintsPatch({}).valid).toBe(false);
  });

  it('groups all 11 action types into 5 canonical groups and sorts in strict dependency order', () => {
    const mixed: UnifiedAiAction[] = [
      {
        type: 'annotate_study_notes',
        courseId: 'course-ds',
        items: [{ blockIndex: 1, notes: '图论专题' }],
        summary: '细化备注',
      },
      {
        type: 'create_task',
        title: '实验报告',
        estimatedMinutes: 120,
        summary: '建任务',
      },
      {
        type: 'add_fixed_event',
        title: '期中考试',
        eventType: 'exam',
        startTime: '2026-10-09T14:00:00',
        endTime: '2026-10-09T16:00:00',
        summary: '加考试',
      },
      {
        type: 'update_constraints',
        patch: { maxDailyMinutes: 300 },
        summary: '改上限',
      },
      {
        type: 'update_periods',
        periods: DEFAULT_PERIODS,
        summary: '改节次',
      },
      {
        type: 'update_term_start',
        termStartDate: '2026-09-07',
        summary: '改开学',
      },
    ];

    const groups = groupUnifiedActions(mixed);
    expect(groups.map((g) => g.key)).toEqual([
      'semester',
      'constraints',
      'schedule',
      'tasks',
      'study',
    ]);
    expect(groups[0].items.map((it) => it.index)).toEqual([4, 5]);
    expect(groups[4].items.map((it) => it.index)).toEqual([0]);

    const sorted = sortActionsByExecutionOrder(mixed);
    expect(sorted.map((a) => a.type)).toEqual([
      'update_term_start',
      'update_periods',
      'update_constraints',
      'add_fixed_event',
      'create_task',
      'annotate_study_notes',
    ]);
  });
});

describe('LLM Service unified schema, multimodal payload & privacy (src/services/llm.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('builds multimodal payload with periods, constraints, history, and strict privacy allowlist', () => {
    const fakeImg = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
    const history: AiConversationTurn[] = [
      { role: 'user', text: '帮我调作息' },
      { role: 'assistant', text: '请问每节课多少分钟？' },
    ];
    const config = {
      ...DEFAULT_LLM_CONFIG,
      apiKey: 'sk-super-secret-do-not-leak',
      sendTeacherName: false,
    };

    const payload = buildLlmRequestPayload(
      'parse_adjustment',
      '每节45分钟，9月7日开学',
      {
        settings: DEFAULT_SETTINGS,
        constraints: DEFAULT_CONSTRAINTS,
        conversationHistory: history,
        imageDataUrl: fakeImg,
        courseSlots: [
          {
            id: 'slot-1',
            courseId: 'c-1',
            dayOfWeek: 1,
            startPeriod: 1,
            endPeriod: 2,
            weeks: [1, 2],
            teacher: '机密教师姓名',
            location: '教三',
          },
        ],
        now: FIXED_NOW,
      },
      config
    );

    const userMsg = payload.messages[1];
    expect(Array.isArray(userMsg.content)).toBe(true);
    const parts = userMsg.content as LlmMessageContentPart[];
    expect(parts).toHaveLength(2);
    expect(parts[0].type).toBe('text');
    expect(parts[1]).toEqual({
      type: 'image_url',
      image_url: { url: fakeImg },
    });

    const textBody = parts[0].type === 'text' ? parts[0].text : '';
    expect(textBody).toContain('periods');
    expect(textBody).toContain('maxDailyMinutes');
    expect(textBody).toContain('conversationHistory');
    // Privacy allowlist assertions
    expect(textBody).not.toContain('sk-super-secret-do-not-leak');
    expect(textBody).not.toContain('机密教师姓名');
    expect(textBody).not.toContain('studentId');
    expect(textBody).not.toContain('studentName');

    const preview = getOutboundFieldsPreview(config);
    expect(preview.some((f) => f.field === 'periods' && f.included)).toBe(true);
    expect(preview.some((f) => f.field === 'constraints' && f.included)).toBe(
      true
    );
    expect(preview.some((f) => f.field === 'studentId' && !f.included)).toBe(
      true
    );
  });

  it('validates compound multi-action plans and need_clarification plans from live responses', async () => {
    vi.stubGlobal('window', {});
    const liveConfig = {
      ...DEFAULT_LLM_CONFIG,
      replayMode: false,
      apiKey: 'sk-test-key',
    };

    // 1. need_clarification response with empty actions + 2 questions
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    status: 'need_clarification',
                    understood: true,
                    rawInput: '第一节8:20，第一周9月初',
                    explanation: '需要补充具体开学日期与每节课时长',
                    actions: [],
                    questions: [
                      '第一周周一是 2026-09-07 吗？',
                      '每节课是 45 分钟还是 50 分钟？',
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        )
      )
    );

    const clarRes = await callLlm<AdjustmentPlan>({
      feature: 'parse_adjustment',
      userInput: '第一节8:20，第一周9月初',
      config: liveConfig,
      context: { now: FIXED_NOW },
    });
    expect(clarRes.ok).toBe(true);
    if (clarRes.ok) {
      expect(clarRes.data.status).toBe('need_clarification');
      expect(clarRes.data.questions).toHaveLength(2);
      expect(clarRes.data.actions).toHaveLength(0);
    }

    // 2. Compound ready response combining new action types
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    status: 'ready',
                    understood: true,
                    rawInput: '复合变更测试',
                    explanation: '已解析复合变更',
                    actions: [
                      {
                        type: 'update_term_start',
                        termStartDate: '2026-09-07',
                        alignToMonday: true,
                        summary: '设置开学日期为 2026-09-07',
                      },
                      {
                        type: 'update_constraints',
                        patch: { dailyMaxMinutes: 300, breakMinutes: 20 },
                        summary: '每日上限调至 300 分钟',
                      },
                      {
                        type: 'create_task',
                        title: '软件工程需求文档',
                        estimatedMinutes: 120,
                        subtasks: [
                          { title: '用例建模', estimatedMinutes: 60 },
                          { title: '规格撰稿', estimatedMinutes: 60 },
                        ],
                        summary: '新建任务并拆为 2 块',
                      },
                      {
                        type: 'annotate_study_notes',
                        courseId: 'course-ds',
                        items: [{ blockIndex: 1, notes: '复习线性表与栈队列' }],
                        summary: '细化数据结构复习备注',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        )
      )
    );

    const readyRes = await callLlm<AdjustmentPlan>({
      feature: 'parse_adjustment',
      userInput: '复合变更测试',
      config: liveConfig,
      context: { now: FIXED_NOW },
    });
    expect(readyRes.ok).toBe(true);
    if (readyRes.ok) {
      expect(readyRes.data.status).toBe('ready');
      expect(readyRes.data.actions).toHaveLength(4);
      const constraintAct = readyRes.data.actions[1];
      if (constraintAct.type === 'update_constraints') {
        expect(constraintAct.patch.maxDailyMinutes).toBe(300);
        expect(constraintAct.patch.breakMinutes).toBe(20);
      }
    }
  });

  it('returns friendly Chinese guidance when a non-vision model rejects image_url with HTTP 400', async () => {
    vi.stubGlobal('window', {});
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              message: 'Invalid content: model deepseek-chat does not support image_url / vision input',
            },
          }),
          { status: 400, statusText: 'Bad Request' }
        )
      )
    );

    const res = await callLlm<AdjustmentPlan>({
      feature: 'parse_adjustment',
      userInput: '请识别通知截图',
      config: {
        ...DEFAULT_LLM_CONFIG,
        replayMode: false,
        apiKey: 'sk-test-key',
      },
      context: {
        imageDataUrl: 'data:image/jpeg;base64,/9j/4AAQ==',
        now: FIXED_NOW,
      },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('http_error');
      expect(res.message).toContain('不支持图片/视觉识别');
      expect(res.message).toContain('粘贴通知文字');
    }
  });
});

describe('Offline Replay Library unified scenarios (src/core/demo/replayLibrary.ts)', () => {
  it('supports Scenario 1 (compound group notice + task + constraints), Scenario 2 (multi-turn clarification), and Scenario 3 (study notes)', () => {
    // Scenario 1: Compound group notice
    const s1 = matchReplayResponse(
      'parse_adjustment',
      COPILOT_STARTER_CAPSULES[1].prompt,
      { settings: { ...DEFAULT_SETTINGS, currentWeek: 10 }, now: FIXED_NOW }
    );
    expect(s1.ok).toBe(true);
    if (s1.ok) {
      const plan = s1.data as AdjustmentPlan;
      expect(plan.status).toBe('ready');
      const types = plan.actions.map((a) => a.type);
      expect(types).toContain('cancel_course_slot');
      expect(types).toContain('add_fixed_event');
      expect(types).toContain('create_task');
      expect(types).toContain('update_constraints');
    }

    // Scenario 2: Multi-turn clarification for semester start + periods
    const turn1 = matchReplayResponse(
      'parse_adjustment',
      COPILOT_STARTER_CAPSULES[0].prompt,
      { now: FIXED_NOW }
    );
    expect(turn1.ok).toBe(true);
    if (!turn1.ok) return;
    const plan1 = turn1.data as AdjustmentPlan;
    expect(plan1.status).toBe('need_clarification');
    expect(plan1.questions && plan1.questions.length).toBeGreaterThanOrEqual(2);

    const history: AiConversationTurn[] = [
      { role: 'user', text: COPILOT_STARTER_CAPSULES[0].prompt },
      {
        role: 'assistant',
        text: [plan1.explanation, ...(plan1.questions ?? [])].join('\n'),
      },
    ];
    const turn2 = matchReplayResponse(
      'parse_adjustment',
      '2026-09-07 开学，每节课 45 分钟，小课间 10 分钟，大课间 20 分钟，下午 14:00、晚上 19:00 开始',
      { conversationHistory: history, now: FIXED_NOW }
    );
    expect(turn2.ok).toBe(true);
    if (!turn2.ok) return;
    const plan2 = turn2.data as AdjustmentPlan;
    expect(plan2.status).toBe('ready');
    expect(plan2.actions.map((a) => a.type)).toEqual([
      'update_term_start',
      'update_periods',
    ]);
    const periodAction = plan2.actions[1];
    if (periodAction.type === 'update_periods') {
      expect(validatePeriodTable(periodAction.periods).valid).toBe(true);
      expect(periodAction.periods[0].startTime).toBe('08:20');
    }

    // Scenario 3: Study notes refinement
    const s3 = matchReplayResponse(
      'parse_adjustment',
      COPILOT_STARTER_CAPSULES[2].prompt,
      { now: FIXED_NOW }
    );
    expect(s3.ok).toBe(true);
    if (s3.ok) {
      const plan3 = s3.data as AdjustmentPlan;
      expect(plan3.status).toBe('ready');
      expect(plan3.actions[0].type).toBe('annotate_study_notes');
      if (plan3.actions[0].type === 'annotate_study_notes') {
        expect(plan3.actions[0].items.length).toBe(3);
      }
    }
  });
});

describe('Store atomic compound execution & one-step undo rollback (src/store/useAppStore.ts)', () => {
  let memoryStorage: Storage;

  beforeEach(async () => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', memoryStorage);
    await useAppStore.getState().resetAllData();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('atomically applies all 5 action groups in dependency order with 1 snapshot and rolls back everything in 1 undo()', async () => {
    const store = useAppStore.getState();
    store.loadDemoData(FIXED_NOW);
    await store.updateLlmConfig({ ...DEFAULT_LLM_CONFIG, replayMode: true });

    // Generate study tasks for 数据结构 so annotate_study_notes updates existing study blocks in-place
    const studyPreview = useAppStore
      .getState()
      .previewStudyTasks('course-ds', FIXED_NOW);
    useAppStore
      .getState()
      .confirmStudyTasks(
        'course-ds',
        studyPreview.tasksToCreate,
        studyPreview.taskIdsToReplace
      );

    // Capture exact pre-batch state
    const before = useAppStore.getState();
    const snapCountBefore = before.snapshots.length;
    const origTermStart = before.settings.termStartDate;
    const origPeriod1Start = before.settings.periods[0].startTime;
    const origMaxDaily = before.constraints.maxDailyMinutes;
    const origUnavailCount = before.constraints.unavailableSlots.length;
    const origFixedCount = before.fixedEvents.length;
    const origTaskCount = before.tasks.length;
    const origStudyNote0 = before.tasks.find(
      (t) => t.id === studyPreview.tasksToCreate[0].id
    )?.notes;

    const customPeriods = [
      { period: 1, startTime: '08:20', endTime: '09:05' },
      { period: 2, startTime: '09:15', endTime: '10:00' },
      { period: 3, startTime: '10:20', endTime: '11:05' },
      { period: 4, startTime: '11:15', endTime: '12:00' },
      { period: 5, startTime: '14:00', endTime: '14:45' },
      { period: 6, startTime: '14:55', endTime: '15:40' },
    ];

    // Intentionally supply actions out of order to verify strict dependency sorting
    const compoundBatch: UnifiedAiAction[] = [
      {
        type: 'annotate_study_notes',
        courseId: 'course-ds',
        courseName: '数据结构',
        items: [{ blockIndex: 1, notes: '重点突破 Dijkstra 与拓扑排序' }],
        summary: '细化数据结构第 1 个复习块备注',
      },
      {
        type: 'create_task',
        title: '软工期中架构文档',
        courseNameHint: '软件工程',
        deadline: '2026-10-12T23:59:00',
        estimatedMinutes: 120,
        priority: 'high',
        subtasks: [
          { title: '架构图绘制', estimatedMinutes: 60 },
          { title: '接口文档整理', estimatedMinutes: 60 },
        ],
        summary: '新建软工架构文档并拆为 2 块',
      },
      {
        type: 'add_fixed_event',
        title: '软件工程期中测验',
        eventType: 'exam',
        startTime: '2026-10-09T14:00:00',
        endTime: '2026-10-09T16:00:00',
        courseId: 'course-se',
        summary: '新增软工期中测验',
      },
      {
        type: 'add_unavailable',
        label: '周三晚不可用',
        dayOfWeek: 3,
        date: null,
        startTime: '18:00',
        endTime: '22:00',
        summary: '周三晚不可用',
      },
      {
        type: 'update_constraints',
        patch: { maxDailyMinutes: 300, breakMinutes: 20 },
        summary: '每日上限调至 300 分钟，休息 20 分钟',
      },
      {
        type: 'update_periods',
        periods: customPeriods,
        summary: '重算节次表（第一节 08:20 开始）',
      },
      {
        type: 'update_term_start',
        termStartDate: '2026-09-09', // Wednesday -> aligns to Monday 2026-09-07
        alignToMonday: true,
        summary: '更新开学日期并对齐周一',
      },
    ];

    const res = useAppStore
      .getState()
      .applyAdjustmentActions(compoundBatch, '一键复合测试', {
        now: FIXED_NOW,
      });

    expect(res.ok).toBe(true);
    expect(res.appliedCount).toBe(compoundBatch.length);
    expect(res.summaries).toHaveLength(compoundBatch.length);
    expect(res.rescheduleOutput).toBeDefined();

    const after = useAppStore.getState();
    // Strictly ONE snapshot pushed for the entire batch!
    expect(after.snapshots.length).toBe(snapCountBefore + 1);
    // Stage 1 applied
    expect(after.settings.termStartDate).toBe('2026-09-07');
    expect(after.settings.periods[0].startTime).toBe('08:20');
    // Stage 2 applied
    expect(after.constraints.maxDailyMinutes).toBe(300);
    expect(after.constraints.breakMinutes).toBe(20);
    expect(after.constraints.unavailableSlots.length).toBe(
      origUnavailCount + 1
    );
    // Stage 3 applied
    expect(after.fixedEvents.length).toBe(origFixedCount + 1);
    // Stage 4 applied (1 container parent + 2 child subtasks = +3 tasks)
    expect(after.tasks.length).toBe(origTaskCount + 3);
    const parent = after.tasks.find((t) => t.title === '软工期中架构文档');
    expect(parent?.isContainer).toBe(true);
    expect(parent?.courseId).toBe('course-se');
    expect(
      after.tasks.filter((t) => t.parentTaskId === parent?.id)
    ).toHaveLength(2);
    // Stage 5 applied
    const updatedStudyTask = after.tasks.find(
      (t) => t.id === studyPreview.tasksToCreate[0].id
    );
    expect(updatedStudyTask?.notes).toContain('重点突破 Dijkstra 与拓扑排序');

    // ONE undo() rolls back the ENTIRE compound batch cleanly!
    const undoRes = useAppStore.getState().undoLastSnapshot();
    expect(undoRes.ok).toBe(true);

    const rolledBack = useAppStore.getState();
    expect(rolledBack.snapshots.length).toBe(snapCountBefore);
    expect(rolledBack.settings.termStartDate).toBe(origTermStart);
    expect(rolledBack.settings.periods[0].startTime).toBe(origPeriod1Start);
    expect(rolledBack.constraints.maxDailyMinutes).toBe(origMaxDaily);
    expect(rolledBack.constraints.unavailableSlots.length).toBe(
      origUnavailCount
    );
    expect(rolledBack.fixedEvents.length).toBe(origFixedCount);
    expect(rolledBack.tasks.length).toBe(origTaskCount);
    expect(
      rolledBack.tasks.find((t) => t.id === studyPreview.tasksToCreate[0].id)
        ?.notes
    ).toBe(origStudyNote0);
    expect(rolledBack.pendingPlan).toBeNull();
  });

  it('aborts with ZERO state mutation and ZERO snapshot when any action in a batch fails validation', () => {
    const store = useAppStore.getState();
    store.loadDemoData(FIXED_NOW);

    const snapBefore = useAppStore.getState().snapshots.length;
    const termBefore = useAppStore.getState().settings.termStartDate;
    const capBefore = useAppStore.getState().constraints.maxDailyMinutes;

    const badBatch: UnifiedAiAction[] = [
      {
        type: 'update_term_start',
        termStartDate: '2026-09-07',
        summary: '合法开学日期',
      },
      {
        type: 'update_constraints',
        patch: { maxDailyMinutes: 2000 }, // Invalid: > 960
        summary: '非法超限',
      },
    ];

    const res = useAppStore
      .getState()
      .applyAdjustmentActions(badBatch, '含非法项批次', { now: FIXED_NOW });
    expect(res.ok).toBe(false);
    expect(res.error).toContain('60~960');

    const after = useAppStore.getState();
    expect(after.snapshots.length).toBe(snapBefore);
    expect(after.settings.termStartDate).toBe(termBefore);
    expect(after.constraints.maxDailyMinutes).toBe(capBefore);
  });

  it('supports multi-turn requestAiAdjustment via replay mode with zero network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const store = useAppStore.getState();
    store.loadDemoData(FIXED_NOW);
    await store.updateLlmConfig({ ...DEFAULT_LLM_CONFIG, replayMode: true });

    const r1 = await useAppStore
      .getState()
      .requestAiAdjustment(COPILOT_STARTER_CAPSULES[0].prompt, {
        now: FIXED_NOW,
      });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.data.status).toBe('need_clarification');

    const r2 = await useAppStore.getState().requestAiAdjustment(
      '2026-09-07开学，每节45分钟，下午14:00晚上19:00',
      {
        history: [
          { role: 'user', text: COPILOT_STARTER_CAPSULES[0].prompt },
          { role: 'assistant', text: r1.data.explanation },
        ],
        now: FIXED_NOW,
      }
    );
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.data.status).toBe('ready');
    expect(r2.data.actions).toHaveLength(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
