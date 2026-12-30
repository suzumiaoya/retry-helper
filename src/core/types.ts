/**
 * Canonical TypeScript data model contract for Smart Schedule (智能课程日程与学习规划系统).
 * Implements Section 8 of PRD v1.0 and design decisions Q1–Q12.
 * Pure types & default constants — zero DOM, zero network, zero runtime side effects.
 */

// ============================================================================
// Storage Keys
// ============================================================================

export const STORAGE_KEYS = {
  STATE: 'smart-schedule:v1:state',
  LLM: 'smart-schedule:v1:llm',
  CORRUPT: 'smart-schedule:v1:state:corrupt',
  AI_HISTORY: 'smart-schedule:v1:ai-history',
} as const;

// ============================================================================
// Shared Enum / Union Types
// ============================================================================

/** ISO weekday: 1 = Monday ... 7 = Sunday */
export type DayOfWeek = 1 | 2 | 3 | 4 | 5 | 6 | 7;

/**
 * Q1: Class cancellation removes weeks from CourseSlot.weeks (freeing the slot),
 * rather than creating a blocking FixedEvent.
 */
export type FixedEventType = 'reschedule' | 'makeup' | 'exam' | 'personal';

export type FixedEventSource = 'manual' | 'study' | 'system';

export type TaskPriority = 'high' | 'medium' | 'low';

/** Q8: 'day' = 06:00–18:00, 'night' = 18:00–24:00, 'any' = unrestricted */
export type TimePreference = 'any' | 'day' | 'night';

export type TaskStatus =
  | 'pending'
  | 'scheduled'
  | 'partial'
  | 'completed'
  | 'overdue'
  | 'abandoned';

export type TaskSource = 'manual' | 'ai_split' | 'study';

export type StudyBlockType = 'preview' | 'review' | 'homework' | 'sprint';

/**
 * Block state machine (PRD Section 8):
 * draft -> confirmed -> locked
 * confirmed / locked -> completed
 * any -> needs_review (on constraint/event conflict) -> draft (after reschedule)
 */
export type BlockStatus =
  | 'draft'
  | 'confirmed'
  | 'locked'
  | 'needs_review'
  | 'completed';

export type FamiliarityLevel = 'unfamiliar' | 'normal' | 'proficient';

/** FR-404 & Q4: Familiarity offset coefficients (已掌握折抵比例) */
export const FAMILIARITY_COEFFICIENTS: Record<FamiliarityLevel, number> = {
  unfamiliar: 0.2,
  normal: 0.5,
  proficient: 0.8,
};

export type EditTargetType =
  | 'course'
  | 'courseSlot'
  | 'fixedEvent'
  | 'task'
  | 'block'
  | 'constraints'
  | 'settings'
  | 'studyProfile'
  | 'snapshot';

export type EditActionType =
  | 'create'
  | 'update'
  | 'delete'
  | 'move'
  | 'resize'
  | 'lock'
  | 'unlock'
  | 'complete'
  | 'uncomplete'
  | 'duplicate'
  | 'reschedule'
  | 'confirm'
  | 'undo'
  | 'clear_day'
  | 'import';

export type ThemeMode = 'light' | 'dark';

export type VisualStyle = 'liquid-glass' | 'high-contrast';

export type WallpaperMode = 'clean' | 'tahoe' | 'custom';

/** Harmonious Liquid Glass color palette for courses */
export const COURSE_COLOR_PALETTE: readonly string[] = [
  '#3B82F6', // Sky Blue
  '#8B5CF6', // Violet
  '#06B6D4', // Cyan
  '#10B981', // Emerald
  '#F59E0B', // Amber
  '#EC4899', // Pink
  '#6366F1', // Indigo
  '#14B8A6', // Teal
  '#F97316', // Orange
  '#EF4444', // Coral Red
] as const;

// ============================================================================
// Core Domain Entities (PRD Section 8 + Q1–Q12)
// ============================================================================

