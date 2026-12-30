/**
 * Central Zustand store for Smart Schedule (智能课程日程与学习规划系统).
 * Unifies AppState persistence, 10-snapshot rollback (FR-312, Q5), M1–M6 actions,
 * hard-constraint verification (NFR-6), and AI semantic layer integration.
 */

import { create } from 'zustand';
import {
  COURSE_COLOR_PALETTE,
  DEFAULT_CONSTRAINTS,
  DEFAULT_LLM_CONFIG,
  DEFAULT_SETTINGS,
  DEFAULT_UI_PREFERENCES,
  STORAGE_KEYS,
  type AdjustmentPlan,
  type AiConversationTurn,
  type AppState,
  type Block,
  type Constraints,
  type Course,
  type CourseSlot,
  type CourseSlotDraft,
  type EditActionType,
  type EditLog,
  type EditTargetType,
  type FixedEvent,
  type InfeasibleTaskReport,
  type LlmCallResult,
  type LlmConfig,
  type LlmStreamEvent,
  type ParsedFixedEventDraft,
  type ParsedTaskDraft,
  type PlanSnapshot,
  type PlanSnapshotState,
  type RescheduleDiff,
  type ScheduleResult,
  type Settings,
  type StudyProfile,
  type Task,
  type TaskSplitItem,
  type TaskSplitSuggestion,
  type UiPreferences,
  type UnavailableSlot,
  type UnifiedAiAction,
  type ValidationResult,
} from '../core/types';
import {
  sortActionsByExecutionOrder,
  validateConstraintsPatch,
  validatePeriodTable,
  validateTermStartDate,
} from '../core/ai/compoundValidator';
import {
  addDays,
  combineDateAndTime,
  formatLocalDate,
  formatLocalDateTime,
  getWeekNumberForDate,
  minutesBetween,
  parseLocalDate,
  parseLocalDateTime,
  timeStrToMinutes,
} from '../core/dateUtils';
import { createDemoState } from '../core/demo/demoData';
import {
  findConflictingBlockIds,
  findLockedConflictingBlockIds,
  fullWeekReschedule,
  localReschedule,
  type RescheduleOutput,
} from '../core/scheduler/reschedule';
import { solveSchedule } from '../core/scheduler/solver';
import {
  validateSchedule,
  validateSingleBlockMove,
} from '../core/scheduler/validator';
import {
  applyIncreaseDailyLimit,
  applyReduceTargetHours,
  applyStartEarlier,
  computeCourseWeeklyHours,
  computeInvestedMinutes,
  computeRemainingMinutes,
  getSuggestedTargetMinutes,
} from '../core/study/estimator';
import {
  generateStudyTasksForCourse,
  type GenerateStudyTasksResult,
} from '../core/study/planGenerator';
import {
  clearAllStorage,
  clearLlmApiKey,
  exportStateJson,
  isTauriRuntime,
  loadAppState,
  loadLlmConfig,
  parseImportedStateJson,
  saveAppState,
  saveLlmConfig,
} from '../services/storage';

let aiModulesPromise: Promise<{
  callLlm: typeof import('../services/llm').callLlm;
  matchReplayResponse: typeof import('../core/demo/replayLibrary').matchReplayResponse;
}> | null = null;

function loadAiModules() {
  if (!aiModulesPromise) {
    aiModulesPromise = Promise.all([
      import('../services/llm'),
      import('../core/demo/replayLibrary'),
    ]).then(([llmMod, replayMod]) => ({
      callLlm: llmMod.callLlm,
      matchReplayResponse: replayMod.matchReplayResponse,
    }));
  }
  return aiModulesPromise;
}

const MAX_SNAPSHOTS = 10;
const MAX_EDIT_LOGS = 500;

let idSequence = 0;

