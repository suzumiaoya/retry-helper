import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LLM_CONFIG,
  STORAGE_KEYS,
  type Task,
} from '../src/core/types';
import {
  addDays,
  combineDateAndTime,
  formatLocalDate,
  formatLocalDateTime,
  getWeekMonday,
  parseLocalDateTime,
} from '../src/core/dateUtils';
import { parseWakeUpCsv, SAMPLE_WAKEUP_CSV } from '../src/core/parsers/wakeupCsv';
import { validateSchedule } from '../src/core/scheduler/validator';
import {
  getCourseWorkloadSummary,
  useAppStore,
} from '../src/store/useAppStore';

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

// Fixed deterministic Monday 08:00 local time so demo data has predictable Wed evening & Thu afternoon slots
const FIXED_NOW = new Date(2026, 9, 5, 8, 0, 0); // 2026-10-05 is a Monday

describe('Central Zustand Store (src/store/useAppStore.ts)', () => {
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

  it('loads demo data, generates a draft plan, confirms with zero hard-constraint violations, and computes workload summary', () => {
    const store = useAppStore.getState();
    store.loadDemoData(FIXED_NOW);

    const afterDemo = useAppStore.getState();
    expect(afterDemo.courses.length).toBeGreaterThanOrEqual(6);
    expect(afterDemo.studyProfiles['course-ds']).toBeDefined();
    expect(afterDemo.blocks.length).toBeGreaterThan(0);

    // Workload summary for 数据结构 (FR-206)
    const summary = getCourseWorkloadSummary(
      'course-ds',
      afterDemo.tasks,
      afterDemo.blocks
    );
    expect(summary.completedMinutes).toBe(240); // 4h completed in demo data

    // Add a new task and generate plan (draft preview, Rule #3)
    const newTask = store.addTask({
      title: '计组实验二报告',
      courseId: 'course-co',
      deadline: formatLocalDateTime(combineDateAndTime(addDays(FIXED_NOW, 11), '23:59')),
      estimatedMinutes: 120,
      splittable: true,
      priority: 'high',
      timePreference: 'any',
    });

    const prevBlockCount = useAppStore.getState().blocks.length;
    const planResult = useAppStore.getState().generatePlan(FIXED_NOW);
    expect(planResult.validation.valid).toBe(true);

    // Live blocks unchanged until user confirms pendingPlan
    expect(useAppStore.getState().blocks.length).toBe(prevBlockCount);
    expect(useAppStore.getState().pendingPlan).not.toBeNull();
    expect(
      useAppStore
        .getState()
        .pendingPlan!.blocks.some((b) => b.taskId === newTask.id && b.status === 'draft')
    ).toBe(true);

    // Confirm pending plan -> promotes drafts to confirmed, pushes snapshot, syncs task status
    const confirmRes = useAppStore.getState().confirmPendingPlan(FIXED_NOW);
    expect(confirmRes.ok).toBe(true);
    expect(useAppStore.getState().pendingPlan).toBeNull();
    expect(useAppStore.getState().snapshots.length).toBe(1);

    const committed = useAppStore.getState();
    const committedNewBlocks = committed.blocks.filter(
      (b) => b.taskId === newTask.id
    );
    expect(committedNewBlocks.length).toBeGreaterThan(0);
    expect(committedNewBlocks.every((b) => b.status === 'confirmed')).toBe(true);
    expect(
      committed.tasks.find((t) => t.id === newTask.id)?.status
    ).toBe('scheduled');
  });

  it('runs AI replay task parse + split (Q9 container sync) and AI adjustments ("周三晚上不行", "周四下午没课了", "把报告提前两天", gibberish rejection)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const store = useAppStore.getState();
    store.loadDemoData(FIXED_NOW);
    await store.updateLlmConfig({ ...DEFAULT_LLM_CONFIG, replayMode: true });

    // 1. AI Parse Task + AI Split Task (Q9 container + children)
    const parsedTaskRes = await useAppStore
      .getState()
      .aiParseTask('计组实验二报告，下周五 23:59 前写完，预计 4 小时', FIXED_NOW);
    expect(parsedTaskRes.ok).toBe(true);
    if (!parsedTaskRes.ok) return;

    const parentTask = useAppStore.getState().addTask({
      title: parsedTaskRes.data.title,
      courseId: parsedTaskRes.data.courseId ?? 'course-co',
      deadline: parsedTaskRes.data.deadline ?? null,
      estimatedMinutes: parsedTaskRes.data.estimatedMinutes,
      splittable: parsedTaskRes.data.splittable,
      priority: parsedTaskRes.data.priority,
      timePreference: parsedTaskRes.data.timePreference,
      notes: parsedTaskRes.data.notes,
    });

    const splitRes = await useAppStore.getState().aiSplitTask(parentTask, FIXED_NOW);
    expect(splitRes.ok).toBe(true);
    if (!splitRes.ok) return;

    const applySplit = useAppStore
      .getState()
      .applyAiSplit(parentTask.id, splitRes.data.subtasks);
    expect(applySplit.ok).toBe(true);
    expect(applySplit.childTasks?.length).toBeGreaterThanOrEqual(2);
    expect(
      useAppStore.getState().tasks.find((t) => t.id === parentTask.id)?.isContainer
    ).toBe(true);

    // 2. AI Adjustment: "周三晚上不行" -> local reschedule moves Wed evening blocks
    const wedPlanRes = await useAppStore
      .getState()
      .aiParseAdjustment('周三晚上不行', FIXED_NOW);
    expect(wedPlanRes.ok).toBe(true);
    if (!wedPlanRes.ok) return;

    const wedApply = useAppStore
      .getState()
      .applyAdjustmentPlan(wedPlanRes.data, { now: FIXED_NOW });
    expect(wedApply.ok).toBe(true);
    expect(wedApply.rescheduleOutput).toBeDefined();
    expect(wedApply.rescheduleOutput!.diff.moved.length).toBeGreaterThan(0);

    const confirmWed = useAppStore.getState().confirmPendingPlan(FIXED_NOW);
    expect(confirmWed.ok).toBe(true);
    expect(
      useAppStore
        .getState()
        .constraints.unavailableSlots.some(
          (u) => u.dayOfWeek === 3 && u.startTime === '18:00'
        )
    ).toBe(true);

    // 3. AI Adjustment: "周四下午没课了" -> removes currentWeek (10) from Thu afternoon CourseSlot.weeks (Q1)
    const thuSlotBefore = useAppStore
      .getState()
      .courseSlots.find(
        (s) => s.dayOfWeek === 4 && s.startPeriod >= 5 && s.weeks.includes(10)
      );
    expect(thuSlotBefore).toBeDefined();

    const thuPlanRes = await useAppStore
      .getState()
      .aiParseAdjustment('周四下午没课了', FIXED_NOW);
    expect(thuPlanRes.ok).toBe(true);
    if (!thuPlanRes.ok) return;

    const fixedEventsCountBefore = useAppStore.getState().fixedEvents.length;
    const thuApply = useAppStore
      .getState()
      .applyAdjustmentPlan(thuPlanRes.data, { now: FIXED_NOW });
    expect(thuApply.ok).toBe(true);

    const confirmThu = useAppStore.getState().confirmPendingPlan(FIXED_NOW);
    expect(confirmThu.ok).toBe(true);

    const thuSlotAfter = useAppStore
      .getState()
      .courseSlots.find((s) => s.id === thuSlotBefore!.id);
    expect(thuSlotAfter?.weeks.includes(10)).toBe(false);
    // Q1: Canceling a class does NOT add a blocking FixedEvent
    expect(useAppStore.getState().fixedEvents.length).toBe(fixedEventsCountBefore);

    // 4. AI Adjustment: "把报告提前两天" -> moves matching report task deadline 2 days earlier
    const targetBefore = useAppStore
      .getState()
      .tasks.find(
        (t) =>
          !t.isContainer &&
          t.title.includes('报告') &&
          t.status !== 'completed' &&
          Boolean(t.deadline)
      );
    expect(targetBefore).toBeDefined();
    const oldDeadlineMs = parseLocalDateTime(targetBefore!.deadline!).getTime();

    const shiftPlanRes = await useAppStore
      .getState()
      .aiParseAdjustment('把报告提前两天', FIXED_NOW);
    expect(shiftPlanRes.ok).toBe(true);
    if (!shiftPlanRes.ok) return;

    const shiftApply = useAppStore
      .getState()
      .applyAdjustmentPlan(shiftPlanRes.data, { now: FIXED_NOW });
    expect(shiftApply.ok).toBe(true);
    expect(useAppStore.getState().confirmPendingPlan(FIXED_NOW).ok).toBe(true);

    const targetAfter = useAppStore
      .getState()
      .tasks.find((t) => t.id === targetBefore!.id);
    expect(targetAfter?.deadline).toBeTruthy();
    const newDeadlineMs = parseLocalDateTime(targetAfter!.deadline!).getTime();
    expect(oldDeadlineMs - newDeadlineMs).toBe(2 * 86_400_000);

    // 5. AC-06: Gibberish adjustment is rejected with ZERO data mutation
    const stateSnapshotBeforeGibberish = JSON.stringify({
      constraints: useAppStore.getState().constraints,
      tasks: useAppStore.getState().tasks,
      blocks: useAppStore.getState().blocks,
      courseSlots: useAppStore.getState().courseSlots,
    });
    const gibberishRes = await useAppStore
      .getState()
      .aiParseAdjustment('asdfghjkl 12345 乱码', FIXED_NOW);
    expect(gibberishRes.ok).toBe(false);

    // Also verify applyAdjustmentPlan rejects understood=false cleanly with zero change
    const rejectApply = useAppStore.getState().applyAdjustmentPlan({
      understood: false,
      rawInput: '胡言乱语',
      explanation: '无法解析该指令',
      actions: [],
    });
    expect(rejectApply.ok).toBe(false);
    expect(
      JSON.stringify({
        constraints: useAppStore.getState().constraints,
        tasks: useAppStore.getState().tasks,
        blocks: useAppStore.getState().blocks,
        courseSlots: useAppStore.getState().courseSlots,
      })
    ).toBe(stateSnapshotBeforeGibberish);

    // Zero fetch calls throughout replay mode (AC-10)
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('supports study plan preview/confirm, all 3 study remediations, and AC-12 step 6-7 snapshot undo rollback', () => {
    const store = useAppStore.getState();
    store.loadDemoData(FIXED_NOW);

    // Preview & confirm study tasks for 数据结构
    const preview = useAppStore.getState().previewStudyTasks('course-ds', FIXED_NOW);
    expect(preview.remainingMinutes).toBe(660);
    expect(preview.tasksToCreate.length).toBeGreaterThan(0);

    useAppStore
      .getState()
      .confirmStudyTasks(
        'course-ds',
        preview.tasksToCreate,
        preview.taskIdsToReplace
      );
    const createdIds = preview.tasksToCreate.map((t) => t.id);
    expect(
      useAppStore
        .getState()
        .tasks.filter((t) => createdIds.includes(t.id)).length
    ).toBe(createdIds.length);

    // AC-12 step 6 -> 7: Remediation + Undo snapshot rollback
    const origMaxDaily = useAppStore.getState().constraints.maxDailyMinutes;
    useAppStore.getState().remediateIncreaseDailyLimit(60);
    expect(useAppStore.getState().constraints.maxDailyMinutes).toBe(
      origMaxDaily + 60
    );

    const undo1 = useAppStore.getState().undoLastSnapshot();
    expect(undo1.ok).toBe(true);
    expect(useAppStore.getState().constraints.maxDailyMinutes).toBe(origMaxDaily);

    // Remediation 2 (reduce target hours) + Undo
    const origTarget = useAppStore.getState().studyProfiles['course-ds'].targetMinutes;
    useAppStore.getState().remediateReduceTargetHours('course-ds', 4);
    expect(useAppStore.getState().studyProfiles['course-ds'].targetMinutes).toBe(
      origTarget - 240
    );
    expect(useAppStore.getState().undoLastSnapshot().ok).toBe(true);
    expect(useAppStore.getState().studyProfiles['course-ds'].targetMinutes).toBe(
      origTarget
    );

    // Remediation 3 (start earlier) + Undo
    const origWeeks = useAppStore.getState().studyProfiles['course-ds'].weeksBeforeExam;
    useAppStore.getState().remediateStartEarlier('course-ds', 2);
    expect(useAppStore.getState().studyProfiles['course-ds'].weeksBeforeExam).toBe(
      origWeeks + 2
    );
    expect(useAppStore.getState().undoLastSnapshot().ok).toBe(true);
    expect(useAppStore.getState().studyProfiles['course-ds'].weeksBeforeExam).toBe(
      origWeeks
    );

    // Verify 10-snapshot cap (FR-312)
    for (let i = 0; i < 14; i++) {
      useAppStore.getState().updateConstraints({ maxDailyMinutes: 300 + i * 5 });
    }
    expect(useAppStore.getState().snapshots.length).toBe(10);

    // Restore initial snapshot
    expect(useAppStore.getState().restoreInitialSnapshot().ok).toBe(true);
    expect(useAppStore.getState().snapshots.length).toBe(0);
  });

  it('handles manual edits (drag/lock/complete/copy), overdue tasks, CSV import, backup export/import, clearApiKey, and resetAllData', async () => {
    const store = useAppStore.getState();

    // 1. Import WakeUp CSV
    const parsed = parseWakeUpCsv(SAMPLE_WAKEUP_CSV);
    expect(parsed.slots.length).toBeGreaterThan(0);
    store.importParsedSchedule(parsed.slots, [], 'overwrite');
    expect(useAppStore.getState().courseSlots.length).toBe(parsed.slots.length);

    // 2. Load demo data and test manual drag/lock/complete
    useAppStore.getState().loadDemoData(FIXED_NOW);
    const demoBlocks = useAppStore.getState().blocks;
    const confirmedBlock = demoBlocks.find((b) => b.status === 'confirmed')!;
    expect(confirmedBlock).toBeDefined();

    // Reject dropping a block onto Monday 08:00-09:40 (occupied by 数据结构 class!)
    const mondayStr = formatLocalDate(getWeekMonday(FIXED_NOW));
    const badMove = useAppStore
      .getState()
      .moveOrResizeBlock(
        confirmedBlock.id,
        `${mondayStr}T08:00:00`,
        `${mondayStr}T09:00:00`,
        FIXED_NOW
      );
    expect(badMove.ok).toBe(false);
    expect(badMove.validation?.valid).toBe(false);

    // Valid drag to Saturday 09:00-10:00 -> locks block & sets userMoved = true (Q12)
    const satStr = formatLocalDate(addDays(getWeekMonday(FIXED_NOW), 5));
    const goodMove = useAppStore
      .getState()
      .moveOrResizeBlock(
        confirmedBlock.id,
        `${satStr}T09:00:00`,
        `${satStr}T10:00:00`,
        FIXED_NOW
      );
    expect(goodMove.ok).toBe(true);
    const movedBlock = useAppStore
      .getState()
      .blocks.find((b) => b.id === confirmedBlock.id)!;
    expect(movedBlock.status).toBe('locked');
    expect(movedBlock.userMoved).toBe(true);

    // Toggle lock & complete block
    useAppStore.getState().toggleLockBlock(confirmedBlock.id);
    expect(
      useAppStore.getState().blocks.find((b) => b.id === confirmedBlock.id)?.status
    ).toBe('confirmed');

    useAppStore.getState().completeBlock(confirmedBlock.id, 65);
    expect(
      useAppStore.getState().blocks.find((b) => b.id === confirmedBlock.id)
        ?.actualMinutes
    ).toBe(65);

    // Copy another confirmed block to Sunday 09:00 (free slot)
    const anotherBlock = useAppStore
      .getState()
      .blocks.find((b) => b.status === 'confirmed')!;
    const sunStr = formatLocalDate(addDays(getWeekMonday(FIXED_NOW), 6));
    const copyRes = useAppStore
      .getState()
      .copyBlockToDate(anotherBlock.id, sunStr, FIXED_NOW);
    expect(copyRes.ok).toBe(true);

    // Verify full schedule remains valid
    const fullCheck = validateSchedule({
      blocks: useAppStore.getState().blocks,
      tasks: useAppStore.getState().tasks,
      courses: useAppStore.getState().courses,
      courseSlots: useAppStore.getState().courseSlots,
      fixedEvents: useAppStore.getState().fixedEvents,
      settings: useAppStore.getState().settings,
      constraints: useAppStore.getState().constraints,
      now: FIXED_NOW,
      checkPastForDraftsOnly: true,
    });
    expect(fullCheck.valid).toBe(true);

    // 3. Overdue task refresh & postpone (FR-205)
    const pastTask: Task = useAppStore.getState().addTask({
      title: '已过期作业',
      courseId: 'course-ds',
      deadline: formatLocalDateTime(addDays(FIXED_NOW, -2)),
      estimatedMinutes: 60,
      splittable: false,
      priority: 'medium',
      timePreference: 'any',
    });
    const overdueCount = useAppStore.getState().refreshOverdueTasks(FIXED_NOW);
    expect(overdueCount).toBeGreaterThanOrEqual(1);
    expect(
      useAppStore.getState().tasks.find((t) => t.id === pastTask.id)?.status
    ).toBe('overdue');

    useAppStore.getState().postponeOverdueTask(pastTask.id, 5);
    expect(
      useAppStore.getState().tasks.find((t) => t.id === pastTask.id)?.status
    ).toBe('pending');

    // 4. Backup export & import (FR-602 preserves pre-import auto snapshot)
    const backupJson = useAppStore.getState().exportBackupJson();
    expect(useAppStore.getState().importBackupJson('invalid json').ok).toBe(false);

    useAppStore.getState().addTask({
      title: '临时测试任务',
      deadline: null,
      estimatedMinutes: 30,
      splittable: false,
      priority: 'low',
      timePreference: 'any',
    });
    const importRes = useAppStore.getState().importBackupJson(backupJson);
    expect(importRes.ok).toBe(true);
    expect(
      useAppStore.getState().tasks.some((t) => t.title === '临时测试任务')
    ).toBe(false);
    // Pre-import snapshot allows undoing the import!
    expect(useAppStore.getState().undoLastSnapshot().ok).toBe(true);
    expect(
      useAppStore.getState().tasks.some((t) => t.title === '临时测试任务')
    ).toBe(true);

    // 5. AC-11: clearApiKey removes key from localStorage & resetAllData leaves 0 app keys
    const secretKey = 'sk-live-secret-key-xyz';
    await useAppStore.getState().updateLlmConfig({ apiKey: secretKey });
    expect(memoryStorage.getItem(STORAGE_KEYS.LLM)).toContain(secretKey);

    await useAppStore.getState().clearApiKey();
    expect(useAppStore.getState().llmConfig.apiKey).toBe('');
    expect(memoryStorage.getItem(STORAGE_KEYS.LLM)).not.toContain(secretKey);

    await useAppStore.getState().resetAllData();
    expect(useAppStore.getState().courses).toHaveLength(0);
    expect(useAppStore.getState().tasks).toHaveLength(0);
    expect(useAppStore.getState().blocks).toHaveLength(0);
    expect(memoryStorage.getItem(STORAGE_KEYS.STATE)).toBeNull();
    expect(memoryStorage.getItem(STORAGE_KEYS.LLM)).toBeNull();
    expect(memoryStorage.getItem(STORAGE_KEYS.CORRUPT)).toBeNull();
  });
});