export interface PeriodItem {
  /** 1-indexed period number (1..12) */
  period: number;
  /** 'HH:mm' */
  startTime: string;
  /** 'HH:mm' */
  endTime: string;
}

export interface Settings {
  /** Monday of Week 1 in 'YYYY-MM-DD' local date format */
  termStartDate: string;
  /** Current semester week (1-indexed) */
  currentWeek: number;
  /** Optional manual override for current week; null/undefined means derived from termStartDate */
  currentWeekOverride?: number | null;
  /** Timetable periods (default 1..12 WakeUp-style) */
  periods: PeriodItem[];
  /** Academic minutes per period (default 45) */
  minutesPerPeriod: number;
  /** FR-402: Suggested study target hours = weeklyHours * 16 * studyTargetCoeff (default 0.5) */
  studyTargetCoeff: number;
  /** Persisted schema version for migrations */
  storageVersion: number;
}

/** Default 1..12 WakeUp-style periods: 45 min class, 10–20 min breaks */
export const DEFAULT_PERIODS: PeriodItem[] = [
  { period: 1, startTime: '08:00', endTime: '08:45' },
  { period: 2, startTime: '08:55', endTime: '09:40' },
  { period: 3, startTime: '10:00', endTime: '10:45' },
  { period: 4, startTime: '10:55', endTime: '11:40' },
  { period: 5, startTime: '14:00', endTime: '14:45' },
  { period: 6, startTime: '14:55', endTime: '15:40' },
  { period: 7, startTime: '16:00', endTime: '16:45' },
  { period: 8, startTime: '16:55', endTime: '17:40' },
  { period: 9, startTime: '19:00', endTime: '19:45' },
  { period: 10, startTime: '19:55', endTime: '20:40' },
  { period: 11, startTime: '20:50', endTime: '21:35' },
  { period: 12, startTime: '21:45', endTime: '22:30' },
];

export const DEFAULT_SETTINGS: Settings = {
  termStartDate: '2026-09-07',
  currentWeek: 1,
  currentWeekOverride: null,
  periods: DEFAULT_PERIODS.map((p) => ({ ...p })),
  minutesPerPeriod: 45,
  studyTargetCoeff: 0.5,
  storageVersion: 1,
};

export interface UnavailableSlot {
  id: string;
  label: string;
  /** 1-7 (Mon-Sun); null/undefined means every day when date is also null/undefined */
  dayOfWeek?: DayOfWeek | null;
  /** Optional one-off date in 'YYYY-MM-DD' local date format */
  date?: string | null;
  /** 'HH:mm' */
  startTime: string;
  /** 'HH:mm' */
  endTime: string;
}

export interface Constraints {
  /** Daily earliest schedulable time 'HH:mm' */
  dailyStartTime: string;
  /** Daily latest schedulable time 'HH:mm' */
  dailyEndTime: string;
  /** Recurring or one-off unavailable time windows */
  unavailableSlots: UnavailableSlot[];
  /** Maximum schedulable minutes per day (before buffer deduction) */
  maxDailyMinutes: number;
  /** Minimum duration of a single scheduled block (minutes) */
  minBlockMinutes: number;
  /** Maximum duration of a single scheduled block (minutes) */
  maxBlockMinutes: number;
  /** Q8: Mandatory minimum gap between adjacent scheduled blocks (minutes) */
  breakMinutes: number;
  /** Q8: Daily buffer ratio in [0, 1); effective daily cap = maxDailyMinutes * (1 - bufferRatio) */
  bufferRatio: number;
  /** Slot granularity in minutes (default 15) */
  slotGranularityMinutes: number;
  /** FR-406: Automatically treat study blocks within 7 days of exam as high priority */
  enableExamBoost: boolean;
  /** FR-407: Usability factor for macro study gap estimation (default 0.8) */
  availabilityRatio: number;
  /** Q8: Daytime / nighttime boundary 'HH:mm' (default '18:00') */
  dayNightBoundary: string;
}