function nextId(prefix: string): string {
  idSequence += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSequence.toString(36)}`;
}

function deepClone<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    return structuredClone(value);
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createEmptyAppState(): AppState {
  return {
    settings: deepClone(DEFAULT_SETTINGS),
    constraints: deepClone(DEFAULT_CONSTRAINTS),
    courses: [],
    courseSlots: [],
    fixedEvents: [],
    tasks: [],
    blocks: [],
    studyProfiles: {},
    snapshots: [],
    editLogs: [],
    uiPreferences: deepClone(DEFAULT_UI_PREFERENCES),
  };
}

export interface CourseWorkloadSummary {
  unscheduledMinutes: number;
  scheduledIncompleteMinutes: number;
  completedMinutes: number;
}

/**
 * FR-206: Compute course workload summary across unscheduled, scheduled-incomplete, and completed minutes.
 */
export function getCourseWorkloadSummary(
  courseId: string,
  tasks: Task[],
  blocks: Block[]
): CourseWorkloadSummary {
  const courseTasks = tasks.filter(
    (task) =>
      task.courseId === courseId &&
      !task.isContainer &&
      task.status !== 'abandoned'
  );

  let unscheduledMinutes = 0;
  let scheduledIncompleteMinutes = 0;
  let completedMinutes = 0;

  for (const task of courseTasks) {
    const taskBlocks = blocks.filter((b) => b.taskId === task.id);
    const doneBlocks = taskBlocks.filter((b) => b.status === 'completed');
    const activeBlocks = taskBlocks.filter((b) => b.status !== 'completed');

    const activeMinutes = activeBlocks.reduce(
      (sum, b) => sum + Math.max(0, Math.round(minutesBetween(b.startTime, b.endTime))),
      0
    );
    const donePlannedMinutes = doneBlocks.reduce(
      (sum, b) => sum + Math.max(0, Math.round(minutesBetween(b.startTime, b.endTime))),
      0
    );
    const doneActualMinutes = doneBlocks.reduce(
      (sum, b) =>
        sum +
        (b.actualMinutes != null && Number.isFinite(b.actualMinutes)
          ? Math.max(0, Math.round(b.actualMinutes))
          : Math.max(0, Math.round(minutesBetween(b.startTime, b.endTime)))),
      0
    );

    if (doneBlocks.length > 0) {
      completedMinutes += doneActualMinutes;
    } else if (task.status === 'completed') {
      completedMinutes +=
        task.actualMinutes != null && Number.isFinite(task.actualMinutes)
          ? Math.max(0, Math.round(task.actualMinutes))
          : Math.max(0, Math.round(task.estimatedMinutes));
    }

    scheduledIncompleteMinutes += activeMinutes;

    if (task.status !== 'completed') {
      const remainingUnscheduled = Math.max(
        0,
        Math.round(task.estimatedMinutes) - donePlannedMinutes - activeMinutes
      );
      unscheduledMinutes += remainingUnscheduled;
    }
  }

  return {
    unscheduledMinutes,
    scheduledIncompleteMinutes,
    completedMinutes,
  };
}

/**
 * Synchronize non-container & container task statuses with current blocks (FR-204, Q9).
 */
function syncTasksWithBlocks(tasks: Task[], blocks: Block[]): Task[] {
  const blocksByTask = new Map<string, Block[]>();
  for (const block of blocks) {
    const list = blocksByTask.get(block.taskId);
    if (list) list.push(block);
    else blocksByTask.set(block.taskId, [block]);
  }

  // Pass 1: non-container tasks
  const updated = tasks.map((task) => {
    if (task.isContainer || task.status === 'abandoned') {
      return task;
    }
    const taskBlocks = blocksByTask.get(task.id) ?? [];
    if (taskBlocks.length === 0) {
      if (task.status === 'completed' || task.status === 'overdue') {
        return task;
      }
      if (task.status === 'scheduled' || task.status === 'partial') {
        return { ...task, status: 'pending' as const };
      }
      return task;
    }

    const doneBlocks = taskBlocks.filter((b) => b.status === 'completed');
    const activeBlocks = taskBlocks.filter((b) => b.status !== 'completed');

    if (doneBlocks.length > 0) {
      const doneActual = doneBlocks.reduce(
        (sum, b) =>
          sum +
          (b.actualMinutes != null && Number.isFinite(b.actualMinutes)
            ? Math.max(0, Math.round(b.actualMinutes))
            : Math.max(0, Math.round(minutesBetween(b.startTime, b.endTime)))),
        0
      );
      const donePlanned = doneBlocks.reduce(
        (sum, b) =>
          sum + Math.max(0, Math.round(minutesBetween(b.startTime, b.endTime))),
        0
      );
      if (
        activeBlocks.length === 0 &&
        (!task.splittable || donePlanned >= task.estimatedMinutes)
      ) {
        return {
          ...task,
          status: 'completed' as const,
          actualMinutes: doneActual,
        };
      }
      return {
        ...task,
        status: 'partial' as const,
        actualMinutes: doneActual,
      };
    }

    return {
      ...task,
      status: 'scheduled' as const,
    };
  });

  // Pass 2: container parent tasks (Q9) — pre-grouped by parentTaskId in O(T)
  const childrenByParentId = new Map<string, Task[]>();
  for (const child of updated) {
    if (!child.parentTaskId || child.status === 'abandoned') continue;
    const list = childrenByParentId.get(child.parentTaskId);
    if (list) {
      list.push(child);
    } else {
      childrenByParentId.set(child.parentTaskId, [child]);
    }
  }

  return updated.map((task) => {
    if (!task.isContainer || task.status === 'abandoned') {
      return task;
    }
    const children = childrenByParentId.get(task.id);
    if (!children || children.length === 0) {
      return task;
    }

    const allCompleted = children.every((c) => c.status === 'completed');
    const anyCompletedOrPartial = children.some(
      (c) => c.status === 'completed' || c.status === 'partial'
    );
    const anyScheduled = children.some((c) => c.status === 'scheduled');
    const anyOverdue = children.some((c) => c.status === 'overdue');

    const completedChildMinutes = children.reduce((sum, c) => {
      if (c.status === 'completed') {
        return (
          sum +
          (c.actualMinutes != null && Number.isFinite(c.actualMinutes)
            ? c.actualMinutes
            : c.estimatedMinutes)
        );
      }
      if (c.status === 'partial' && c.actualMinutes != null) {
        return sum + c.actualMinutes;
      }
      return sum;
    }, 0);

    if (allCompleted) {
      return {
        ...task,
        status: 'completed' as const,
        actualMinutes: completedChildMinutes,
      };
    }
    if (anyCompletedOrPartial) {
      return {
        ...task,
        status: 'partial' as const,
        actualMinutes: completedChildMinutes,
      };
    }
    if (anyScheduled) {
      return { ...task, status: 'scheduled' as const };
    }
    if (anyOverdue) {
      return { ...task, status: 'overdue' as const };
    }
    return { ...task, status: 'pending' as const };
  });
}

function createEditLog(
  targetType: EditTargetType,
  targetId: string,
  action: EditActionType,
  beforeSummary: string,
  afterSummary: string
): EditLog {
  return {
    id: nextId('log'),
    timestamp: formatLocalDateTime(new Date()),
    targetType,
    targetId,
    action,
    beforeSummary,
    afterSummary,
  };
}

function appendEditLog(logs: EditLog[], entry: EditLog): EditLog[] {
  const next = [...logs, entry];
  return next.length > MAX_EDIT_LOGS ? next.slice(-MAX_EDIT_LOGS) : next;
}

function captureSnapshotState(state: AppState): PlanSnapshotState {
  return deepClone({
    blocks: state.blocks,
    tasks: state.tasks,
    constraints: state.constraints,
    fixedEvents: state.fixedEvents,
    studyProfiles: state.studyProfiles,
    courseSlots: state.courseSlots,
    settings: state.settings,
  });
}

function appendSnapshot(
  state: AppState,
  triggerAction: string
): PlanSnapshot[] {
  const entry: PlanSnapshot = {
    id: nextId('snap'),
    createdAt: formatLocalDateTime(new Date()),
    triggerAction,
    undoable: true,
    state: captureSnapshotState(state),
  };
  const next = [...state.snapshots, entry];
  return next.length > MAX_SNAPSHOTS ? next.slice(-MAX_SNAPSHOTS) : next;
}

function extractAppState(state: AppStore): AppState {
  return {
    settings: state.settings,
    constraints: state.constraints,
    courses: state.courses,
    courseSlots: state.courseSlots,
    fixedEvents: state.fixedEvents,
    tasks: state.tasks,
    blocks: state.blocks,
    studyProfiles: state.studyProfiles,
    snapshots: state.snapshots,
    editLogs: state.editLogs,
    uiPreferences: state.uiPreferences,
  };
}

/**
 * Synchronous initial hydration for Web localStorage to prevent empty-state flash.
 * Tauri runtime hydrates asynchronously via `hydrateFromStorage()`.
 */
function readInitialWebState(): {
  appState: AppState;
  llmConfig: LlmConfig;
  corruptBackupRaw: string | null;
  hydrated: boolean;
} {
  if (isTauriRuntime()) {
    return {
      appState: createEmptyAppState(),
      llmConfig: { ...DEFAULT_LLM_CONFIG },
      corruptBackupRaw: null,
      hydrated: false,
    };
  }

  let storage: Storage | null = null;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      storage = window.localStorage;
    } else if (
      typeof globalThis !== 'undefined' &&
      'localStorage' in globalThis
    ) {
      storage =
        (globalThis as unknown as { localStorage?: Storage }).localStorage ??
        null;
    }
  } catch {
    storage = null;
  }

  if (!storage) {
    return {
      appState: createEmptyAppState(),
      llmConfig: { ...DEFAULT_LLM_CONFIG },
      corruptBackupRaw: null,
      hydrated: true,
    };
  }

  let appState = createEmptyAppState();
  let corruptBackupRaw: string | null = null;

  try {
    const rawState = storage.getItem(STORAGE_KEYS.STATE);
    if (rawState && rawState.trim() !== '') {
      const parsed = parseImportedStateJson(rawState);
      if (parsed.ok) {
        appState = parsed.state;
      } else {
        corruptBackupRaw = rawState;
        try {
          storage.setItem(STORAGE_KEYS.CORRUPT, rawState);
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // ignore
  }

  let llmConfig: LlmConfig = { ...DEFAULT_LLM_CONFIG };
  try {
    const rawLlm = storage.getItem(STORAGE_KEYS.LLM);
    if (rawLlm && rawLlm.trim() !== '') {
      const parsed = JSON.parse(rawLlm) as Partial<LlmConfig>;
      if (parsed && typeof parsed === 'object') {
        llmConfig = {
          ...DEFAULT_LLM_CONFIG,
          ...parsed,
        };
      }
    }
  } catch {
    // ignore
  }

  return {
    appState,
    llmConfig,
    corruptBackupRaw,
    hydrated: true,
  };
}

// ============================================================================
// Public Store Types
// ============================================================================

export interface PendingPlan {
  blocks: Block[];
  infeasible: InfeasibleTaskReport[];
  diff?: RescheduleDiff;
  triggerAction: string;
  previewMutations?: Partial<PlanSnapshotState>;
  validation: ValidationResult;
  mutationSummary?: string[];
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface ConfirmPlanResult extends ActionResult {
  validation?: ValidationResult;
}

export interface MoveBlockResult extends ActionResult {
  validation?: ValidationResult;
}

export interface PendingAiPlan {
  plan: AdjustmentPlan;
  fromReplay: boolean;
}

export interface RequestAiAdjustmentOptions {
  history?: AiConversationTurn[];
  imageDataUrl?: string;
  now?: Date;
  signal?: AbortSignal;
  onStreamEvent?: (event: LlmStreamEvent) => void;
}

export interface ApplyAdjustmentResult extends ActionResult {
  rescheduleOutput?: RescheduleOutput;
}

export interface ApplyAdjustmentActionsResult extends ActionResult {
  appliedCount?: number;
  summaries?: string[];
  conflictingBlockIds?: string[];
  lockedConflictingBlockIds?: string[];
  rescheduleOutput?: RescheduleOutput;
}

export interface PreviewStudyTasksResult extends GenerateStudyTasksResult {
  remainingMinutes: number;
}

export type NewTaskInput = Omit<
  Task,
  'id' | 'status' | 'source' | 'notes' | 'parentTaskId' | 'isContainer' | 'actualMinutes'
> & {
  id?: string;
  status?: Task['status'];
  source?: Task['source'];
  notes?: string;
  parentTaskId?: string | null;
  isContainer?: boolean;
  actualMinutes?: number | null;
};

export type NewCourseInput = {
  id?: string;
  name: string;
  color?: string;
  weeklyHours?: number;
};

export type NewCourseSlotInput = Omit<CourseSlot, 'id'> & { id?: string };

export type NewFixedEventInput = Omit<FixedEvent, 'id'> & { id?: string };

export type NewUnavailableSlotInput = Omit<UnavailableSlot, 'id'> & {
  id?: string;
};

export interface AppStore extends AppState {
  // Runtime & Service state
  llmConfig: LlmConfig;
  hydrated: boolean;
  corruptBackupRaw: string | null;
  storageQuotaWarning: string | null;
  pendingPlan: PendingPlan | null;
  pendingAiPlan: PendingAiPlan | null;

  // Hydration & Alerts
  hydrateFromStorage: () => Promise<void>;
  dismissCorruptBackupNotice: () => void;
  dismissStorageQuotaWarning: () => void;
  setPendingAiPlan: (pending: PendingAiPlan | null) => void;
  clearPendingAiPlan: () => void;

  // Snapshots & Undo (FR-312, Q5)
  undoLastSnapshot: () => ActionResult & { triggerAction?: string };
  restoreInitialSnapshot: () => ActionResult;

  // M1: Settings, Import, Courses, Slots, FixedEvents
  updateSettings: (patch: Partial<Settings>) => void;
  importParsedSchedule: (
    slots: CourseSlotDraft[],
    fixedEvents: ParsedFixedEventDraft[],
    mode: 'overwrite' | 'append'
  ) => void;
  addCourse: (input: NewCourseInput) => Course;
  updateCourse: (courseId: string, patch: Partial<Omit<Course, 'id'>>) => void;
  mergeCourses: (sourceCourseId: string, targetCourseId: string) => ActionResult;
  deleteCourse: (courseId: string) => void;
  addCourseSlot: (input: NewCourseSlotInput) => CourseSlot;
  updateCourseSlot: (
    slotId: string,
    patch: Partial<Omit<CourseSlot, 'id'>>
  ) => void;
  deleteCourseSlot: (slotId: string) => void;
  cancelCourseSlotForWeek: (slotId: string, week: number) => ActionResult;
  addFixedEvent: (input: NewFixedEventInput) => FixedEvent;
  updateFixedEvent: (
    eventId: string,
    patch: Partial<Omit<FixedEvent, 'id'>>
  ) => void;
  deleteFixedEvent: (eventId: string) => void;
  findConflictsForState: (
    override?: Partial<PlanSnapshotState>,
    now?: Date
  ) => {
    conflictingBlockIds: string[];
    lockedConflictingBlockIds: string[];
  };

  // M2: Tasks
  addTask: (input: NewTaskInput) => Task;
  updateTask: (taskId: string, patch: Partial<Omit<Task, 'id'>>) => void;
  deleteTask: (taskId: string) => void;
  applyAiSplit: (
    parentTaskId: string,
    items: TaskSplitItem[]
  ) => ActionResult & { childTasks?: Task[] };
  refreshOverdueTasks: (now?: Date) => number;
  postponeOverdueTask: (taskId: string, extraDays: number) => ActionResult;
  abandonTask: (taskId: string) => void;

  // M3 & M5: Scheduling, Reschedule, Manual Editing, Constraints
  generatePlan: (now?: Date) => ScheduleResult;
  confirmPendingPlan: (now?: Date) => ConfirmPlanResult;
  discardPendingPlan: () => void;
  previewLocalReschedule: (
    triggerAction: string,
    nextPartialState?: Partial<PlanSnapshotState>,
    now?: Date,
    mutationSummary?: string[]
  ) => RescheduleOutput;
  previewFullWeekReschedule: (
    weekStartDate: Date,
    now?: Date
  ) => RescheduleOutput;
  moveOrResizeBlock: (
    blockId: string,
    newStart: string,
    newEnd: string,
    now?: Date
  ) => MoveBlockResult;
  toggleLockBlock: (blockId: string) => void;
  completeBlock: (blockId: string, actualMinutes?: number) => void;
  uncompleteBlock: (blockId: string) => void;
  deleteBlock: (blockId: string) => void;
  copyBlockToDate: (
    blockId: string,
    targetDateStr: string,
    now?: Date
  ) => MoveBlockResult & { copiedBlock?: Block };
  clearDayBlocks: (dateStr: string) => void;
  markBlocksNeedsReview: (blockIds: string[]) => void;
  updateConstraints: (patch: Partial<Constraints>) => void;
  resetConstraintsToDefault: () => void;
  addUnavailableSlot: (slot: NewUnavailableSlotInput) => UnavailableSlot;
  removeUnavailableSlot: (id: string) => void;

  // M3: AI Semantic Layer
  aiParseTask: (
    text: string,
    now?: Date
  ) => Promise<LlmCallResult<ParsedTaskDraft>>;
  aiSplitTask: (
    task: Task,
    now?: Date
  ) => Promise<LlmCallResult<TaskSplitSuggestion>>;
  aiParseAdjustment: (
    text: string,
    now?: Date
  ) => Promise<LlmCallResult<AdjustmentPlan>>;
  requestAiAdjustment: (
    userInput: string,
    options?: RequestAiAdjustmentOptions
  ) => Promise<LlmCallResult<AdjustmentPlan>>;
  applyAdjustmentPlan: (
    plan: AdjustmentPlan,
    options?: { cancelWholeSemester?: boolean; now?: Date }
  ) => ApplyAdjustmentResult;
  applyAdjustmentActions: (
    actions: UnifiedAiAction[],
    rawInput: string,
    options?: {
      cancelWholeSemester?: boolean;
      now?: Date;
      autoPreviewReschedule?: boolean;
      autoScheduleNewTasks?: boolean;
    }
  ) => ApplyAdjustmentActionsResult;

  // M4: Macro Study Planning
  upsertStudyProfile: (
    courseId: string,
    patch: Partial<Omit<StudyProfile, 'courseId'>>
  ) => StudyProfile;
  previewStudyTasks: (
    courseId: string,
    now?: Date
  ) => PreviewStudyTasksResult;
  confirmStudyTasks: (
    courseId: string,
    tasksToCreate: Task[],
    taskIdsToReplace: string[]
  ) => void;
  remediateIncreaseDailyLimit: (deltaMinutes?: number) => void;
  remediateReduceTargetHours: (courseId: string, reduceHours?: number) => void;
  remediateStartEarlier: (courseId: string, extraWeeks?: number) => void;

  // M6: Data, Demo, Privacy & UI
  loadDemoData: (now?: Date) => void;
  exportBackupJson: () => string;
  importBackupJson: (raw: string) => ActionResult;
  resetAllData: () => Promise<void>;
  updateLlmConfig: (patch: Partial<LlmConfig>) => Promise<void>;
  clearApiKey: () => Promise<void>;
  setUiPreferences: (patch: Partial<UiPreferences>) => void;
}

// ============================================================================
// Unified AI Compound Staging Helper (11 Actions, Strict Dependency Order)
// ============================================================================

type StagedUnifiedResult =
  | {
      ok: true;
      nextSettings: Settings;
      nextConstraints: Constraints;
      nextCourseSlots: CourseSlot[];
      nextFixedEvents: FixedEvent[];
      nextTasks: Task[];
      nextStudyProfiles: Record<string, StudyProfile>;
      summaries: string[];
    }
  | {
      ok: false;
      error: string;
    };

function resolveCourseId(
  courses: Course[],
  courseId?: string | null,
  courseNameHint?: string | null
): string | null {
  if (courseId && courses.some((c) => c.id === courseId)) {
    return courseId;
  }
  if (courseNameHint && courseNameHint.trim()) {
    const hint = courseNameHint.trim().toLowerCase();
    const matched = courses.find(
      (c) =>
        c.name.toLowerCase() === hint ||
        c.name.toLowerCase().includes(hint) ||
        hint.includes(c.name.toLowerCase())
    );
    if (matched) return matched.id;
  }
  return courseId ?? null;
}

function stageUnifiedActions(
  state: AppStore,
  actions: UnifiedAiAction[],
  options?: { cancelWholeSemester?: boolean; now?: Date }
): StagedUnifiedResult {
  const ordered = sortActionsByExecutionOrder(actions);
  const now = options?.now ?? new Date();

  const nextSettings = deepClone(state.settings);
  const nextConstraints = deepClone(state.constraints);
  let nextCourseSlots = deepClone(state.courseSlots);
  let nextFixedEvents = deepClone(state.fixedEvents);
  let nextTasks = deepClone(state.tasks);
  const nextStudyProfiles = deepClone(state.studyProfiles);
  const summaries: string[] = [];

  for (const action of ordered) {
    switch (action.type) {
      // Stage 1: Semester & Period Table
      case 'update_term_start': {
        const checked = validateTermStartDate(action.termStartDate);
        if (!checked.valid || !checked.normalizedDate) {
          return {
            ok: false,
            error: `${checked.error ?? '开学日期格式无效'}，未做任何修改`,
          };
        }
        const shouldAlign = action.alignToMonday !== false;
        const resolvedDate =
          shouldAlign && !checked.isMonday && checked.alignedMonday
            ? checked.alignedMonday
            : checked.normalizedDate;
        nextSettings.termStartDate = resolvedDate;
        if (nextSettings.currentWeekOverride == null) {
          try {
            const derived = getWeekNumberForDate(now, resolvedDate);
            if (derived >= 1 && derived <= 30) {
              nextSettings.currentWeek = derived;
            }
          } catch {
            // Keep existing currentWeek if date is out of semester range
          }
        }
        summaries.push(action.summary);
        break;
      }

      case 'update_periods': {
        const checked = validatePeriodTable(action.periods);
        if (!checked.valid || !checked.normalizedPeriods) {
          return {
            ok: false,
            error: `节次时间表校验失败：${checked.errors[0] ?? '格式无效'}，未做任何修改`,
          };
        }
        nextSettings.periods = checked.normalizedPeriods.map((p) => ({ ...p }));
        const firstPeriod = checked.normalizedPeriods[0];
        if (firstPeriod) {
          const duration =
            timeStrToMinutes(firstPeriod.endTime) -
            timeStrToMinutes(firstPeriod.startTime);
          if (duration >= 15 && duration <= 180) {
            nextSettings.minutesPerPeriod = duration;
          }
        }
        summaries.push(action.summary);
        break;
      }

      // Stage 2: Constraints & Unavailable Windows
      case 'update_constraints': {
        const checked = validateConstraintsPatch(action.patch, nextConstraints);
        if (!checked.valid || !checked.normalizedPatch) {
          return {
            ok: false,
            error: `排程约束校验失败：${checked.errors[0] ?? '参数越界'}，未做任何修改`,
          };
        }
        Object.assign(nextConstraints, checked.normalizedPatch);
        summaries.push(action.summary);
        break;
      }

      case 'add_unavailable': {
        try {
          const s = timeStrToMinutes(action.startTime);
          const e = timeStrToMinutes(action.endTime);
          if (e <= s) {
            return {
              ok: false,
              error: `不可用时段起止时间非法（${action.startTime}–${action.endTime}），未做任何修改`,
            };
          }
        } catch {
          return {
            ok: false,
            error: '不可用时段格式无效，未做任何修改',
          };
        }
        nextConstraints.unavailableSlots.push({
          id: nextId('unavail'),
          label: action.label || '临时不可用',
          dayOfWeek: action.dayOfWeek ?? null,
          date: action.date ?? null,
          startTime: action.startTime,
          endTime: action.endTime,
        });
        summaries.push(action.summary);
        break;
      }

      // Stage 3: Course Slots, Fixed Events & Course Restrictions
      case 'cancel_course_slot': {
        const targetWeek = action.week ?? nextSettings.currentWeek;
        const periodMap = new Map(
          nextSettings.periods.map((p) => [p.period, p])
        );

        let matchedSlot: CourseSlot | undefined;
        if (action.courseSlotId) {
          matchedSlot = nextCourseSlots.find(
            (s) => s.id === action.courseSlotId
          );
        }
        if (!matchedSlot) {
          matchedSlot = nextCourseSlots.find((s) => {
            if (action.dayOfWeek != null && s.dayOfWeek !== action.dayOfWeek) {
              return false;
            }
            if (!s.weeks.includes(targetWeek)) {
              return false;
            }
            if (action.courseName) {
              const course = state.courses.find((c) => c.id === s.courseId);
              if (
                course &&
                !course.name.includes(action.courseName) &&
                !action.courseName.includes(course.name)
              ) {
                return false;
              }
            }
            if (action.startTime && action.endTime) {
              const sp = periodMap.get(s.startPeriod);
              const ep = periodMap.get(s.endPeriod);
              if (sp && ep) {
                const slotStart = timeStrToMinutes(sp.startTime);
                const slotEnd = timeStrToMinutes(ep.endTime);
                const reqStart = timeStrToMinutes(action.startTime);
                const reqEnd = timeStrToMinutes(action.endTime);
                if (!(slotStart < reqEnd && reqStart < slotEnd)) {
                  return false;
                }
              }
            }
            return true;
          });
        }

        if (!matchedSlot) {
          return {
            ok: false,
            error: `未在当前课表中找到对应的课程时段（${action.summary}），未做任何修改`,
          };
        }

        const wholeSemester =
          options?.cancelWholeSemester === true || action.scope === 'all_weeks';
        if (wholeSemester) {
          nextCourseSlots = nextCourseSlots.filter(
            (s) => s.id !== matchedSlot!.id
          );
        } else {
          const remainingWeeks = matchedSlot.weeks.filter(
            (w) => w !== targetWeek
          );
          nextCourseSlots =
            remainingWeeks.length > 0
              ? nextCourseSlots.map((s) =>
                  s.id === matchedSlot!.id
                    ? { ...s, weeks: remainingWeeks }
                    : s
                )
              : nextCourseSlots.filter((s) => s.id !== matchedSlot!.id);
        }
        summaries.push(action.summary);
        break;
      }

      case 'add_fixed_event': {
        try {
          const start = parseLocalDateTime(action.startTime);
          const end = parseLocalDateTime(action.endTime);
          if (end.getTime() <= start.getTime()) {
            return {
              ok: false,
              error: '固定事件结束时间必须晚于开始时间，未做任何修改',
            };
          }
        } catch {
          return {
            ok: false,
            error: '固定事件时间格式无效，未做任何修改',
          };
        }
        nextFixedEvents.push({
          id: nextId('fe'),
          title: action.title,
          type: action.eventType,
          startTime: action.startTime,
          endTime: action.endTime,
          allDay: Boolean(action.allDay),
          source: 'manual',
          courseId: resolveCourseId(state.courses, action.courseId, action.title),
        });
        summaries.push(action.summary);
        break;
      }

      case 'remove_fixed_event': {
        const exists = nextFixedEvents.some(
          (fe) => fe.id === action.fixedEventId
        );
        if (!exists) {
          return {
            ok: false,
            error: `未找到要删除的固定事件 (${action.fixedEventId})，未做任何修改`,
          };
        }
        nextFixedEvents = nextFixedEvents.filter(
          (fe) => fe.id !== action.fixedEventId
        );
        summaries.push(action.summary);
        break;
      }

      case 'add_course_restriction': {
        try {
          const s = timeStrToMinutes(action.startTime);
          const e = timeStrToMinutes(action.endTime);
          if (e <= s) {
            return {
              ok: false,
              error: '课程时段限制起止时间非法，未做任何修改',
            };
          }
        } catch {
          return {
            ok: false,
            error: '课程时段限制时间格式无效，未做任何修改',
          };
        }
        nextConstraints.unavailableSlots.push({
          id: nextId('unavail'),
          label: action.courseName
            ? `暂不安排${action.courseName}`
            : '临时课程限制',
          dayOfWeek: action.dayOfWeek ?? null,
          date: action.date ?? null,
          startTime: action.startTime,
          endTime: action.endTime,
        });
        summaries.push(action.summary);
        break;
      }

      // Stage 4: Task Creation (with optional AI split subtasks) & Updates
      case 'create_task': {
        const cleanTitle = action.title.trim();
        const estimatedMinutes = Math.round(Number(action.estimatedMinutes));
        if (
          !cleanTitle ||
          !Number.isFinite(estimatedMinutes) ||
          estimatedMinutes <= 0
        ) {
          return {
            ok: false,
            error: `新建任务「${action.title}」缺少有效标题或预计耗时，未做任何修改`,
          };
        }

        const resolvedCourseId = resolveCourseId(
          state.courses,
          action.courseId,
          action.courseNameHint
        );
        let normalizedDeadline: string | null = null;
        if (action.deadline) {
          try {
            normalizedDeadline = formatLocalDateTime(
              parseLocalDateTime(action.deadline)
            );
          } catch {
            return {
              ok: false,
              error: `新建任务「${cleanTitle}」的截止时间格式无效，未做任何修改`,
            };
          }
        }

        const hasSubtasks =
          Array.isArray(action.subtasks) && action.subtasks.length > 0;
        if (hasSubtasks) {
          const sumSub = action.subtasks!.reduce(
            (acc, sub) => acc + Math.round(Number(sub.estimatedMinutes)),
            0
          );
          if (sumSub !== estimatedMinutes) {
            return {
              ok: false,
              error: `新建任务「${cleanTitle}」子块总时长 (${sumSub}m) 与预计耗时 (${estimatedMinutes}m) 不一致，未做任何修改`,
            };
          }
          const parentId = nextId('task');
          const parentTask: Task = {
            id: parentId,
            title: cleanTitle,
            courseId: resolvedCourseId,
            deadline: normalizedDeadline,
            estimatedMinutes,
            splittable: true,
            priority: action.priority ?? 'medium',
            timePreference: action.timePreference ?? 'any',
            notes: action.notes ?? '',
            status: 'pending',
            source: 'ai_split',
            parentTaskId: null,
            isContainer: true,
            actualMinutes: null,
          };
          const childTasks: Task[] = action.subtasks!.map((sub) => ({
            id: nextId('task'),
            title: sub.title.trim(),
            courseId: resolvedCourseId,
            deadline: normalizedDeadline,
            estimatedMinutes: Math.round(Number(sub.estimatedMinutes)),
            splittable: true,
            priority: action.priority ?? 'medium',
            timePreference: action.timePreference ?? 'any',
            notes: sub.notes ?? '',
            status: 'pending',
            source: 'ai_split',
            parentTaskId: parentId,
            isContainer: false,
            actualMinutes: null,
          }));
          nextTasks = [...nextTasks, parentTask, ...childTasks];
        } else {
          const newTask: Task = {
            id: nextId('task'),
            title: cleanTitle,
            courseId: resolvedCourseId,
            deadline: normalizedDeadline,
            estimatedMinutes,
            splittable: action.splittable ?? estimatedMinutes > 60,
            priority: action.priority ?? 'medium',
            timePreference: action.timePreference ?? 'any',
            notes: action.notes ?? '',
            status: 'pending',
            source: 'manual',
            parentTaskId: null,
            isContainer: false,
            actualMinutes: null,
          };
          nextTasks = [...nextTasks, newTask];
        }
        summaries.push(action.summary);
        break;
      }

      case 'update_task': {
        let targetTask: Task | undefined;
        if (action.taskId) {
          targetTask = nextTasks.find((t) => t.id === action.taskId);
        }
        if (!targetTask && action.taskTitleHint) {
          const hint = action.taskTitleHint.trim();
          targetTask = nextTasks.find(
            (t) =>
              !t.isContainer &&
              t.status !== 'completed' &&
              t.status !== 'abandoned' &&
              (t.title.includes(hint) || hint.includes(t.title))
          );
        }
        if (!targetTask) {
          return {
            ok: false,
            error: `未找到要修改的任务「${action.taskTitleHint ?? action.taskId ?? ''}」，未做任何修改`,
          };
        }
        nextTasks = nextTasks.map((t) =>
          t.id === targetTask!.id
            ? {
                ...t,
                ...(action.patch.deadline !== undefined
                  ? { deadline: action.patch.deadline }
                  : {}),
                ...(action.patch.priority !== undefined
                  ? { priority: action.patch.priority }
                  : {}),
                ...(action.patch.estimatedMinutes !== undefined
                  ? { estimatedMinutes: action.patch.estimatedMinutes }
                  : {}),
                ...(action.patch.timePreference !== undefined
                  ? { timePreference: action.patch.timePreference }
                  : {}),
              }
            : t
        );
        summaries.push(action.summary);
        break;
      }

      // Stage 5: Study Plan Content Annotations
      case 'annotate_study_notes': {
        if (!Array.isArray(action.items) || action.items.length === 0) {
          return {
            ok: false,
            error: '学习备注细化项不能为空，未做任何修改',
          };
        }
        const resolvedCourseId = resolveCourseId(
          state.courses,
          action.courseId,
          action.courseName
        );
        const courseObj = resolvedCourseId
          ? state.courses.find((c) => c.id === resolvedCourseId)
          : undefined;
        const courseLabel = courseObj?.name ?? action.courseName ?? '课程复习';

        const activeCourseStudyTasks = nextTasks.filter(
          (t) =>
            !t.isContainer &&
            t.status !== 'completed' &&
            t.status !== 'abandoned' &&
            (resolvedCourseId ? t.courseId === resolvedCourseId : true) &&
            (t.source === 'study' || t.studyBlockType != null)
        );
        const activeCourseAnyTasks = nextTasks.filter(
          (t) =>
            !t.isContainer &&
            t.status !== 'completed' &&
            t.status !== 'abandoned' &&
            (resolvedCourseId ? t.courseId === resolvedCourseId : true)
        );
        const candidatePool =
          activeCourseStudyTasks.length > 0
            ? activeCourseStudyTasks
            : activeCourseAnyTasks;

        const usedTaskIds = new Set<string>();
        const newStudyTasks: Task[] = [];
        const studyProfile = resolvedCourseId
          ? nextStudyProfiles[resolvedCourseId]
          : undefined;

        action.items.forEach((item, idx) => {
          const cleanNotes = item.notes.trim();
          if (!cleanNotes) return;

          let target: Task | undefined;
          if (item.titleHint) {
            const hint = item.titleHint.trim().toLowerCase();
            target =
              candidatePool.find(
                (t) =>
                  !usedTaskIds.has(t.id) &&
                  t.title.toLowerCase().includes(hint)
              ) ??
              nextTasks.find(
                (t) =>
                  !t.isContainer &&
                  t.status !== 'abandoned' &&
                  !usedTaskIds.has(t.id) &&
                  t.title.toLowerCase().includes(hint)
              );
          }
          if (!target && item.blockIndex != null && item.blockIndex >= 1) {
            const byIndex = candidatePool[item.blockIndex - 1];
            if (byIndex && !usedTaskIds.has(byIndex.id)) {
              target = byIndex;
            }
          }
          if (!target && idx < candidatePool.length) {
            const fallback = candidatePool.find((t) => !usedTaskIds.has(t.id));
            if (fallback) target = fallback;
          }

          if (target) {
            usedTaskIds.add(target.id);
            nextTasks = nextTasks.map((t) => {
              if (t.id !== target!.id) return t;
              const prev = t.notes.trim();
              const mergedNotes = !prev
                ? cleanNotes
                : prev.includes(cleanNotes)
                  ? prev
                  : `${prev}\n${cleanNotes}`;
              return { ...t, notes: mergedNotes };
            });
          } else {
            // Create a dedicated pending study review task so syllabus outline is never silently dropped
            const blockNum = item.blockIndex ?? idx + 1;
            const suffix = item.titleHint?.trim() || `复习专题 ${blockNum}`;
            newStudyTasks.push({
              id: nextId('task'),
              title: `${courseLabel} · ${suffix}`,
              courseId: resolvedCourseId,
              deadline: studyProfile?.examDate
                ? `${studyProfile.examDate}T23:59:00`
                : null,
              estimatedMinutes: 60,
              splittable: true,
              priority: 'medium',
              timePreference: 'any',
              notes: cleanNotes,
              status: 'pending',
              source: 'study',
              parentTaskId: null,
              isContainer: false,
              actualMinutes: null,
              studyBlockType: 'review',
              targetWeek: nextSettings.currentWeek,
            });
          }
        });

        if (newStudyTasks.length > 0) {
          nextTasks = [...nextTasks, ...newStudyTasks];
        }
        summaries.push(action.summary);
        break;
      }
    }
  }

  return {
    ok: true,
    nextSettings,
    nextConstraints,
    nextCourseSlots,
    nextFixedEvents,
    nextTasks,
    nextStudyProfiles,
    summaries,
  };
}

// ============================================================================
// Store Implementation
// ============================================================================

const initialBootstrap = readInitialWebState();

export const useAppStore = create<AppStore>((set, get) => {
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let persistDirty = false;

  const commitPersistNow = () => {
    persistDirty = false;
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    const appState = extractAppState(get());
    void saveAppState(appState).then((res) => {
      if (!res.ok) {
        if (res.quotaExceeded) {
          set({ storageQuotaWarning: res.message });
        }
      } else if (get().storageQuotaWarning) {
        set({ storageQuotaWarning: null });
      }
    });
  };

  const cancelPendingPersist = () => {
    persistDirty = false;
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
  };

  const flushPendingPersist = () => {
    if (persistDirty) {
      commitPersistNow();
    }
  };

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    window.addEventListener('pagehide', flushPendingPersist);
    window.addEventListener('beforeunload', flushPendingPersist);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        flushPendingPersist();
      }
    });
  }

  const persistCurrentAppState = (immediate = false) => {
    // Keep Node/Vitest persistence immediate and deterministic
    if (immediate || typeof window === 'undefined') {
      commitPersistNow();
      return;
    }
    persistDirty = true;
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
    }
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (persistDirty) {
        commitPersistNow();
      }
    }, 180);
  };

  return {
    ...initialBootstrap.appState,
    llmConfig: initialBootstrap.llmConfig,
    hydrated: initialBootstrap.hydrated,
    corruptBackupRaw: initialBootstrap.corruptBackupRaw,
    storageQuotaWarning: null,
    pendingPlan: null,
    pendingAiPlan: null,

    // ------------------------------------------------------------------------
    // Hydration & Alerts
    // ------------------------------------------------------------------------
    hydrateFromStorage: async () => {
      const [stateResult, loadedLlm] = await Promise.all([
        loadAppState(),
        loadLlmConfig(),
      ]);

      if (stateResult.status === 'ok') {
        set({
          ...stateResult.state,
          llmConfig: loadedLlm,
          corruptBackupRaw: null,
          hydrated: true,
        });
      } else if (stateResult.status === 'corrupt') {
        set({
          ...createEmptyAppState(),
          llmConfig: loadedLlm,
          corruptBackupRaw: stateResult.raw,
          hydrated: true,
        });
      } else {
        set({
          ...createEmptyAppState(),
          llmConfig: loadedLlm,
          corruptBackupRaw: null,
          hydrated: true,
        });
      }
    },

    dismissCorruptBackupNotice: () => set({ corruptBackupRaw: null }),
    dismissStorageQuotaWarning: () => set({ storageQuotaWarning: null }),
    setPendingAiPlan: (pending) => set({ pendingAiPlan: pending }),
    clearPendingAiPlan: () => set({ pendingAiPlan: null }),

    // ------------------------------------------------------------------------
    // Snapshots & Undo (FR-312, Q5)
    // ------------------------------------------------------------------------
    undoLastSnapshot: () => {
      const state = get();
      if (state.snapshots.length === 0) {
        return { ok: false, error: '没有可撤销的历史快照' };
      }

      const last = state.snapshots[state.snapshots.length - 1];
      const restored = deepClone(last.state);
      const remainingSnapshots = state.snapshots.slice(0, -1);

      set({
        ...(restored.settings ? { settings: restored.settings } : {}),
        blocks: restored.blocks,
        tasks: restored.tasks,
        constraints: restored.constraints,
        fixedEvents: restored.fixedEvents,
        studyProfiles: restored.studyProfiles,
        courseSlots: restored.courseSlots,
        snapshots: remainingSnapshots,
        pendingPlan: null,
        pendingAiPlan: null,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'snapshot',
            last.id,
            'undo',
            `撤销操作：${last.triggerAction}`,
            `恢复至 ${last.createdAt} 前的状态`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true, triggerAction: last.triggerAction };
    },

    restoreInitialSnapshot: () => {
      const state = get();
      if (state.snapshots.length === 0) {
        return { ok: false, error: '没有可恢复的初始快照' };
      }

      const earliest = state.snapshots[0];
      const restored = deepClone(earliest.state);

      set({
        ...(restored.settings ? { settings: restored.settings } : {}),
        blocks: restored.blocks,
        tasks: restored.tasks,
        constraints: restored.constraints,
        fixedEvents: restored.fixedEvents,
        studyProfiles: restored.studyProfiles,
        courseSlots: restored.courseSlots,
        snapshots: [],
        pendingPlan: null,
        pendingAiPlan: null,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'snapshot',
            earliest.id,
            'undo',
            '恢复初始快照',
            `恢复至最早快照 (${earliest.createdAt})`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true };
    },

    // ------------------------------------------------------------------------
    // M1: Settings, Import, Courses, Slots, FixedEvents
    // ------------------------------------------------------------------------
    updateSettings: (patch) => {
      const state = get();
      const nextSettings: Settings = {
        ...state.settings,
        ...patch,
      };
      set({
        settings: nextSettings,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'settings',
            'settings',
            'update',
            `开学=${state.settings.termStartDate}, 第${state.settings.currentWeek}周`,
            `开学=${nextSettings.termStartDate}, 第${nextSettings.currentWeek}周`
          )
        ),
      });
      persistCurrentAppState();
    },

    importParsedSchedule: (draftSlots, draftFixedEvents, mode) => {
      const state = get();
      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        mode === 'overwrite' ? '导入课表（覆盖）' : '导入课表（追加）'
      );

      const existingCourseByName = new Map<string, Course>();
      for (const course of state.courses) {
        existingCourseByName.set(course.name.trim(), course);
      }

      const courseMapByName = new Map<string, Course>();
      if (mode === 'append') {
        for (const course of state.courses) {
          courseMapByName.set(course.name.trim(), { ...course });
        }
      }

      let colorCursor = courseMapByName.size;
      const newSlots: CourseSlot[] =
        mode === 'append' ? state.courseSlots.map((s) => ({ ...s })) : [];

      for (const draft of draftSlots) {
        const cleanName = draft.courseName.trim();
        if (!cleanName) continue;

        let course = courseMapByName.get(cleanName);
        if (!course) {
          // Reuse existing course ID & studyProfileId when overwriting with same course name
          const prior = existingCourseByName.get(cleanName);
          course = prior
            ? { ...prior }
            : {
                id: nextId('course'),
                name: cleanName,
                color:
                  COURSE_COLOR_PALETTE[
                    colorCursor % COURSE_COLOR_PALETTE.length
                  ],
                weeklyHours: 0,
                studyProfileId: null,
              };
          colorCursor += 1;
          courseMapByName.set(cleanName, course);
        }

        const slot: CourseSlot = {
          id: nextId('slot'),
          courseId: course.id,
          dayOfWeek: draft.dayOfWeek,
          startPeriod: draft.startPeriod,
          endPeriod: draft.endPeriod,
          weeks: [...new Set(draft.weeks)].sort((a, b) => a - b),
          teacher: draft.teacher ?? '',
          location: draft.location ?? '',
        };

        const duplicate = newSlots.some(
          (s) =>
            s.courseId === slot.courseId &&
            s.dayOfWeek === slot.dayOfWeek &&
            s.startPeriod === slot.startPeriod &&
            s.endPeriod === slot.endPeriod &&
            s.weeks.join(',') === slot.weeks.join(',')
        );
        if (!duplicate) {
          newSlots.push(slot);
        }
      }

      const nextCourses = Array.from(courseMapByName.values()).map((course) => {
        const computed = computeCourseWeeklyHours(course.id, newSlots);
        return {
          ...course,
          weeklyHours: computed > 0 ? computed : course.weeklyHours,
        };
      });

      const importedEvents: FixedEvent[] = draftFixedEvents.map((ev) => ({
        id: nextId('fe'),
        title: ev.title,
        type: ev.type,
        startTime: ev.startTime,
        endTime: ev.endTime,
        allDay: ev.allDay,
        source: 'manual',
        courseId: null,
      }));

      const nextFixedEvents =
        mode === 'overwrite'
          ? [
              ...state.fixedEvents.filter((fe) => fe.source !== 'system'),
              ...importedEvents,
            ]
          : [...state.fixedEvents, ...importedEvents];

      set({
        courses: nextCourses,
        courseSlots: newSlots,
        fixedEvents: nextFixedEvents,
        snapshots: nextSnapshots,
        pendingPlan: null,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'courseSlot',
            mode,
            'import',
            `原 ${state.courseSlots.length} 条课程时段`,
            `${mode === 'overwrite' ? '覆盖' : '追加'}导入 ${draftSlots.length} 条时段，现共 ${newSlots.length} 条`
          )
        ),
      });
      persistCurrentAppState();
    },

    addCourse: (input) => {
      const state = get();
      const course: Course = {
        id: input.id ?? nextId('course'),
        name: input.name.trim(),
        color:
          input.color ??
          COURSE_COLOR_PALETTE[
            state.courses.length % COURSE_COLOR_PALETTE.length
          ],
        weeklyHours: input.weeklyHours ?? 0,
        studyProfileId: null,
      };
      set({
        courses: [...state.courses, course],
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('course', course.id, 'create', '', course.name)
        ),
      });
      persistCurrentAppState();
      return course;
    },

    updateCourse: (courseId, patch) => {
      const state = get();
      const existing = state.courses.find((c) => c.id === courseId);
      if (!existing) return;
      const nextCourses = state.courses.map((c) =>
        c.id === courseId ? { ...c, ...patch } : c
      );
      set({
        courses: nextCourses,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'course',
            courseId,
            'update',
            existing.name,
            patch.name ?? existing.name
          )
        ),
      });
      persistCurrentAppState();
    },

    mergeCourses: (sourceCourseId, targetCourseId) => {
      if (sourceCourseId === targetCourseId) {
        return { ok: false, error: '不能将课程合并到自身' };
      }
      const state = get();
      const source = state.courses.find((c) => c.id === sourceCourseId);
      const target = state.courses.find((c) => c.id === targetCourseId);
      if (!source || !target) {
        return { ok: false, error: '待合并的课程不存在' };
      }

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `合并课程「${source.name}」→「${target.name}」`
      );
      const nextSlots = state.courseSlots.map((slot) =>
        slot.courseId === sourceCourseId
          ? { ...slot, courseId: targetCourseId }
          : slot
      );
      const nextTasks = state.tasks.map((task) =>
        task.courseId === sourceCourseId
          ? { ...task, courseId: targetCourseId }
          : task
      );
      const nextFixedEvents = state.fixedEvents.map((ev) =>
        ev.courseId === sourceCourseId
          ? { ...ev, courseId: targetCourseId }
          : ev
      );

      const nextProfiles = { ...state.studyProfiles };
      if (!nextProfiles[targetCourseId] && nextProfiles[sourceCourseId]) {
        nextProfiles[targetCourseId] = {
          ...nextProfiles[sourceCourseId],
          courseId: targetCourseId,
        };
      }
      delete nextProfiles[sourceCourseId];

      const mergedWeeklyHours = computeCourseWeeklyHours(
        targetCourseId,
        nextSlots
      );
      const nextCourses = state.courses
        .filter((c) => c.id !== sourceCourseId)
        .map((c) =>
          c.id === targetCourseId
            ? {
                ...c,
                weeklyHours: mergedWeeklyHours || c.weeklyHours,
                studyProfileId: nextProfiles[targetCourseId]
                  ? targetCourseId
                  : c.studyProfileId ?? null,
              }
            : c
        );

      set({
        courses: nextCourses,
        courseSlots: nextSlots,
        tasks: nextTasks,
        fixedEvents: nextFixedEvents,
        studyProfiles: nextProfiles,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'course',
            targetCourseId,
            'update',
            `合并前：${source.name} + ${target.name}`,
            `合并后：${target.name}`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true };
    },

    deleteCourse: (courseId) => {
      const state = get();
      const target = state.courses.find((c) => c.id === courseId);
      if (!target) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `删除课程「${target.name}」`
      );
      const nextProfiles = { ...state.studyProfiles };
      delete nextProfiles[courseId];

      set({
        courses: state.courses.filter((c) => c.id !== courseId),
        courseSlots: state.courseSlots.filter((s) => s.courseId !== courseId),
        tasks: state.tasks.map((t) =>
          t.courseId === courseId ? { ...t, courseId: null } : t
        ),
        fixedEvents: state.fixedEvents.map((fe) =>
          fe.courseId === courseId ? { ...fe, courseId: null } : fe
        ),
        studyProfiles: nextProfiles,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('course', courseId, 'delete', target.name, '')
        ),
      });
      persistCurrentAppState();
    },

    addCourseSlot: (input) => {
      const state = get();
      const slot: CourseSlot = {
        ...input,
        id: input.id ?? nextId('slot'),
        weeks: [...new Set(input.weeks)].sort((a, b) => a - b),
      };
      const nextSlots = [...state.courseSlots, slot];
      const nextCourses = state.courses.map((c) =>
        c.id === slot.courseId
          ? { ...c, weeklyHours: computeCourseWeeklyHours(c.id, nextSlots) }
          : c
      );
      set({
        courseSlots: nextSlots,
        courses: nextCourses,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'courseSlot',
            slot.id,
            'create',
            '',
            `周${slot.dayOfWeek} 第${slot.startPeriod}-${slot.endPeriod}节`
          )
        ),
      });
      persistCurrentAppState();
      return slot;
    },

    updateCourseSlot: (slotId, patch) => {
      const state = get();
      const existing = state.courseSlots.find((s) => s.id === slotId);
      if (!existing) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        '修改课程时段'
      );
      const nextSlots = state.courseSlots.map((s) =>
        s.id === slotId
          ? {
              ...s,
              ...patch,
              weeks: patch.weeks
                ? [...new Set(patch.weeks)].sort((a, b) => a - b)
                : s.weeks,
            }
          : s
      );
      const nextCourses = state.courses.map((c) =>
        c.id === existing.courseId || c.id === patch.courseId
          ? { ...c, weeklyHours: computeCourseWeeklyHours(c.id, nextSlots) }
          : c
      );

      set({
        courseSlots: nextSlots,
        courses: nextCourses,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'courseSlot',
            slotId,
            'update',
            `周${existing.dayOfWeek} 第${existing.startPeriod}-${existing.endPeriod}节`,
            '已更新课程时段'
          )
        ),
      });
      persistCurrentAppState();
    },

    deleteCourseSlot: (slotId) => {
      const state = get();
      const existing = state.courseSlots.find((s) => s.id === slotId);
      if (!existing) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        '删除课程时段'
      );
      const nextSlots = state.courseSlots.filter((s) => s.id !== slotId);
      const nextCourses = state.courses.map((c) =>
        c.id === existing.courseId
          ? { ...c, weeklyHours: computeCourseWeeklyHours(c.id, nextSlots) }
          : c
      );

      set({
        courseSlots: nextSlots,
        courses: nextCourses,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'courseSlot',
            slotId,
            'delete',
            `周${existing.dayOfWeek} 第${existing.startPeriod}-${existing.endPeriod}节`,
            ''
          )
        ),
      });
      persistCurrentAppState();
    },

    cancelCourseSlotForWeek: (slotId, week) => {
      const state = get();
      const existing = state.courseSlots.find((s) => s.id === slotId);
      if (!existing) {
        return { ok: false, error: '未找到指定课程时段' };
      }
      if (!existing.weeks.includes(week)) {
        return { ok: false, error: `该课程时段在第 ${week} 周原本无课` };
      }

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `第 ${week} 周停课释放空档`
      );
      const remainingWeeks = existing.weeks.filter((w) => w !== week);
      const nextSlots =
        remainingWeeks.length > 0
          ? state.courseSlots.map((s) =>
              s.id === slotId ? { ...s, weeks: remainingWeeks } : s
            )
          : state.courseSlots.filter((s) => s.id !== slotId);

      set({
        courseSlots: nextSlots,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'courseSlot',
            slotId,
            'update',
            `含第 ${week} 周`,
            `已移除第 ${week} 周（停课释放空档）`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true };
    },

    addFixedEvent: (input) => {
      const state = get();
      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `新增固定事件「${input.title}」`
      );
      const event: FixedEvent = {
        ...input,
        id: input.id ?? nextId('fe'),
      };
      set({
        fixedEvents: [...state.fixedEvents, event],
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('fixedEvent', event.id, 'create', '', event.title)
        ),
      });
      persistCurrentAppState();
      return event;
    },

    updateFixedEvent: (eventId, patch) => {
      const state = get();
      const existing = state.fixedEvents.find((fe) => fe.id === eventId);
      if (!existing) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `更新固定事件「${existing.title}」`
      );
      set({
        fixedEvents: state.fixedEvents.map((fe) =>
          fe.id === eventId ? { ...fe, ...patch } : fe
        ),
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'fixedEvent',
            eventId,
            'update',
            existing.title,
            patch.title ?? existing.title
          )
        ),
      });
      persistCurrentAppState();
    },

    deleteFixedEvent: (eventId) => {
      const state = get();
      const existing = state.fixedEvents.find((fe) => fe.id === eventId);
      if (!existing) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `删除固定事件「${existing.title}」`
      );
      set({
        fixedEvents: state.fixedEvents.filter((fe) => fe.id !== eventId),
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('fixedEvent', eventId, 'delete', existing.title, '')
        ),
      });
      persistCurrentAppState();
    },

    findConflictsForState: (override, now) => {
      const state = get();
      const params = {
        blocks: override?.blocks ?? state.blocks,
        tasks: override?.tasks ?? state.tasks,
        courses: state.courses,
        courseSlots: override?.courseSlots ?? state.courseSlots,
        fixedEvents: override?.fixedEvents ?? state.fixedEvents,
        settings: state.settings,
        constraints: override?.constraints ?? state.constraints,
        now,
      };
      return {
        conflictingBlockIds: findConflictingBlockIds(params),
        lockedConflictingBlockIds: findLockedConflictingBlockIds(params),
      };
    },

    // ------------------------------------------------------------------------
    // M2: Tasks
    // ------------------------------------------------------------------------
    addTask: (input) => {
      const state = get();
      const task: Task = {
        id: input.id ?? nextId('task'),
        title: input.title.trim(),
        courseId: input.courseId ?? null,
        deadline: input.deadline ?? null,
        estimatedMinutes: Math.max(1, Math.round(input.estimatedMinutes)),
        splittable: input.splittable,
        priority: input.priority,
        timePreference: input.timePreference,
        notes: input.notes ?? '',
        status: input.status ?? 'pending',
        source: input.source ?? 'manual',
        parentTaskId: input.parentTaskId ?? null,
        isContainer: input.isContainer ?? false,
        actualMinutes: input.actualMinutes ?? null,
        studyBlockType: input.studyBlockType ?? null,
        targetWeek: input.targetWeek ?? null,
      };
      set({
        tasks: [...state.tasks, task],
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('task', task.id, 'create', '', task.title)
        ),
      });
      persistCurrentAppState();
      return task;
    },

    updateTask: (taskId, patch) => {
      const state = get();
      const existing = state.tasks.find((t) => t.id === taskId);
      if (!existing) return;

      set({
        tasks: state.tasks.map((t) =>
          t.id === taskId ? { ...t, ...patch } : t
        ),
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'task',
            taskId,
            'update',
            existing.title,
            patch.title ?? existing.title
          )
        ),
      });
      persistCurrentAppState();
    },

    deleteTask: (taskId) => {
      const state = get();
      const existing = state.tasks.find((t) => t.id === taskId);
      if (!existing) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `删除任务「${existing.title}」`
      );
      const idsToDelete = new Set<string>([taskId]);
      if (existing.isContainer) {
        for (const t of state.tasks) {
          if (t.parentTaskId === taskId) {
            idsToDelete.add(t.id);
          }
        }
      }

      const remainingBlocks = state.blocks.filter(
        (b) => !idsToDelete.has(b.taskId)
      );
      const remainingTasks = syncTasksWithBlocks(
        state.tasks.filter((t) => !idsToDelete.has(t.id)),
        remainingBlocks
      );

      set({
        tasks: remainingTasks,
        blocks: remainingBlocks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('task', taskId, 'delete', existing.title, '')
        ),
      });
      persistCurrentAppState();
    },

    applyAiSplit: (parentTaskId, items) => {
      const state = get();
      const parent = state.tasks.find((t) => t.id === parentTaskId);
      if (!parent) {
        return { ok: false, error: '未找到要拆解的原任务' };
      }
      if (!items || items.length === 0) {
        return { ok: false, error: '拆解子任务列表不能为空' };
      }

      const sumMinutes = items.reduce(
        (sum, item) => sum + Math.round(item.estimatedMinutes),
        0
      );
      if (sumMinutes !== Math.round(parent.estimatedMinutes)) {
        return {
          ok: false,
          error: `子任务耗时之和（${sumMinutes} 分钟）必须等于原任务预计耗时（${parent.estimatedMinutes} 分钟）`,
        };
      }

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `AI 拆解任务「${parent.title}」`
      );

      const childTasks: Task[] = items.map((item) => ({
        id: nextId('task'),
        title: item.title.trim(),
        courseId: parent.courseId ?? null,
        deadline: parent.deadline ?? null,
        estimatedMinutes: Math.round(item.estimatedMinutes),
        splittable: false,
        priority: parent.priority,
        timePreference: parent.timePreference,
        notes: item.notes ?? '',
        status: 'pending',
        source: 'ai_split',
        parentTaskId: parent.id,
        isContainer: false,
        actualMinutes: null,
        studyBlockType: parent.studyBlockType ?? null,
        targetWeek: parent.targetWeek ?? null,
      }));

      // Remove uncompleted blocks of the parent task since children will be scheduled instead
      const nextBlocks = state.blocks.filter(
        (b) => !(b.taskId === parentTaskId && b.status !== 'completed')
      );

      const nextTasks = state.tasks.map((t) =>
        t.id === parentTaskId
          ? { ...t, isContainer: true, splittable: false }
          : t
      );

      set({
        tasks: [...nextTasks, ...childTasks],
        blocks: nextBlocks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'task',
            parentTaskId,
            'update',
            `${parent.title} (${parent.estimatedMinutes}m)`,
            `拆解为 ${childTasks.length} 个子块`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true, childTasks };
    },

    refreshOverdueTasks: (now = new Date()) => {
      const state = get();
      const nowMs = now.getTime();
      let changedCount = 0;

      const nextTasks = state.tasks.map((task) => {
        if (
          task.isContainer ||
          !task.deadline ||
          task.status === 'completed' ||
          task.status === 'abandoned' ||
          task.status === 'overdue'
        ) {
          return task;
        }
        try {
          if (parseLocalDateTime(task.deadline).getTime() < nowMs) {
            changedCount += 1;
            return { ...task, status: 'overdue' as const };
          }
        } catch {
          // ignore malformed deadline
        }
        return task;
      });

      if (changedCount > 0) {
        set({ tasks: syncTasksWithBlocks(nextTasks, state.blocks) });
        persistCurrentAppState();
      }
      return changedCount;
    },

    postponeOverdueTask: (taskId, extraDays) => {
      const state = get();
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) {
        return { ok: false, error: '未找到指定任务' };
      }
      const days = Math.max(1, Math.round(extraDays));
      const base = task.deadline
        ? parseLocalDateTime(task.deadline)
        : combineDateAndTime(new Date(), '23:59');
      const nextDeadline = formatLocalDateTime(addDays(base, days));

      const nextTasks = state.tasks.map((t) =>
        t.id === taskId
          ? { ...t, deadline: nextDeadline, status: 'pending' as const }
          : t
      );

      set({
        tasks: syncTasksWithBlocks(nextTasks, state.blocks),
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'task',
            taskId,
            'update',
            `截止 ${task.deadline ?? '无'}`,
            `顺延 ${days} 天至 ${nextDeadline}`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true };
    },

    abandonTask: (taskId) => {
      const state = get();
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `放弃任务「${task.title}」`
      );
      const nextBlocks = state.blocks.filter(
        (b) => !(b.taskId === taskId && b.status !== 'completed')
      );
      const nextTasks = state.tasks.map((t) =>
        t.id === taskId ? { ...t, status: 'abandoned' as const } : t
      );

      set({
        tasks: syncTasksWithBlocks(nextTasks, nextBlocks),
        blocks: nextBlocks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('task', taskId, 'update', task.status, 'abandoned')
        ),
      });
      persistCurrentAppState();
    },

    // ------------------------------------------------------------------------
    // M3 & M5: Scheduling, Draft Confirmation, Local Reschedule, Manual Edit
    // ------------------------------------------------------------------------
    generatePlan: (now = new Date()) => {
      const state = get();
      const result = solveSchedule({
        tasks: state.tasks,
        existingBlocks: state.blocks,
        courses: state.courses,
        courseSlots: state.courseSlots,
        fixedEvents: state.fixedEvents,
        studyProfiles: state.studyProfiles,
        settings: state.settings,
        constraints: state.constraints,
        now,
      });

      set({
        pendingPlan: {
          blocks: result.blocks,
          infeasible: result.infeasible,
          triggerAction: '生成排程方案',
          validation: result.validation,
        },
      });
      return result;
    },

    confirmPendingPlan: (now = new Date()) => {
      const state = get();
      const pending = state.pendingPlan;
      if (!pending) {
        return { ok: false, error: '当前没有待确认的方案' };
      }

      const mutations = pending.previewMutations ?? {};
      const nextSettings = mutations.settings ?? state.settings;
      const nextConstraints = mutations.constraints ?? state.constraints;
      const nextFixedEvents = mutations.fixedEvents ?? state.fixedEvents;
      const nextCourseSlots = mutations.courseSlots ?? state.courseSlots;
      const nextStudyProfiles = mutations.studyProfiles ?? state.studyProfiles;
      const baseTasks = mutations.tasks ?? state.tasks;

      // Promote draft blocks to confirmed while preserving locked & completed
      const committedBlocks: Block[] = pending.blocks.map((block) =>
        block.status === 'draft' || block.status === 'needs_review'
          ? { ...block, status: 'confirmed' as const }
          : { ...block }
      );

      // NFR-6: Independent post-check before writing; refuse commit if any hard constraint is violated
      const validation = validateSchedule({
        blocks: committedBlocks,
        tasks: baseTasks,
        courses: state.courses,
        courseSlots: nextCourseSlots,
        fixedEvents: nextFixedEvents,
        settings: nextSettings,
        constraints: nextConstraints,
        now,
        checkPastForDraftsOnly: true,
      });

      if (!validation.valid) {
        return {
          ok: false,
          error: `方案未通过硬约束校验（${validation.violations.length} 项冲突）：${validation.violations[0]?.message ?? ''}`,
          validation,
        };
      }

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        pending.triggerAction
      );
      const syncedTasks = syncTasksWithBlocks(baseTasks, committedBlocks);

      set({
        settings: nextSettings,
        blocks: committedBlocks,
        tasks: syncedTasks,
        constraints: nextConstraints,
        fixedEvents: nextFixedEvents,
        courseSlots: nextCourseSlots,
        studyProfiles: nextStudyProfiles,
        snapshots: nextSnapshots,
        pendingPlan: null,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'block',
            'plan',
            'confirm',
            `原 ${state.blocks.length} 个排程块`,
            `${pending.triggerAction}：确认生效 ${committedBlocks.length} 个排程块`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true, validation };
    },

    discardPendingPlan: () => set({ pendingPlan: null }),

    previewLocalReschedule: (
      triggerAction,
      nextPartialState,
      now = new Date(),
      mutationSummary
    ) => {
      const state = get();
      const targetSettings = nextPartialState?.settings ?? state.settings;
      const targetBlocks = nextPartialState?.blocks ?? state.blocks;
      const targetTasks = nextPartialState?.tasks ?? state.tasks;
      const targetCourseSlots =
        nextPartialState?.courseSlots ?? state.courseSlots;
      const targetFixedEvents =
        nextPartialState?.fixedEvents ?? state.fixedEvents;
      const targetConstraints =
        nextPartialState?.constraints ?? state.constraints;
      const targetStudyProfiles =
        nextPartialState?.studyProfiles ?? state.studyProfiles;

      const output = localReschedule({
        blocks: targetBlocks,
        tasks: targetTasks,
        courses: state.courses,
        courseSlots: targetCourseSlots,
        fixedEvents: targetFixedEvents,
        studyProfiles: targetStudyProfiles,
        settings: targetSettings,
        constraints: targetConstraints,
        now,
      });

      set({
        pendingPlan: {
          blocks: output.result.blocks,
          infeasible: output.result.infeasible,
          diff: output.diff,
          triggerAction,
          previewMutations: nextPartialState,
          validation: output.result.validation,
          mutationSummary,
        },
      });
      return output;
    },

    previewFullWeekReschedule: (weekStartDate, now = new Date()) => {
      const state = get();
      const output = fullWeekReschedule({
        blocks: state.blocks,
        tasks: state.tasks,
        courses: state.courses,
        courseSlots: state.courseSlots,
        fixedEvents: state.fixedEvents,
        studyProfiles: state.studyProfiles,
        settings: state.settings,
        constraints: state.constraints,
        weekStartDate,
        now,
      });

      set({
        pendingPlan: {
          blocks: output.result.blocks,
          infeasible: output.result.infeasible,
          diff: output.diff,
          triggerAction: '整周重排',
          validation: output.result.validation,
        },
      });
      return output;
    },

    moveOrResizeBlock: (blockId, newStart, newEnd, now = new Date()) => {
      const state = get();
      const target = state.blocks.find((b) => b.id === blockId);
      if (!target) {
        return { ok: false, error: '未找到要修改的排程块' };
      }

      const validation = validateSingleBlockMove({
        blockId,
        newStart,
        newEnd,
        blocks: state.blocks,
        tasks: state.tasks,
        courses: state.courses,
        courseSlots: state.courseSlots,
        fixedEvents: state.fixedEvents,
        settings: state.settings,
        constraints: state.constraints,
        now,
      });

      if (!validation.valid) {
        return {
          ok: false,
          error:
            validation.violations[0]?.message ?? '目标位置不满足硬约束，无法放下',
          validation,
        };
      }

      const oldDuration = Math.round(
        minutesBetween(target.startTime, target.endTime)
      );
      const newDuration = Math.round(minutesBetween(newStart, newEnd));
      const isResize = newDuration !== oldDuration;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        isResize ? '调整排程块时长' : '拖动排程块'
      );

      // Q12: Dragged/moved block automatically becomes locked with userMoved = true
      const nextBlocks = state.blocks.map((b) =>
        b.id === blockId
          ? {
              ...b,
              startTime: newStart,
              endTime: newEnd,
              status:
                b.status === 'completed'
                  ? ('completed' as const)
                  : ('locked' as const),
              userMoved: true,
            }
          : b
      );

      // Keep task estimatedMinutes consistent when user resizes a block
      const nextTasks = isResize
        ? state.tasks.map((t) =>
            t.id === target.taskId
              ? {
                  ...t,
                  estimatedMinutes: Math.max(
                    15,
                    t.estimatedMinutes + (newDuration - oldDuration)
                  ),
                }
              : t
          )
        : state.tasks;

      set({
        blocks: nextBlocks,
        tasks: syncTasksWithBlocks(nextTasks, nextBlocks),
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'block',
            blockId,
            isResize ? 'resize' : 'move',
            `${target.startTime} ~ ${target.endTime}`,
            `${newStart} ~ ${newEnd} (已锁定)`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true, validation };
    },

    toggleLockBlock: (blockId) => {
      const state = get();
      const target = state.blocks.find((b) => b.id === blockId);
      if (!target || target.status === 'completed') return;

      const nextStatus =
        target.status === 'locked'
          ? ('confirmed' as const)
          : ('locked' as const);

      set({
        blocks: state.blocks.map((b) =>
          b.id === blockId ? { ...b, status: nextStatus } : b
        ),
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'block',
            blockId,
            nextStatus === 'locked' ? 'lock' : 'unlock',
            target.status,
            nextStatus
          )
        ),
      });
      persistCurrentAppState();
    },

    completeBlock: (blockId, actualMinutes) => {
      const state = get();
      const target = state.blocks.find((b) => b.id === blockId);
      if (!target) return;

      const recordedMinutes =
        actualMinutes != null && Number.isFinite(actualMinutes) && actualMinutes > 0
          ? Math.round(actualMinutes)
          : Math.max(1, Math.round(minutesBetween(target.startTime, target.endTime)));

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        '打卡完成排程块'
      );
      const nextBlocks = state.blocks.map((b) =>
        b.id === blockId
          ? {
              ...b,
              status: 'completed' as const,
              actualMinutes: recordedMinutes,
            }
          : b
      );
      const nextTasks = syncTasksWithBlocks(state.tasks, nextBlocks);

      set({
        blocks: nextBlocks,
        tasks: nextTasks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'block',
            blockId,
            'complete',
            target.status,
            `completed (${recordedMinutes}m)`
          )
        ),
      });
      persistCurrentAppState();
    },

    uncompleteBlock: (blockId) => {
      const state = get();
      const target = state.blocks.find((b) => b.id === blockId);
      if (!target || target.status !== 'completed') return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        '取消排程块完成状态'
      );
      const nextBlocks = state.blocks.map((b) =>
        b.id === blockId
          ? { ...b, status: 'confirmed' as const, actualMinutes: null }
          : b
      );
      const nextTasks = syncTasksWithBlocks(state.tasks, nextBlocks);

      set({
        blocks: nextBlocks,
        tasks: nextTasks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('block', blockId, 'uncomplete', 'completed', 'confirmed')
        ),
      });
      persistCurrentAppState();
    },

    deleteBlock: (blockId) => {
      const state = get();
      const target = state.blocks.find((b) => b.id === blockId);
      if (!target) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        '删除排程块'
      );
      const nextBlocks = state.blocks.filter((b) => b.id !== blockId);
      const nextTasks = syncTasksWithBlocks(state.tasks, nextBlocks);

      set({
        blocks: nextBlocks,
        tasks: nextTasks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'block',
            blockId,
            'delete',
            `${target.startTime} ~ ${target.endTime}`,
            ''
          )
        ),
      });
      persistCurrentAppState();
    },

    copyBlockToDate: (blockId, targetDateStr, now = new Date()) => {
      const state = get();
      const original = state.blocks.find((b) => b.id === blockId);
      if (!original) {
        return { ok: false, error: '未找到要复制的排程块' };
      }
      const origTask = state.tasks.find((t) => t.id === original.taskId);
      if (!origTask) {
        return { ok: false, error: '未找到排程块对应的任务' };
      }

      let targetDay: Date;
      try {
        targetDay = parseLocalDate(targetDateStr);
      } catch {
        return { ok: false, error: '目标日期格式无效' };
      }

      const origStart = parseLocalDateTime(original.startTime);
      const origEnd = parseLocalDateTime(original.endTime);
      const duration = Math.round(minutesBetween(origStart, origEnd));

      const startHHmm = `${String(origStart.getHours()).padStart(2, '0')}:${String(origStart.getMinutes()).padStart(2, '0')}`;
      const newStartDate = combineDateAndTime(targetDay, startHHmm);
      const newEndDate = new Date(newStartDate.getTime() + duration * 60_000);
      const newStart = formatLocalDateTime(newStartDate);
      const newEnd = formatLocalDateTime(newEndDate);

      // Clone a dedicated single-block task so copied block never triggers TASK_DURATION_MISMATCH or UNSPLITTABLE_SPLIT
      const copiedTask: Task = {
        ...origTask,
        id: nextId('task'),
        title: origTask.title.endsWith('（副本）')
          ? origTask.title
          : `${origTask.title}（副本）`,
        estimatedMinutes: duration,
        splittable: false,
        status: 'scheduled',
        parentTaskId: null,
        isContainer: false,
        actualMinutes: null,
      };
      const copiedBlock: Block = {
        ...original,
        id: nextId('blk'),
        taskId: copiedTask.id,
        startTime: newStart,
        endTime: newEnd,
        status: 'confirmed',
        userMoved: true,
        actualMinutes: null,
      };

      const candidateBlocks = [...state.blocks, copiedBlock];
      const candidateTasks = [...state.tasks, copiedTask];
      const validation = validateSingleBlockMove({
        blockId: copiedBlock.id,
        newStart,
        newEnd,
        blocks: candidateBlocks,
        tasks: candidateTasks,
        courses: state.courses,
        courseSlots: state.courseSlots,
        fixedEvents: state.fixedEvents,
        settings: state.settings,
        constraints: state.constraints,
        now,
      });

      if (!validation.valid) {
        return {
          ok: false,
          error:
            validation.violations[0]?.message ??
            '目标日期对应时段存在冲突，无法复制',
          validation,
        };
      }

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `复制排程块至 ${targetDateStr}`
      );
      set({
        tasks: candidateTasks,
        blocks: candidateBlocks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'block',
            copiedBlock.id,
            'duplicate',
            `${original.startTime} ~ ${original.endTime}`,
            `${newStart} ~ ${newEnd}`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true, validation, copiedBlock };
    },

    clearDayBlocks: (dateStr) => {
      const state = get();
      const targetBlocks = state.blocks.filter((b) => {
        if (b.status === 'completed') return false;
        try {
          return formatLocalDate(parseLocalDateTime(b.startTime)) === dateStr;
        } catch {
          return false;
        }
      });
      if (targetBlocks.length === 0) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `清空 ${dateStr} 日程块`
      );
      const removeIds = new Set(targetBlocks.map((b) => b.id));
      const nextBlocks = state.blocks.filter((b) => !removeIds.has(b.id));
      const nextTasks = syncTasksWithBlocks(state.tasks, nextBlocks);

      set({
        blocks: nextBlocks,
        tasks: nextTasks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'block',
            dateStr,
            'clear_day',
            `${dateStr} 原有 ${targetBlocks.length} 块`,
            '已清空未完成排程块'
          )
        ),
      });
      persistCurrentAppState();
    },

    markBlocksNeedsReview: (blockIds) => {
      const idSet = new Set(blockIds);
      if (idSet.size === 0) return;
      const state = get();
      set({
        blocks: state.blocks.map((b) =>
          idSet.has(b.id) && b.status !== 'completed'
            ? { ...b, status: 'needs_review' as const }
            : b
        ),
      });
      persistCurrentAppState();
    },

    updateConstraints: (patch) => {
      const state = get();
      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        '修改排程约束'
      );
      const nextConstraints: Constraints = {
        ...state.constraints,
        ...patch,
      };
      set({
        constraints: nextConstraints,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'constraints',
            'constraints',
            'update',
            `每日上限=${state.constraints.maxDailyMinutes}m`,
            `每日上限=${nextConstraints.maxDailyMinutes}m`
          )
        ),
      });
      persistCurrentAppState();
    },

    resetConstraintsToDefault: () => {
      const state = get();
      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        '恢复默认约束'
      );
      set({
        constraints: deepClone(DEFAULT_CONSTRAINTS),
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'constraints',
            'constraints',
            'update',
            `每日上限=${state.constraints.maxDailyMinutes}m`,
            '已恢复默认约束设置'
          )
        ),
      });
      persistCurrentAppState();
    },

    addUnavailableSlot: (slot) => {
      const state = get();
      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `新增不可用时段「${slot.label}」`
      );
      const created: UnavailableSlot = {
        ...slot,
        id: slot.id ?? nextId('unavail'),
      };
      set({
        constraints: {
          ...state.constraints,
          unavailableSlots: [...state.constraints.unavailableSlots, created],
        },
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'constraints',
            created.id,
            'create',
            '',
            `${created.label} ${created.startTime}-${created.endTime}`
          )
        ),
      });
      persistCurrentAppState();
      return created;
    },

    removeUnavailableSlot: (id) => {
      const state = get();
      const existing = state.constraints.unavailableSlots.find(
        (u) => u.id === id
      );
      if (!existing) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `移除不可用时段「${existing.label}」`
      );
      set({
        constraints: {
          ...state.constraints,
          unavailableSlots: state.constraints.unavailableSlots.filter(
            (u) => u.id !== id
          ),
        },
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog('constraints', id, 'delete', existing.label, '')
        ),
      });
      persistCurrentAppState();
    },

    // ------------------------------------------------------------------------
    // M3: AI Semantic Layer
    // ------------------------------------------------------------------------
    aiParseTask: async (text, now) => {
      const state = get();
      const { callLlm, matchReplayResponse } = await loadAiModules();
      return callLlm<ParsedTaskDraft>({
        feature: 'parse_task',
        userInput: text,
        config: state.llmConfig,
        context: {
          courses: state.courses,
          tasks: state.tasks,
          courseSlots: state.courseSlots,
          settings: state.settings,
          now,
        },
        replayResolver: matchReplayResponse,
      });
    },

    aiSplitTask: async (task, now) => {
      const state = get();
      const { callLlm, matchReplayResponse } = await loadAiModules();
      return callLlm<TaskSplitSuggestion>({
        feature: 'split_task',
        userInput: JSON.stringify({
          taskId: task.id,
          title: task.title,
          estimatedMinutes: task.estimatedMinutes,
        }),
        config: state.llmConfig,
        context: {
          courses: state.courses,
          tasks: state.tasks,
          courseSlots: state.courseSlots,
          settings: state.settings,
          now,
        },
        replayResolver: matchReplayResponse,
      });
    },

    requestAiAdjustment: async (userInput, options) => {
      const state = get();
      const { callLlm, matchReplayResponse } = await loadAiModules();
      return callLlm<AdjustmentPlan>({
        feature: 'parse_adjustment',
        userInput,
        config: state.llmConfig,
        context: {
          courses: state.courses,
          tasks: state.tasks,
          courseSlots: state.courseSlots,
          settings: state.settings,
          constraints: state.constraints,
          conversationHistory: options?.history,
          imageDataUrl: options?.imageDataUrl,
          now: options?.now,
        },
        replayResolver: matchReplayResponse,
        signal: options?.signal,
        onStreamEvent: options?.onStreamEvent,
      });
    },

    aiParseAdjustment: (text, now) => {
      return get().requestAiAdjustment(text, { now });
    },

    applyAdjustmentPlan: (plan, options) => {
      const state = get();
      if (!plan.understood || !plan.actions || plan.actions.length === 0) {
        return {
          ok: false,
          error:
            plan.explanation || '无法理解该调整指令，未对当前日程做任何修改',
        };
      }

      const staged = stageUnifiedActions(state, plan.actions, options);
      if (!staged.ok) {
        return { ok: false, error: staged.error };
      }

      const previewMutations: Partial<PlanSnapshotState> = {
        settings: staged.nextSettings,
        constraints: staged.nextConstraints,
        courseSlots: staged.nextCourseSlots,
        fixedEvents: staged.nextFixedEvents,
        tasks: staged.nextTasks,
        studyProfiles: staged.nextStudyProfiles,
      };

      const rescheduleOutput = get().previewLocalReschedule(
        `AI 调整：${plan.rawInput}`,
        previewMutations,
        options?.now,
        staged.summaries
      );

      return { ok: true, rescheduleOutput };
    },

    applyAdjustmentActions: (actions, rawInput, options) => {
      const state = get();
      if (!Array.isArray(actions) || actions.length === 0) {
        return {
          ok: false,
          error: '未选择任何变更项，当前日程保持不变',
        };
      }

      const now = options?.now ?? new Date();
      const staged = stageUnifiedActions(state, actions, options);
      if (!staged.ok) {
        return { ok: false, error: staged.error };
      }

      // Atomicity guarantee: push EXACTLY ONE full snapshot before committing all mutations
      const labelSource = rawInput.trim() || `${actions.length} 项变更`;
      const triggerLabel = `AI 复合变更：${labelSource.slice(0, 48)}`;
      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        triggerLabel
      );

      const syncedTasks = syncTasksWithBlocks(staged.nextTasks, state.blocks);

      set({
        settings: staged.nextSettings,
        constraints: staged.nextConstraints,
        courseSlots: staged.nextCourseSlots,
        fixedEvents: staged.nextFixedEvents,
        tasks: syncedTasks,
        studyProfiles: staged.nextStudyProfiles,
        snapshots: nextSnapshots,
        pendingAiPlan: null,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'snapshot',
            nextSnapshots[nextSnapshots.length - 1]?.id ?? 'compound',
            'update',
            `执行 ${actions.length} 项复合变更`,
            staged.summaries.join('；').slice(0, 240)
          )
        ),
      });
      persistCurrentAppState();

      // Compute conflicts & deterministic local reschedule preview on top of committed state
      const conflictCheckParams = {
        blocks: state.blocks,
        tasks: syncedTasks,
        courses: state.courses,
        courseSlots: staged.nextCourseSlots,
        fixedEvents: staged.nextFixedEvents,
        settings: staged.nextSettings,
        constraints: staged.nextConstraints,
        now,
      };
      const conflictingBlockIds = findConflictingBlockIds(conflictCheckParams);
      const lockedConflictingBlockIds =
        findLockedConflictingBlockIds(conflictCheckParams);

      const rescheduleOutput = localReschedule({
        blocks: state.blocks,
        tasks: syncedTasks,
        courses: state.courses,
        courseSlots: staged.nextCourseSlots,
        fixedEvents: staged.nextFixedEvents,
        studyProfiles: staged.nextStudyProfiles,
        settings: staged.nextSettings,
        constraints: staged.nextConstraints,
        now,
      });

      const hasScheduleImpact =
        conflictingBlockIds.length > 0 ||
        rescheduleOutput.diff.moved.length > 0 ||
        rescheduleOutput.diff.added.length > 0 ||
        rescheduleOutput.diff.removed.length > 0 ||
        rescheduleOutput.result.infeasible.length > 0;

      if (options?.autoPreviewReschedule !== false && hasScheduleImpact) {
        set({
          pendingPlan: {
            blocks: rescheduleOutput.result.blocks,
            infeasible: rescheduleOutput.result.infeasible,
            diff: rescheduleOutput.diff,
            triggerAction: `${triggerLabel}（局部重排）`,
            validation: rescheduleOutput.result.validation,
            mutationSummary: staged.summaries,
          },
        });
      } else if (
        options?.autoScheduleNewTasks &&
        actions.some((a) => a.type === 'create_task')
      ) {
        get().generatePlan(now);
      }

      return {
        ok: true,
        appliedCount: actions.length,
        summaries: staged.summaries,
        conflictingBlockIds,
        lockedConflictingBlockIds,
        rescheduleOutput,
      };
    },

    // ------------------------------------------------------------------------
    // M4: Macro Study Planning
    // ------------------------------------------------------------------------
    upsertStudyProfile: (courseId, patch) => {
      const state = get();
      const course = state.courses.find((c) => c.id === courseId);
      const existing = state.studyProfiles[courseId];

      const defaultTarget = course
        ? getSuggestedTargetMinutes(course, state.courseSlots, state.settings)
        : 20 * 60;

      const nextProfile: StudyProfile = {
        courseId,
        examDate: existing?.examDate ?? null,
        targetMinutes: existing?.targetMinutes ?? defaultTarget,
        familiarity: existing?.familiarity ?? 'normal',
        maxWeeklyBlocks: existing?.maxWeeklyBlocks ?? 4,
        enabled: existing?.enabled ?? true,
        weeksBeforeExam: existing?.weeksBeforeExam ?? 4,
        ...patch,
      };

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `更新学习档案「${course?.name ?? courseId}」`
      );

      set({
        studyProfiles: {
          ...state.studyProfiles,
          [courseId]: nextProfile,
        },
        courses: state.courses.map((c) =>
          c.id === courseId ? { ...c, studyProfileId: courseId } : c
        ),
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'studyProfile',
            courseId,
            existing ? 'update' : 'create',
            existing ? `目标=${existing.targetMinutes}m` : '未建档',
            `目标=${nextProfile.targetMinutes}m, 熟悉度=${nextProfile.familiarity}, 考试=${nextProfile.examDate ?? '无'}`
          )
        ),
      });
      persistCurrentAppState();
      return nextProfile;
    },

    previewStudyTasks: (courseId, now = new Date()) => {
      const state = get();
      const course = state.courses.find((c) => c.id === courseId);
      const profile = state.studyProfiles[courseId];
      if (!course || !profile) {
        return { tasksToCreate: [], taskIdsToReplace: [], remainingMinutes: 0 };
      }

      const investedMinutes = computeInvestedMinutes(
        courseId,
        state.tasks,
        state.blocks
      );
      const remainingMinutes = computeRemainingMinutes(
        profile,
        investedMinutes
      );

      const generated = generateStudyTasksForCourse({
        course,
        profile,
        remainingMinutes,
        existingTasks: state.tasks,
        constraints: state.constraints,
        settings: state.settings,
        now,
      });

      return {
        ...generated,
        remainingMinutes,
      };
    },

    confirmStudyTasks: (courseId, tasksToCreate, taskIdsToReplace) => {
      const state = get();
      const course = state.courses.find((c) => c.id === courseId);
      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `生成学习计划「${course?.name ?? courseId}」`
      );

      const replaceSet = new Set(taskIdsToReplace);
      const keptTasks = state.tasks.filter((t) => !replaceSet.has(t.id));
      const keptBlocks = state.blocks.filter(
        (b) => !(replaceSet.has(b.taskId) && b.status !== 'completed')
      );

      set({
        tasks: [...keptTasks, ...tasksToCreate],
        blocks: keptBlocks,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'studyProfile',
            courseId,
            'create',
            `替换 ${taskIdsToReplace.length} 个旧学习任务`,
            `生成 ${tasksToCreate.length} 个新学习任务`
          )
        ),
      });
      persistCurrentAppState();
    },

    remediateIncreaseDailyLimit: (deltaMinutes = 60) => {
      const state = get();
      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `缺口处置：提高每日上限 +${deltaMinutes} 分钟`
      );
      const nextConstraints = applyIncreaseDailyLimit(
        state.constraints,
        deltaMinutes
      );
      set({
        constraints: nextConstraints,
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'constraints',
            'constraints',
            'update',
            `每日上限=${state.constraints.maxDailyMinutes}m`,
            `每日上限=${nextConstraints.maxDailyMinutes}m`
          )
        ),
      });
      persistCurrentAppState();
    },

    remediateReduceTargetHours: (courseId, reduceHours = 4) => {
      const state = get();
      const profile = state.studyProfiles[courseId];
      if (!profile) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `缺口处置：降低目标投入 -${reduceHours} 小时`
      );
      const nextProfile = applyReduceTargetHours(profile, reduceHours);

      set({
        studyProfiles: {
          ...state.studyProfiles,
          [courseId]: nextProfile,
        },
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'studyProfile',
            courseId,
            'update',
            `目标=${profile.targetMinutes}m`,
            `目标=${nextProfile.targetMinutes}m`
          )
        ),
      });
      persistCurrentAppState();
    },

    remediateStartEarlier: (courseId, extraWeeks = 2) => {
      const state = get();
      const profile = state.studyProfiles[courseId];
      if (!profile) return;

      const nextSnapshots = appendSnapshot(
        extractAppState(state),
        `缺口处置：提前 ${extraWeeks} 周开始复习`
      );
      const nextProfile = applyStartEarlier(profile, extraWeeks);

      set({
        studyProfiles: {
          ...state.studyProfiles,
          [courseId]: nextProfile,
        },
        snapshots: nextSnapshots,
        editLogs: appendEditLog(
          state.editLogs,
          createEditLog(
            'studyProfile',
            courseId,
            'update',
            `考前周数=${profile.weeksBeforeExam}`,
            `考前周数=${nextProfile.weeksBeforeExam}`
          )
        ),
      });
      persistCurrentAppState();
    },

    // ------------------------------------------------------------------------
    // M6: Data, Demo, Privacy & UI
    // ------------------------------------------------------------------------
    loadDemoData: (now = new Date()) => {
      const demo = createDemoState(now);
      const currentPrefs = get().uiPreferences;
      set({
        ...demo,
        uiPreferences: {
          ...DEFAULT_UI_PREFERENCES,
          ...currentPrefs,
        },
        pendingPlan: null,
        pendingAiPlan: null,
        corruptBackupRaw: null,
        storageQuotaWarning: null,
      });
      persistCurrentAppState();
    },

    exportBackupJson: () => {
      return exportStateJson(extractAppState(get()));
    },

    importBackupJson: (raw) => {
      const parsed = parseImportedStateJson(raw);
      if (!parsed.ok) {
        return { ok: false, error: parsed.error };
      }

      const state = get();
      // FR-602: Retain an automatic snapshot of current state before overwriting
      const preImportSnapshots = appendSnapshot(
        extractAppState(state),
        '导入 JSON 备份前自动快照'
      );

      set({
        ...parsed.state,
        snapshots: preImportSnapshots,
        pendingPlan: null,
        pendingAiPlan: null,
        corruptBackupRaw: null,
        editLogs: appendEditLog(
          parsed.state.editLogs,
          createEditLog(
            'snapshot',
            'import',
            'import',
            `原 ${state.courses.length} 课 / ${state.tasks.length} 任务`,
            `导入 ${parsed.state.courses.length} 课 / ${parsed.state.tasks.length} 任务`
          )
        ),
      });
      persistCurrentAppState();
      return { ok: true };
    },

    resetAllData: async () => {
      cancelPendingPersist();
      await clearAllStorage();
      set({
        ...createEmptyAppState(),
        llmConfig: { ...DEFAULT_LLM_CONFIG },
        pendingPlan: null,
        pendingAiPlan: null,
        corruptBackupRaw: null,
        storageQuotaWarning: null,
        hydrated: true,
      });
    },

    updateLlmConfig: async (patch) => {
      const nextConfig: LlmConfig = {
        ...get().llmConfig,
        ...patch,
      };
      set({ llmConfig: nextConfig });
      await saveLlmConfig(nextConfig);
    },

    clearApiKey: async () => {
      await clearLlmApiKey();
      set((state) => ({
        llmConfig: {
          ...state.llmConfig,
          apiKey: '',
        },
      }));
    },

    setUiPreferences: (patch) => {
      const state = get();
      const nextPrefs: UiPreferences = {
        ...state.uiPreferences,
        ...patch,
      };
      set({ uiPreferences: nextPrefs });
      persistCurrentAppState();
    },
  };
});