export const DEFAULT_CONSTRAINTS: Constraints = {
  dailyStartTime: '08:00',
  dailyEndTime: '22:30',
  unavailableSlots: [
    {
      id: 'default-lunch',
      label: '午休',
      dayOfWeek: null,
      date: null,
      startTime: '12:00',
      endTime: '13:30',
    },
  ],
  maxDailyMinutes: 360,
  minBlockMinutes: 30,
  maxBlockMinutes: 120,
  breakMinutes: 15,
  bufferRatio: 0,
  slotGranularityMinutes: 15,
  enableExamBoost: true,
  availabilityRatio: 0.8,
  dayNightBoundary: '18:00',
};

export interface Course {
  id: string;
  name: string;
  color: string;
  weeklyHours: number;
  studyProfileId?: string | null;
}

export interface CourseSlot {
  id: string;
  courseId: string;
  dayOfWeek: DayOfWeek;
  startPeriod: number;
  endPeriod: number;
  /** 1-indexed active weeks, e.g. [1, 2, 3, 4, 5, 7, 9, 11] */
  weeks: number[];
  /** Q12: Instructor name (default not sent to LLM per FR-606) */
  teacher: string;
  /** Q12: Classroom / building location */
  location: string;
}

export interface FixedEvent {
  id: string;
  title: string;
  /** Q1: Class cancellation removes weeks from CourseSlot rather than creating a blocking FixedEvent */
  type: FixedEventType;
  /** Local ISO datetime 'YYYY-MM-DDTHH:mm:ss' */
  startTime: string;
  /** Local ISO datetime 'YYYY-MM-DDTHH:mm:ss' */
  endTime: string;
  allDay: boolean;
  source: FixedEventSource;
  courseId?: string | null;
}

export interface Task {
  id: string;
  title: string;
  courseId?: string | null;
  /** Local ISO datetime 'YYYY-MM-DDTHH:mm:ss', or null if no deadline (Q9) */
  deadline?: string | null;
  estimatedMinutes: number;
  splittable: boolean;
  priority: TaskPriority;
  timePreference: TimePreference;
  notes: string;
  status: TaskStatus;
  source: TaskSource;
  parentTaskId?: string | null;
  /** Q9: Container parent task after AI split; excluded from scheduling */
  isContainer?: boolean;
  actualMinutes?: number | null;
  studyBlockType?: StudyBlockType | null;
  /** Target semester week (1-indexed) for generated study tasks */
  targetWeek?: number | null;
}

export interface Block {
  id: string;
  taskId: string;
  /** Local ISO datetime 'YYYY-MM-DDTHH:mm:ss' */
  startTime: string;
  /** Local ISO datetime 'YYYY-MM-DDTHH:mm:ss' */
  endTime: string;
  status: BlockStatus;
  /** Rule-generated explanation text (FR-308, never from LLM) */
  reasonText: string;
  /** Constraint & scoring factor identifiers that influenced placement */
  reasonFactors: string[];
  /** Whether the user manually dragged/moved this block */
  userMoved: boolean;
  /** Q12: Actual duration recorded on block completion */
  actualMinutes?: number | null;
}

export interface StudyProfile {
  courseId: string;
  /** Exam date in 'YYYY-MM-DD' format, or null if no exam date */
  examDate?: string | null;
  /** Total target study investment in minutes */
  targetMinutes: number;
  familiarity: FamiliarityLevel;
  maxWeeklyBlocks: number;
  enabled: boolean;
  /** Number of weeks before exam for review block generation (default 4) */
  weeksBeforeExam: number;
}

/** Q5: Complete business state slice saved per snapshot for consistent rollback */
export interface PlanSnapshotState {
  blocks: Block[];
  tasks: Task[];
  constraints: Constraints;
  fixedEvents: FixedEvent[];
  studyProfiles: Record<string, StudyProfile>;
  courseSlots: CourseSlot[];
  /** Optional semester settings (termStartDate, periods, etc.) for atomic rollback of unified AI edits */
  settings?: Settings;
}

export interface PlanSnapshot {
  id: string;
  /** Local ISO datetime */
  createdAt: string;
  triggerAction: string;
  undoable: boolean;
  state: PlanSnapshotState;
}

export interface EditLog {
  id: string;
  timestamp: string;
  targetType: EditTargetType;
  targetId: string;
  action: EditActionType;
  beforeSummary: string;
  afterSummary: string;
}

export interface LlmConfig {
  providerName: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  replayMode: boolean;
  sendTeacherName: boolean;
  timeoutMs: number;
}

export const DEFAULT_LLM_CONFIG: LlmConfig = {
  providerName: 'DeepSeek (OpenAI 兼容)',
  baseUrl: 'https://api.deepseek.com/v1',
  model: 'deepseek-chat',
  apiKey: '',
  replayMode: false,
  sendTeacherName: false,
  timeoutMs: 60000,
};

export interface UiPreferences {
  theme: ThemeMode;
  visualStyle: VisualStyle;
  wallpaperMode?: WallpaperMode;
  /** Locally uploaded image compressed to max 1920px JPEG (0.84) for localStorage compatibility */
  customWallpaperDataUrl?: string | null;
  /** Optional external image URL */
  customWallpaperUrl?: string | null;
  /** Custom wallpaper blur radius in px (0..20, default 0) */
  wallpaperBlur?: number;
  /** Custom wallpaper dark scrim opacity in % (0..60, default 10) */
  wallpaperDim?: number;
  /** Desktop/Android startup silent update check (default true) */
  autoCheckUpdates?: boolean;
  /** Version tag skipped by the user during update prompt (e.g. '1.2.1') */
  skippedUpdateVersion?: string | null;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  theme: 'light',
  visualStyle: 'liquid-glass',
  wallpaperMode: 'clean',
  customWallpaperDataUrl: null,
  customWallpaperUrl: null,
  wallpaperBlur: 0,
  wallpaperDim: 10,
  autoCheckUpdates: true,
  skippedUpdateVersion: null,
};

/** Persisted single JSON application state tree (stored separately from LlmConfig) */
export interface AppState {
  settings: Settings;
  constraints: Constraints;
  courses: Course[];
  courseSlots: CourseSlot[];
  fixedEvents: FixedEvent[];
  tasks: Task[];
  blocks: Block[];
  studyProfiles: Record<string, StudyProfile>;
  snapshots: PlanSnapshot[];
  editLogs: EditLog[];
  uiPreferences: UiPreferences;
}

// ============================================================================
// Parser Types (M1: WakeUp CSV / WakeUp ICS)
// ============================================================================

export interface CourseSlotDraft {
  id: string;
  courseName: string;
  dayOfWeek: DayOfWeek;
  startPeriod: number;
  endPeriod: number;
  weeks: number[];
  teacher: string;
  location: string;
  /** Optional parser note (e.g. snapped ±8min or missing DTEND defaulted to 1 period) */
  note?: string;
  /** True if item parsed with assumptions and should be highlighted for user review */
  needsReview?: boolean;
  /** 1-indexed line or VEVENT number in source file */
  sourceLine?: number;
}

export interface UnparsedItem {
  line: number;
  reason: string;
  raw: string;
}

export interface ParsedFixedEventDraft {
  id: string;
  title: string;
  type: FixedEventType;
  startTime: string;
  endTime: string;
  allDay: boolean;
  location?: string;
}

export interface ParseResult {
  slots: CourseSlotDraft[];
  unparsed: UnparsedItem[];
  fixedEvents?: ParsedFixedEventDraft[];
}

// ============================================================================
// Scheduler Types (M3: Validator / Solver / Local Reschedule)
// ============================================================================

export type ViolationCode =
  | 'BLOCK_OVERLAP'
  | 'OCCUPIES_COURSE'
  | 'OCCUPIES_FIXED_EVENT'
  | 'OCCUPIES_UNAVAILABLE'
  | 'EXCEEDS_DEADLINE'
  | 'INVALID_DURATION'
  | 'EXCEEDS_DAILY_CAP'
  | 'TASK_DURATION_MISMATCH'
  | 'UNSPLITTABLE_SPLIT'
  | 'BREAK_VIOLATION'
  | 'TIME_PREFERENCE_VIOLATION'
  | 'OUTSIDE_DAILY_WINDOW'
  | 'IN_THE_PAST'
  | 'INVALID_TIME_RANGE'
  | 'GRANULARITY_MISMATCH';

export interface ValidationViolation {
  code: ViolationCode;
  message: string;
  blockId?: string;
  relatedBlockId?: string;
  taskId?: string;
  date?: string;
}

export interface ValidationResult {
  valid: boolean;
  violations: ValidationViolation[];
}

export interface InfeasibleTaskReport {
  taskId: string;
  taskTitle: string;
  requiredMinutes: number;
  availableMinutes: number;
  reason: string;
  suggestions: string[];
}

export interface ScheduleResult {
  blocks: Block[];
  infeasible: InfeasibleTaskReport[];
  validation: ValidationResult;
}

export interface MovedBlockDiff {
  blockId: string;
  taskId: string;
  taskTitle: string;
  before: { startTime: string; endTime: string };
  after: { startTime: string; endTime: string };
}

export interface RescheduleDiff {
  moved: MovedBlockDiff[];
  unchanged: Block[];
  removed: Block[];
  added: Block[];
  infeasible: InfeasibleTaskReport[];
  proposedBlocks: Block[];
  validation: ValidationResult;
}

// ============================================================================
// Study Types (M4: Macro Study Estimator & Gap Report)
// ============================================================================

export interface CourseGapReport {
  courseId: string;
  courseName: string;
  examDate: string | null;
  daysUntilExam: number | null;
  targetMinutes: number;
  investedMinutes: number;
  familiarity: FamiliarityLevel;
  familiarityCoeff: number;
  remainingMinutes: number;
  /** Q3: Daily-capped available study minutes * availabilityRatio */
  availableMinutes: number;
  /** max(0, remainingMinutes - availableMinutes) */
  gapMinutes: number;
  canCover: boolean;
  scheduledStudyBlocksCount: number;
  /** NFR-5 & FR-407: Always labeled as estimate in UI */
  isEstimate: true;
}

// ============================================================================
// AI / LLM Semantic Layer Types (M3: Drafts, Splits, Adjustments)
// ============================================================================

export type LlmFeature =
  | 'parse_task'
  | 'split_task'
  | 'parse_adjustment'
  | 'explain';

export type LlmFailureReason =
  | 'timeout'
  | 'network'
  | 'http_error'
  | 'schema'
  | 'invalid_json'
  | 'missing_api_key'
  | 'replay_miss'
  | 'aborted';

export type LlmStreamEvent =
  | {
      type: 'stage';
      stage: 'context' | 'requesting' | 'reasoning' | 'validating' | 'retrying';
      label: string;
    }
  | {
      type: 'reasoning_delta';
      text: string;
    }
  | {
      type: 'content_delta';
      length: number;
    };

export type LlmCallResult<T> =
  | {
      ok: true;
      data: T;
      fromReplay: boolean;
      latencyMs?: number;
      reasoningText?: string;
    }
  | {
      ok: false;
      reason: LlmFailureReason;
      message: string;
      step: string;
      fromReplay?: boolean;
    };

export interface ParsedTaskDraft {
  title: string;
  courseId?: string | null;
  courseNameHint?: string | null;
  /** Local ISO datetime 'YYYY-MM-DDTHH:mm:ss' or null */
  deadline?: string | null;
  estimatedMinutes: number;
  splittable: boolean;
  priority: TaskPriority;
  timePreference: TimePreference;
  notes: string;
}

export interface TaskSplitItem {
  title: string;
  estimatedMinutes: number;
  notes?: string;
}

export interface TaskSplitSuggestion {
  taskId?: string;
  originalTitle: string;
  totalMinutes: number;
  subtasks: TaskSplitItem[];
  rationale?: string;
}

export type ConstraintsPatch = Partial<
  Pick<
    Constraints,
    | 'dailyStartTime'
    | 'dailyEndTime'
    | 'maxDailyMinutes'
    | 'minBlockMinutes'
    | 'maxBlockMinutes'
    | 'breakMinutes'
    | 'bufferRatio'
    | 'enableExamBoost'
  >
>;

export interface StudyNoteAnnotationItem {
  titleHint?: string;
  blockIndex?: number;
  notes: string;
}

export type AdjustmentAction =
  | {
      type: 'add_unavailable';
      label: string;
      dayOfWeek?: DayOfWeek | null;
      date?: string | null;
      startTime: string;
      endTime: string;
      summary: string;
    }
  | {
      type: 'cancel_course_slot';
      courseSlotId?: string;
      courseName?: string;
      dayOfWeek?: DayOfWeek;
      date?: string;
      startTime?: string;
      endTime?: string;
      week?: number;
      /** Q1: defaults to 'this_week'; user may switch to 'all_weeks' in confirm modal */
      scope: 'this_week' | 'all_weeks';
      summary: string;
    }
  | {
      type: 'add_fixed_event';
      title: string;
      eventType: FixedEventType;
      startTime: string;
      endTime: string;
      allDay?: boolean;
      courseId?: string | null;
      summary: string;
    }
  | {
      type: 'remove_fixed_event';
      fixedEventId: string;
      summary: string;
    }
  | {
      type: 'update_task';
      taskId?: string;
      taskTitleHint?: string;
      patch: {
        deadline?: string | null;
        priority?: TaskPriority;
        estimatedMinutes?: number;
        timePreference?: TimePreference;
      };
      summary: string;
    }
  | {
      type: 'add_course_restriction';
      courseId?: string;
      courseName?: string;
      date?: string | null;
      dayOfWeek?: DayOfWeek | null;
      startTime: string;
      endTime: string;
      summary: string;
    }
  | {
      type: 'update_term_start';
      termStartDate: string;
      alignToMonday?: boolean;
      summary: string;
    }
  | {
      type: 'update_periods';
      periods: PeriodItem[];
      summary: string;
    }
  | {
      type: 'update_constraints';
      patch: ConstraintsPatch;
      summary: string;
    }
  | {
      type: 'create_task';
      title: string;
      courseId?: string | null;
      courseNameHint?: string | null;
      deadline?: string | null;
      estimatedMinutes: number;
      splittable?: boolean;
      priority?: TaskPriority;
      timePreference?: TimePreference;
      notes?: string;
      subtasks?: TaskSplitItem[];
      summary: string;
    }
  | {
      type: 'annotate_study_notes';
      courseId?: string | null;
      courseName?: string | null;
      items: StudyNoteAnnotationItem[];
      summary: string;
    };

/** Canonical alias for the unified 11-action AI Copilot command union */
export type UnifiedAiAction = AdjustmentAction;

export type AdjustmentPlanStatus =
  | 'ready'
  | 'need_clarification'
  | 'unrecognized';

export interface AiConversationTurn {
  role: 'user' | 'assistant';
  text: string;
  hasImage?: boolean;
}

export interface AdjustmentPlan {
  understood: boolean;
  rawInput: string;
  explanation: string;
  actions: AdjustmentAction[];
  validationErrors?: string[];
  status?: AdjustmentPlanStatus;
  questions?: string[];
}
