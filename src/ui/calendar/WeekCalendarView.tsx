import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  BookOpen,
  CalendarOff,
  CalendarPlus,
  CheckCircle2,
  Clock,
  Copy,
  Eraser,
  HelpCircle,
  ListPlus,
  Lock,
  MapPin,
  Plus,
  Settings2,
  Sparkles,
  Trash2,
  Unlock,
  Upload,
  User,
  X,
} from 'lucide-react';
import {
  addDays,
  combineDateAndTime,
  formatLocalDate,
  formatLocalDateTime,
  getDateForWeekAndDay,
  getDayOfWeek,
  isSameLocalDate,
  minutesBetween,
  minutesToTimeStr,
  parseLocalDateTime,
  timeStrToMinutes,
} from '@/core/dateUtils';
import {
  expandUnavailableToIntervals,
  getEffectiveMaxDailyMinutes,
  validateSingleBlockMove,
} from '@/core/scheduler/validator';
import type {
  Block,
  BlockStatus,
  Course,
  CourseSlot,
  DayOfWeek,
  FixedEvent,
  FixedEventType,
  TaskPriority,
  ValidationResult,
} from '@/core/types';
import { useAppStore } from '@/store/useAppStore';
import { MobileAgendaView } from '@/ui/calendar/MobileAgendaView';
import {
  BLOCK_STATUS_META,
  ConfirmDialog,
  GlassBadge,
  GlassButton,
  GlassInput,
  GlassModal,
  GlassSelect,
  GlassSwitch,
  toast,
} from '@/ui/components/GlassPrimitives';

// 49px per hour -> 19:00–20:30 title & time sit cleanly above Spotlight, their colored lower halves
// refract through Spotlight, and 20:45 starts cleanly below the initial 1366x768 fold (zero cut text!)
const HOUR_HEIGHT_PX = 49;
const MOBILE_DAY_HOUR_HEIGHT_PX = 60;

const WEEKDAY_NAMES: readonly string[] = [
  '周一',
  '周二',
  '周三',
  '周四',
  '周五',
  '周六',
  '周日',
];

const WEEKDAY_SHORT_CHARS: readonly string[] = [
  '一',
  '二',
  '三',
  '四',
  '五',
  '六',
  '日',
];

function useIsMobileViewport(): boolean {
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(max-width: 767px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const mql = window.matchMedia('(max-width: 767px)');
    const onChange = (e: MediaQueryListEvent) => setIsMobile(e.matches);
    setIsMobile(mql.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  return isMobile;
}

const FIXED_EVENT_TYPE_LABELS: Record<FixedEventType, string> = {
  reschedule: '调课',
  makeup: '补课',
  exam: '考试',
  personal: '固定占位',
};

const BLOCK_STATUS_ORDER: BlockStatus[] = [
  'draft',
  'confirmed',
  'locked',
  'completed',
  'needs_review',
];

/**
 * Exhaustive Chinese mapping for all scheduler & demo reasonFactors keys.
 * Guarantees ZERO raw English or snake_case keys ever leak into the UI.
 */
const REASON_FACTOR_LABELS: Record<string, string> = {
  // Priority
  high_priority: '高优先级',
  medium_priority: '中优先级',
  low_priority: '低优先级',
  priority_high: '高优先级',
  priority_medium: '中优先级',
  priority_low: '低优先级',
  // Deadline
  deadline_urgent: '截止紧迫',
  deadline_soon: '临近截止',
  near_deadline: '临近截止',
  deadline_proximity: '截止优先',
  no_deadline: '无硬截止',
  // Exam & study
  exam_boost: '考前冲刺加权',
  study_plan: '学习计划生成',
  evening_focus: '晚间专注时段',
  // Distribution & packing
  spread_task: '同任务跨日分散',
  spread_task_days: '同任务跨日分散',
  spread_same_task: '同任务跨日分散',
  spread_course: '同课程跨日分散',
  spread_course_days: '同课程跨日分散',
  spread_days: '跨日均匀分散',
  low_fragmentation: '减少碎片空档',
  early_placement: '尽早安排留余量',
  contiguous_slot: '连续整块空档',
  no_conflict: '无课程与事件冲突',
  respect_break: '保留课间休息',
  // Time preferences & constraints
  preferred_window: '符合时段偏好',
  time_preference: '符合时段偏好',
  time_preference_day: '符合白天偏好',
  time_preference_night: '符合晚间偏好',
  locked_preserved: '已锁定保留',
  splittable_chunk: '任务拆分块',
  unsplittable_fit: '整块不可拆分适配',
  user_moved: '手动调整锁定',
  manual_adjusted: '手动调整锁定',
};

const FACTOR_TOKEN_DICT: Record<string, string> = {
  high: '高',
  medium: '中',
  low: '低',
  priority: '优先级',
  deadline: '截止',
  urgent: '紧迫',
  soon: '临近',
  near: '临近',
  proximity: '优先',
  exam: '考前',
  boost: '加权',
  spread: '跨日分散',
  task: '任务',
  course: '课程',
  same: '同类',
  days: '跨天',
  day: '白天',
  night: '晚间',
  evening: '晚间',
  morning: '上午',
  focus: '专注',
  study: '学习',
  plan: '计划',
  time: '时段',
  preference: '偏好',
  preferred: '偏好',
  window: '窗口',
  contiguous: '连续',
  slot: '空档',
  conflict: '冲突',
  no: '无',
  respect: '满足',
  break: '休息间隔',
  fragmentation: '碎片控制',
  early: '尽早',
  placement: '安排',
  locked: '已锁定',
  preserved: '保留',
  splittable: '可拆分',
  unsplittable: '不可拆分',
  chunk: '拆分块',
  fit: '适配',
};

function translateReasonFactor(rawKey: string): string {
  const cleaned = rawKey.trim().toLowerCase();
  if (!cleaned) return '规则匹配';
  const direct = REASON_FACTOR_LABELS[cleaned];
  if (direct) return direct;
  if (/[\u4e00-\u9fa5]/.test(rawKey)) {
    return rawKey.replace(/[_-]+/g, ' ').trim();
  }
  const tokens = cleaned.split(/[_\s-]+/).filter(Boolean);
  const translated = tokens
    .map((tok) => FACTOR_TOKEN_DICT[tok])
    .filter((v): v is string => Boolean(v));
  if (translated.length > 0) {
    return Array.from(new Set(translated)).join('');
  }
  return '规则约束匹配';
}

interface PositionedBlock {
  block: Block;
  startMin: number;
  endMin: number;
  timeRangeLabel: string;
  colIndex: number;
  colCount: number;
}

interface DragState {
  mode: 'move' | 'resize';
  block: Block;
  originClientX: number;
  originClientY: number;
  pointerOffsetMin: number;
  durationMin: number;
  hasMoved: boolean;
  targetDayIndex: number;
  targetStartMin: number;
  targetEndMin: number;
  validation: ValidationResult;
}

interface QuickAddState {
  dayIndex: number;
  dateStr: string;
  startMin: number;
  endMin: number;
  anchorX: number;
  anchorY: number;
  tab: 'fixed' | 'task';
  // Fixed event fields
  fixedTitle: string;
  fixedType: FixedEventType;
  fixedAllDay: boolean;
  fixedCourseId: string;
  // Task fields
  taskTitle: string;
  taskCourseId: string;
  taskMinutes: number;
  taskPriority: TaskPriority;
  taskHasDeadline: boolean;
  taskDeadlineDate: string;
  error: string | null;
}

interface FixedEventFormState {
  id: string | null;
  title: string;
  type: FixedEventType;
  date: string;
  startTime: string;
  endTime: string;
  allDay: boolean;
  courseId: string;
}

interface PendingFixedEventConflict {
  mode: 'add' | 'edit';
  eventData: Omit<FixedEvent, 'id'>;
  eventId?: string;
  nextFixedEvents: FixedEvent[];
  conflictingBlockIds: string[];
  lockedConflictingBlockIds: string[];
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function snapToStep(value: number, step: number): number {
  const s = Math.max(5, Math.round(step));
  return Math.round(value / s) * s;
}

function formatBlockTimeRange(startStr: string, endStr: string): string {
  try {
    const s = parseLocalDateTime(startStr);
    const e = parseLocalDateTime(endStr);
    const sh = String(s.getHours()).padStart(2, '0');
    const sm = String(s.getMinutes()).padStart(2, '0');
    const eh = String(e.getHours()).padStart(2, '0');
    const em = String(e.getMinutes()).padStart(2, '0');
    return `${sh}:${sm}–${eh}:${em}`;
  } catch {
    return `${startStr} ~ ${endStr}`;
  }
}

function getMinutesOfDay(d: Date): number {
  return d.getHours() * 60 + d.getMinutes();
}

function formatHoursCompact(minutes: number): string {
  const h = minutes / 60;
  if (h === 0) return '0';
  return Number.isInteger(h) ? String(h) : h.toFixed(1);
}

function layoutDayBlocks(
  items: Array<{ block: Block; startMin: number; endMin: number }>,
): PositionedBlock[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort(
    (a, b) => a.startMin - b.startMin || b.endMin - a.endMin,
  );
  const result: PositionedBlock[] = [];

  let cluster: Array<{
    block: Block;
    startMin: number;
    endMin: number;
    col: number;
  }> = [];
  let clusterEnd = -1;
  let colEnds: number[] = [];

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const totalCols = Math.max(1, colEnds.length);
    for (const item of cluster) {
      result.push({
        block: item.block,
        startMin: item.startMin,
        endMin: item.endMin,
        timeRangeLabel: `${minutesToTimeStr(item.startMin)}–${minutesToTimeStr(item.endMin)}`,
        colIndex: item.col,
        colCount: totalCols,
      });
    }
    cluster = [];
    colEnds = [];
    clusterEnd = -1;
  };

  for (const item of sorted) {
    if (cluster.length > 0 && item.startMin >= clusterEnd) {
      flushCluster();
    }
    let assignedCol = colEnds.findIndex((end) => end <= item.startMin);
    if (assignedCol === -1) {
      assignedCol = colEnds.length;
      colEnds.push(item.endMin);
    } else {
      colEnds[assignedCol] = item.endMin;
    }
    clusterEnd = Math.max(clusterEnd, item.endMin);
    cluster.push({ ...item, col: assignedCol });
  }
  flushCluster();
  return result;
}

function WeekCalendarViewImpl({
  selectedWeek,
  onChangeWeek: _onChangeWeek,
  onOpenImport,
  onOpenConstraints,
  onOpenTasksDrawer,
  sidebarOpen = false,
  hiddenCourseIds = [],
}: {
  selectedWeek: number;
  onChangeWeek: (week: number) => void;
  onOpenImport: () => void;
  onOpenConstraints: () => void;
  onOpenTasksDrawer: () => void;
  sidebarOpen?: boolean;
  hiddenCourseIds?: string[];
}): React.JSX.Element {
  const settings = useAppStore((s) => s.settings);
  const constraints = useAppStore((s) => s.constraints);
  const courses = useAppStore((s) => s.courses);
  const courseSlots = useAppStore((s) => s.courseSlots);
  const fixedEvents = useAppStore((s) => s.fixedEvents);
  const tasks = useAppStore((s) => s.tasks);
  const committedBlocks = useAppStore((s) => s.blocks);
  const pendingPlan = useAppStore((s) => s.pendingPlan);

  const loadDemoData = useAppStore((s) => s.loadDemoData);
  const addTask = useAppStore((s) => s.addTask);
  const generatePlan = useAppStore((s) => s.generatePlan);
  const previewLocalReschedule = useAppStore((s) => s.previewLocalReschedule);
  const cancelCourseSlotForWeek = useAppStore((s) => s.cancelCourseSlotForWeek);
  const addFixedEvent = useAppStore((s) => s.addFixedEvent);
  const updateFixedEvent = useAppStore((s) => s.updateFixedEvent);
  const deleteFixedEvent = useAppStore((s) => s.deleteFixedEvent);
  const findConflictsForState = useAppStore((s) => s.findConflictsForState);
  const markBlocksNeedsReview = useAppStore((s) => s.markBlocksNeedsReview);
  const moveOrResizeBlock = useAppStore((s) => s.moveOrResizeBlock);
  const toggleLockBlock = useAppStore((s) => s.toggleLockBlock);
  const completeBlock = useAppStore((s) => s.completeBlock);
  const uncompleteBlock = useAppStore((s) => s.uncompleteBlock);
  const deleteBlock = useAppStore((s) => s.deleteBlock);
  const copyBlockToDate = useAppStore((s) => s.copyBlockToDate);
  const clearDayBlocks = useAppStore((s) => s.clearDayBlocks);
  const undoLastSnapshot = useAppStore((s) => s.undoLastSnapshot);

  const displayBlocks = pendingPlan ? pendingPlan.blocks : committedBlocks;
  const displayTasks = pendingPlan?.previewMutations?.tasks ?? tasks;
  const displayCourseSlots =
    pendingPlan?.previewMutations?.courseSlots ?? courseSlots;
  const displayFixedEvents =
    pendingPlan?.previewMutations?.fixedEvents ?? fixedEvents;
  const displayConstraints =
    pendingPlan?.previewMutations?.constraints ?? constraints;

  const isPreviewMode = pendingPlan !== null;

  const weekDays = useMemo(() => {
    return ([1, 2, 3, 4, 5, 6, 7] as DayOfWeek[]).map((dow) => {
      const date = getDateForWeekAndDay(
        settings.termStartDate,
        selectedWeek,
        dow,
      );
      return {
        dow,
        date,
        dateStr: formatLocalDate(date),
        label: WEEKDAY_NAMES[dow - 1],
        dayNum: String(date.getDate()),
        monthDay: `${date.getMonth() + 1}/${date.getDate()}`,
      };
    });
  }, [settings.termStartDate, selectedWeek]);

  const weekMonday = weekDays[0].date;
  const weekSunday = weekDays[6].date;
  const today = useMemo(() => new Date(), []);

  // Mobile responsive Agenda / Single-Day Timeline / Week-Glance mode (< 768px)
  const isMobile = useIsMobileViewport();
  const [mobileViewMode, setMobileViewMode] = useState<'agenda' | 'day' | 'week'>('agenda');
  const [selectedDayIndex, setSelectedDayIndex] = useState<number>(() => {
    const idx = getDayOfWeek(new Date()) - 1;
    return clamp(idx, 0, 6);
  });

  // Sync selectedDayIndex when switching weeks (default to today if in week, else Monday)
  useEffect(() => {
    const todayIdx = weekDays.findIndex((d) => isSameLocalDate(d.date, today));
    setSelectedDayIndex(todayIdx >= 0 ? todayIdx : 0);
  }, [weekDays, today]);

  // Listen to mobile top bar "今" button when already on current week
  useEffect(() => {
    const handleJumpToday = () => {
      const todayIdx = weekDays.findIndex((d) =>
        isSameLocalDate(d.date, new Date()),
      );
      if (todayIdx >= 0) {
        setSelectedDayIndex(todayIdx);
      }
    };
    window.addEventListener('smart-schedule:jump-today', handleJumpToday);
    return () => {
      window.removeEventListener('smart-schedule:jump-today', handleJumpToday);
    };
  }, [weekDays]);

  const isMobileAgendaView = isMobile && mobileViewMode === 'agenda';
  const isMobileDayView = isMobile && mobileViewMode === 'day';
  const isMobileSingleDayHeader = isMobile && mobileViewMode !== 'week';
  const hourHeightPx = isMobileDayView
    ? MOBILE_DAY_HOUR_HEIGHT_PX
    : HOUR_HEIGHT_PX;
  const pxPerMin = hourHeightPx / 60;

  const courseMap = useMemo(
    () => new Map(courses.map((c) => [c.id, c])),
    [courses],
  );
  const taskMap = useMemo(
    () => new Map(displayTasks.map((t) => [t.id, t])),
    [displayTasks],
  );
  const periodMap = useMemo(
    () => new Map(settings.periods.map((p) => [p.period, p])),
    [settings.periods],
  );

  const hiddenCourseSet = useMemo(
    () => new Set(hiddenCourseIds),
    [hiddenCourseIds],
  );

  // Active courses for this week (respects sidebar course visibility filter)
  const coursesByDay = useMemo(() => {
    const map: Array<
      Array<{
        slot: CourseSlot;
        course: Course | undefined;
        startMin: number;
        endMin: number;
        startTimeStr: string;
        endTimeStr: string;
      }>
    > = Array.from({ length: 7 }, () => []);

    for (const slot of displayCourseSlots) {
      if (hiddenCourseSet.has(slot.courseId)) continue;
      if (!slot.weeks.includes(selectedWeek)) continue;
      const sp = periodMap.get(slot.startPeriod);
      const ep = periodMap.get(slot.endPeriod);
      if (!sp || !ep) continue;
      const startMin = timeStrToMinutes(sp.startTime);
      const endMin = timeStrToMinutes(ep.endTime);
      if (endMin <= startMin) continue;
      const idx = slot.dayOfWeek - 1;
      if (idx < 0 || idx > 6) continue;
      map[idx].push({
        slot,
        course: courseMap.get(slot.courseId),
        startMin,
        endMin,
        startTimeStr: sp.startTime,
        endTimeStr: ep.endTime,
      });
    }
    return map;
  }, [displayCourseSlots, selectedWeek, periodMap, courseMap, hiddenCourseSet]);

  // Fixed events for this week
  const { timedFixedByDay, allDayFixedByDay, hasAnyAllDay } = useMemo(() => {
    const timed: Array<
      Array<{
        event: FixedEvent;
        startMin: number;
        endMin: number;
        timeRangeLabel: string;
      }>
    > = Array.from({ length: 7 }, () => []);
    const allDay: Array<FixedEvent[]> = Array.from({ length: 7 }, () => []);
    const dayIndexByStr = new Map(weekDays.map((d, idx) => [d.dateStr, idx]));
    let anyAllDay = false;

    for (const ev of displayFixedEvents) {
      try {
        const s = parseLocalDateTime(ev.startTime);
        const e = parseLocalDateTime(ev.endTime);
        const idx = dayIndexByStr.get(formatLocalDate(s));
        if (idx === undefined) continue;
        if (ev.allDay) {
          allDay[idx].push(ev);
          anyAllDay = true;
        } else {
          const sMin = getMinutesOfDay(s);
          const eMin = isSameLocalDate(s, e) ? getMinutesOfDay(e) : 1440;
          if (eMin > sMin) {
            timed[idx].push({
              event: ev,
              startMin: sMin,
              endMin: eMin,
              timeRangeLabel: `${minutesToTimeStr(sMin)}–${minutesToTimeStr(eMin)}`,
            });
          }
        }
      } catch {
        // ignore
      }
    }
    return {
      timedFixedByDay: timed,
      allDayFixedByDay: allDay,
      hasAnyAllDay: anyAllDay,
    };
  }, [displayFixedEvents, weekDays]);

  // Scheduled blocks for this week
  const { blocksByDay, dayScheduledMinutes } = useMemo(() => {
    const rawByDay: Array<
      Array<{ block: Block; startMin: number; endMin: number }>
    > = Array.from({ length: 7 }, () => []);
    const totals = Array.from({ length: 7 }, () => 0);
    const dayIndexByStr = new Map(weekDays.map((d, idx) => [d.dateStr, idx]));

    for (const blk of displayBlocks) {
      try {
        const blkTask = taskMap.get(blk.taskId);
        if (blkTask?.courseId && hiddenCourseSet.has(blkTask.courseId)) {
          continue;
        }
        const s = parseLocalDateTime(blk.startTime);
        const e = parseLocalDateTime(blk.endTime);
        const idx = dayIndexByStr.get(formatLocalDate(s));
        if (idx === undefined) continue;
        const sMin = getMinutesOfDay(s);
        const eMin = isSameLocalDate(s, e) ? getMinutesOfDay(e) : 1440;
        if (eMin <= sMin) continue;
        rawByDay[idx].push({ block: blk, startMin: sMin, endMin: eMin });
        totals[idx] += Math.round(eMin - sMin);
      } catch {
        // ignore
      }
    }

    return {
      blocksByDay: rawByDay.map((list) => layoutDayBlocks(list)),
      dayScheduledMinutes: totals,
    };
  }, [displayBlocks, weekDays, taskMap, hiddenCourseSet]);

  // Smart compact range: default 08:00..22:00 (14h * 40px = 560px), auto-expanding smoothly if events exist outside
  const { gridStartMin, gridEndMin, totalGridHeight, hourTicks } = useMemo(() => {
    let minStart = 8 * 60;
    let maxEnd = 22 * 60;

    for (let d = 0; d < 7; d++) {
      for (const c of coursesByDay[d]) {
        minStart = Math.min(minStart, c.startMin);
        maxEnd = Math.max(maxEnd, c.endMin);
      }
      for (const f of timedFixedByDay[d]) {
        minStart = Math.min(minStart, f.startMin);
        maxEnd = Math.max(maxEnd, f.endMin);
      }
      for (const b of blocksByDay[d]) {
        minStart = Math.min(minStart, b.startMin);
        maxEnd = Math.max(maxEnd, b.endMin);
      }
    }

    // Smoothly align to 30-minute boundary (so 22:30 only adds 20px, keeping full day visible on 1366x768)
    const startFloored = Math.max(0, Math.floor(minStart / 60) * 60);
    const endCeiled = Math.min(1440, Math.ceil(maxEnd / 30) * 30);

    const ticks: number[] = [];
    for (
      let m = Math.ceil(startFloored / 60) * 60;
      m <= endCeiled;
      m += 60
    ) {
      ticks.push(m);
    }
    return {
      gridStartMin: startFloored,
      gridEndMin: endCeiled,
      totalGridHeight: (endCeiled - startFloored) * pxPerMin,
      hourTicks: ticks,
    };
  }, [coursesByDay, timedFixedByDay, blocksByDay, pxPerMin]);

  const dailyStartMin = useMemo(() => {
    try {
      return timeStrToMinutes(displayConstraints.dailyStartTime);
    } catch {
      return 8 * 60;
    }
  }, [displayConstraints.dailyStartTime]);

  const dailyEndMin = useMemo(() => {
    try {
      return timeStrToMinutes(displayConstraints.dailyEndTime);
    } catch {
      return 22 * 60 + 30;
    }
  }, [displayConstraints.dailyEndTime]);

  const effectiveDailyCap = useMemo(
    () => getEffectiveMaxDailyMinutes(displayConstraints),
    [displayConstraints],
  );

  // Unavailable slots for this week
  const unavailableByDay = useMemo(() => {
    const map: Array<
      Array<{ id: string; label: string; startMin: number; endMin: number }>
    > = Array.from({ length: 7 }, () => []);
    const expanded = expandUnavailableToIntervals(
      displayConstraints.unavailableSlots,
      weekMonday,
      weekSunday,
    );
    const dayIndexByStr = new Map(weekDays.map((d, idx) => [d.dateStr, idx]));
    for (const item of expanded) {
      const idx = dayIndexByStr.get(formatLocalDate(item.start));
      if (idx === undefined) continue;
      const sMin = getMinutesOfDay(item.start);
      const eMin = isSameLocalDate(item.start, item.end)
        ? getMinutesOfDay(item.end)
        : 1440;
      map[idx].push({
        id: `${item.id}-${idx}-${sMin}`,
        label: item.label,
        startMin: sMin,
        endMin: eMin,
      });
    }
    return map;
  }, [displayConstraints.unavailableSlots, weekMonday, weekSunday, weekDays]);

  // ---------------------------------------------------------------------------
  // Interactive States (Popovers, Modals, Drag/Resize)
  // ---------------------------------------------------------------------------
  const [legendOpen, setLegendOpen] = useState(false);
  const legendRef = useRef<HTMLDivElement | null>(null);
  const [emptyDismissed, setEmptyDismissed] = useState(false);

  const [quickAdd, setQuickAdd] = useState<QuickAddState | null>(null);
  const quickAddRef = useRef<HTMLDivElement | null>(null);

  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  const [actualMinutesInput, setActualMinutesInput] = useState<number>(60);
  const [copyTargetDate, setCopyTargetDate] = useState<string>('');
  const [deleteBlockConfirmId, setDeleteBlockConfirmId] = useState<
    string | null
  >(null);

  const [selectedCourseSlot, setSelectedCourseSlot] = useState<{
    slot: CourseSlot;
    course: Course | undefined;
    startTimeStr: string;
    endTimeStr: string;
  } | null>(null);

  const [clearDayOpen, setClearDayOpen] = useState(false);
  const [clearDayDateStr, setClearDayDateStr] = useState<string>(
    weekDays[0].dateStr,
  );

  const [fixedModalOpen, setFixedModalOpen] = useState(false);
  const [fixedForm, setFixedForm] = useState<FixedEventFormState>({
    id: null,
    title: '',
    type: 'personal',
    date: weekDays[0].dateStr,
    startTime: '14:00',
    endTime: '16:00',
    allDay: false,
    courseId: '',
  });
  const [fixedFormError, setFixedFormError] = useState<string | null>(null);
  const [deleteFixedConfirmId, setDeleteFixedConfirmId] = useState<
    string | null
  >(null);
  const [fixedConflict, setFixedConflict] =
    useState<PendingFixedEventConflict | null>(null);

  // Close legend popover or quick-add popover on outside click / ESC
  useEffect(() => {
    if (!legendOpen && !quickAdd) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (legendOpen && legendRef.current && !legendRef.current.contains(target)) {
        setLegendOpen(false);
      }
      if (
        quickAdd &&
        quickAddRef.current &&
        !quickAddRef.current.contains(target)
      ) {
        setQuickAdd(null);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLegendOpen(false);
        setQuickAdd(null);
      }
    };
    window.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKey);
    };
  }, [legendOpen, quickAdd]);

  // Drag & Resize state (FR-501, FR-502) — synchronous window listeners
  const columnsContainerRef = useRef<HTMLDivElement | null>(null);
  const [dragState, setDragState] = useState<DragState | null>(null);
  const dragStateRef = useRef<DragState | null>(null);
  const cleanupPointerListenersRef = useRef<(() => void) | null>(null);

  const latestDragContextRef = useRef({
    constraints,
    gridStartMin,
    gridEndMin,
    pxPerMin,
    isMobileDayView,
    selectedDayIndex,
    weekDays,
    committedBlocks,
    tasks,
    courses,
    courseSlots,
    fixedEvents,
    settings,
    moveOrResizeBlock,
  });
  latestDragContextRef.current = {
    constraints,
    gridStartMin,
    gridEndMin,
    pxPerMin,
    isMobileDayView,
    selectedDayIndex,
    weekDays,
    committedBlocks,
    tasks,
    courses,
    courseSlots,
    fixedEvents,
    settings,
    moveOrResizeBlock,
  };

  useEffect(() => {
    return () => {
      cleanupPointerListenersRef.current?.();
      cleanupPointerListenersRef.current = null;
    };
  }, []);

  const selectedBlock = useMemo(() => {
    if (!selectedBlockId) return null;
    return displayBlocks.find((b) => b.id === selectedBlockId) ?? null;
  }, [selectedBlockId, displayBlocks]);

  const openBlockDetail = (block: Block) => {
    const dur = Math.max(
      15,
      Math.round(minutesBetween(block.startTime, block.endTime)),
    );
    setActualMinutesInput(block.actualMinutes ?? dur);
    try {
      const nextDay = addDays(parseLocalDateTime(block.startTime), 1);
      setCopyTargetDate(formatLocalDate(nextDay));
    } catch {
      setCopyTargetDate(weekDays[0].dateStr);
    }
    setQuickAdd(null);
    setSelectedBlockId(block.id);
  };

  // Click empty calendar time cell -> open Quick-Add Popover prefilled with date & time
  const handleEmptyCellClick = (
    e: React.MouseEvent<HTMLDivElement>,
    dayIdx: number,
  ) => {
    if (isPreviewMode) {
      toast.info('当前正在预览草稿方案，请先确认或放弃待确认方案后再新建');
      return;
    }
    if (dragStateRef.current) return;

    const colRect = e.currentTarget.getBoundingClientRect();
    const clickOffsetY = e.clientY - colRect.top;
    const rawMin = gridStartMin + clickOffsetY / pxPerMin;
    const step = 30;
    const snappedStart = clamp(
      Math.floor(rawMin / step) * step,
      gridStartMin,
      Math.max(gridStartMin, gridEndMin - 60),
    );
    const snappedEnd = clamp(snappedStart + 60, snappedStart + 30, 1440);
    const dateStr = weekDays[dayIdx].dateStr;

    setQuickAdd({
      dayIndex: dayIdx,
      dateStr,
      startMin: snappedStart,
      endMin: snappedEnd,
      anchorX: e.clientX,
      anchorY: e.clientY,
      tab: 'fixed',
      fixedTitle: '',
      fixedType: 'personal',
      fixedAllDay: false,
      fixedCourseId: '',
      taskTitle: '',
      taskCourseId: '',
      taskMinutes: 60,
      taskPriority: 'medium',
      taskHasDeadline: true,
      taskDeadlineDate: dateStr,
      error: null,
    });
  };

  const openQuickAddForSlot = (
    dayIdx: number,
    startMin: number,
    endMin: number,
    tab: 'fixed' | 'task' = 'fixed',
  ) => {
    if (isPreviewMode) {
      toast.info('当前正在预览草稿方案，请先确认或放弃待确认方案后再新建');
      return;
    }
    const dateStr = weekDays[clamp(dayIdx, 0, 6)].dateStr;
    const dur = Math.max(30, Math.min(240, endMin - startMin));
    setQuickAdd({
      dayIndex: clamp(dayIdx, 0, 6),
      dateStr,
      startMin,
      endMin,
      anchorX: 24,
      anchorY: 160,
      tab,
      fixedTitle: '',
      fixedType: 'personal',
      fixedAllDay: false,
      fixedCourseId: '',
      taskTitle: '',
      taskCourseId: '',
      taskMinutes: dur,
      taskPriority: 'medium',
      taskHasDeadline: true,
      taskDeadlineDate: dateStr,
      error: null,
    });
  };

  const handleQuickToggleBlockComplete = (block: Block) => {
    if (isPreviewMode) return;
    const taskTitle = taskMap.get(block.taskId)?.title ?? '排程块';
    if (block.status === 'completed') {
      uncompleteBlock(block.id);
      toast.withUndo(`已取消「${taskTitle}」完成状态`, () => {
        const res = undoLastSnapshot();
        if (res.ok) toast.info('已恢复完成状态');
      });
    } else {
      const plannedDur = Math.max(
        15,
        Math.round(minutesBetween(block.startTime, block.endTime)),
      );
      completeBlock(block.id, block.actualMinutes ?? plannedDur);
      toast.withUndo(`已打卡完成「${taskTitle}」`, () => {
        const res = undoLastSnapshot();
        if (res.ok) toast.info('已撤销打卡');
      });
    }
  };

  const handleQuickAddSubmit = (autoScheduleTask = false) => {
    if (!quickAdd) return;

    if (quickAdd.tab === 'fixed') {
      const title = quickAdd.fixedTitle.trim();
      if (!title) {
        setQuickAdd((q) => (q ? { ...q, error: '请输入占位标题' } : q));
        return;
      }
      if (!quickAdd.fixedAllDay && quickAdd.endMin <= quickAdd.startMin) {
        setQuickAdd((q) => (q ? { ...q, error: '结束时间需晚于开始时间' } : q));
        return;
      }
      const startIso = quickAdd.fixedAllDay
        ? `${quickAdd.dateStr}T00:00:00`
        : `${quickAdd.dateStr}T${minutesToTimeStr(quickAdd.startMin)}:00`;
      const endIso = quickAdd.fixedAllDay
        ? `${quickAdd.dateStr}T23:59:00`
        : `${quickAdd.dateStr}T${minutesToTimeStr(quickAdd.endMin)}:00`;

      const eventData: Omit<FixedEvent, 'id'> = {
        title,
        type: quickAdd.fixedType,
        startTime: startIso,
        endTime: endIso,
        allDay: quickAdd.fixedAllDay,
        source: 'manual',
        courseId: quickAdd.fixedCourseId || null,
      };

      const nextFixedEvents: FixedEvent[] = [
        ...fixedEvents,
        { ...eventData, id: `fe-preview-${Date.now()}` },
      ];
      const { conflictingBlockIds, lockedConflictingBlockIds } =
        findConflictsForState({ fixedEvents: nextFixedEvents });

      setQuickAdd(null);

      if (conflictingBlockIds.length > 0) {
        setFixedConflict({
          mode: 'add',
          eventData,
          nextFixedEvents,
          conflictingBlockIds,
          lockedConflictingBlockIds,
        });
        return;
      }

      addFixedEvent(eventData);
      toast.success(`已添加固定占位「${title}」`);
      return;
    }

    // Quick-add Task tab
    const title = quickAdd.taskTitle.trim();
    if (!title) {
      setQuickAdd((q) => (q ? { ...q, error: '请输入任务名称' } : q));
      return;
    }
    const estMins = Math.max(15, Math.round(quickAdd.taskMinutes || 60));
    addTask({
      title,
      courseId: quickAdd.taskCourseId || null,
      deadline: quickAdd.taskHasDeadline
        ? `${quickAdd.taskDeadlineDate || quickAdd.dateStr}T23:59:00`
        : null,
      estimatedMinutes: estMins,
      splittable: estMins > 60,
      priority: quickAdd.taskPriority,
      timePreference: 'any',
      notes: '',
    });
    setQuickAdd(null);

    if (autoScheduleTask) {
      generatePlan();
      toast.info(`已创建任务「${title}」并生成排程预览`);
    } else {
      toast.success(`已加入任务池：「${title}」（${estMins} 分钟）`);
    }
  };

  // Synchronous Pointer Drag / Resize Handlers (FR-501, FR-502)
  const startBlockPointerInteraction = (
    e: React.PointerEvent,
    block: Block,
    mode: 'move' | 'resize',
  ) => {
    if (e.button !== 0) return;
    e.stopPropagation();

    if (isPreviewMode) {
      if (mode === 'move') {
        openBlockDetail(block);
      } else {
        toast.info('当前处于草稿预览模式，请先确认或放弃待确认方案后再编辑');
      }
      return;
    }

    if (block.status === 'completed') {
      if (mode === 'move') openBlockDetail(block);
      return;
    }

    const startDt = parseLocalDateTime(block.startTime);
    const endDt = parseLocalDateTime(block.endTime);
    const startMin = getMinutesOfDay(startDt);
    const endMin = isSameLocalDate(startDt, endDt)
      ? getMinutesOfDay(endDt)
      : 1440;
    const durationMin = Math.max(15, endMin - startMin);
    const dayIdx = weekDays.findIndex(
      (d) => d.dateStr === formatLocalDate(startDt),
    );
    if (dayIdx === -1) return;

    const rect = columnsContainerRef.current?.getBoundingClientRect();
    const pointerYMin = rect
      ? gridStartMin + (e.clientY - rect.top) / pxPerMin
      : startMin;
    const pointerOffsetMin = clamp(pointerYMin - startMin, 0, durationMin);

    const initialDrag: DragState = {
      mode,
      block,
      originClientX: e.clientX,
      originClientY: e.clientY,
      pointerOffsetMin,
      durationMin,
      hasMoved: false,
      targetDayIndex: dayIdx,
      targetStartMin: startMin,
      targetEndMin: endMin,
      validation: { valid: true, violations: [] },
    };

    cleanupPointerListenersRef.current?.();
    cleanupPointerListenersRef.current = null;

    dragStateRef.current = initialDrag;
    const cachedContainerRect =
      columnsContainerRef.current?.getBoundingClientRect() ?? null;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const current = dragStateRef.current;
      if (!current) return;
      const containerRect =
        cachedContainerRect ??
        columnsContainerRef.current?.getBoundingClientRect();
      if (!containerRect || containerRect.width <= 0) return;

      const dx = moveEvent.clientX - current.originClientX;
      const dy = moveEvent.clientY - current.originClientY;
      const movedEnough = current.hasMoved || Math.hypot(dx, dy) > 4;
      if (!movedEnough) return;

      const ctx = latestDragContextRef.current;
      const gran = Math.max(5, ctx.constraints.slotGranularityMinutes || 15);
      const currPointerYMin =
        ctx.gridStartMin +
        (moveEvent.clientY - containerRect.top) / ctx.pxPerMin;

      let nextDayIndex = current.targetDayIndex;
      let nextStartMin = current.targetStartMin;
      let nextEndMin = current.targetEndMin;

      if (current.mode === 'move') {
        if (ctx.isMobileDayView) {
          nextDayIndex = ctx.selectedDayIndex;
        } else {
          const colWidth = containerRect.width / 7;
          nextDayIndex = clamp(
            Math.floor((moveEvent.clientX - containerRect.left) / colWidth),
            0,
            6,
          );
        }
        const rawStart = currPointerYMin - current.pointerOffsetMin;
        nextStartMin = clamp(
          snapToStep(rawStart, gran),
          ctx.gridStartMin,
          Math.max(ctx.gridStartMin, ctx.gridEndMin - current.durationMin),
        );
        nextEndMin = nextStartMin + current.durationMin;
      } else {
        const minResizeEnd = current.targetStartMin + gran;
        nextEndMin = clamp(
          snapToStep(currPointerYMin, gran),
          minResizeEnd,
          ctx.gridEndMin,
        );
      }

      if (
        current.hasMoved &&
        nextDayIndex === current.targetDayIndex &&
        nextStartMin === current.targetStartMin &&
        nextEndMin === current.targetEndMin
      ) {
        return;
      }

      const targetDate = ctx.weekDays[nextDayIndex].date;
      const newStartIso = formatLocalDateTime(
        combineDateAndTime(targetDate, minutesToTimeStr(nextStartMin)),
      );
      const newEndIso = formatLocalDateTime(
        combineDateAndTime(targetDate, minutesToTimeStr(nextEndMin)),
      );

      const validation = validateSingleBlockMove({
        blockId: current.block.id,
        newStart: newStartIso,
        newEnd: newEndIso,
        blocks: ctx.committedBlocks,
        tasks: ctx.tasks,
        courses: ctx.courses,
        courseSlots: ctx.courseSlots,
        fixedEvents: ctx.fixedEvents,
        settings: ctx.settings,
        constraints: ctx.constraints,
        now: new Date(),
      });

      const nextDrag: DragState = {
        ...current,
        hasMoved: true,
        targetDayIndex: nextDayIndex,
        targetStartMin: nextStartMin,
        targetEndMin: nextEndMin,
        validation,
      };
      dragStateRef.current = nextDrag;
      setDragState(nextDrag);
    };

    const detachListeners = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      if (cleanupPointerListenersRef.current === detachListeners) {
        cleanupPointerListenersRef.current = null;
      }
    };

    const handlePointerCancel = () => {
      detachListeners();
      const wasMoved = dragStateRef.current?.hasMoved ?? false;
      dragStateRef.current = null;
      if (wasMoved) {
        setDragState(null);
      }
    };

    const handlePointerUp = () => {
      detachListeners();
      const current = dragStateRef.current;
      dragStateRef.current = null;
      if (current?.hasMoved) {
        setDragState(null);
      }
      if (!current) return;

      if (!current.hasMoved) {
        if (current.mode === 'move') {
          openBlockDetail(current.block);
        }
        return;
      }

      const ctx = latestDragContextRef.current;
      const targetDate = ctx.weekDays[current.targetDayIndex].date;
      const newStartIso = formatLocalDateTime(
        combineDateAndTime(targetDate, minutesToTimeStr(current.targetStartMin)),
      );
      const newEndIso = formatLocalDateTime(
        combineDateAndTime(targetDate, minutesToTimeStr(current.targetEndMin)),
      );

      if (
        newStartIso === current.block.startTime &&
        newEndIso === current.block.endTime
      ) {
        return;
      }

      if (!current.validation.valid) {
        const reason =
          current.validation.violations[0]?.message ??
          '目标位置违反硬约束，无法放下';
        toast.error(reason, '无法放置', 4000);
        return;
      }

      const res = ctx.moveOrResizeBlock(
        current.block.id,
        newStartIso,
        newEndIso,
      );
      if (res.ok) {
        toast.withUndo(
          current.mode === 'resize'
            ? '已调整时长并自动锁定'
            : '已移动排程块并自动锁定',
          () => {
            const u = useAppStore.getState().undoLastSnapshot();
            if (u.ok) toast.info('已撤销块位置调整');
          },
        );
      } else {
        toast.error(res.error ?? '目标位置违反硬约束', '放置被拒绝');
      }
    };

    cleanupPointerListenersRef.current = detachListeners;
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
  };

  // Fixed event modal helpers
  const openNewFixedEventModal = (defaultDateStr?: string) => {
    setFixedForm({
      id: null,
      title: '',
      type: 'personal',
      date: defaultDateStr ?? weekDays[0].dateStr,
      startTime: '14:00',
      endTime: '16:00',
      allDay: false,
      courseId: '',
    });
    setFixedFormError(null);
    setFixedModalOpen(true);
  };

  const openEditFixedEventModal = (ev: FixedEvent) => {
    let date = weekDays[0].dateStr;
    let startTime = '14:00';
    let endTime = '16:00';
    try {
      const s = parseLocalDateTime(ev.startTime);
      const e = parseLocalDateTime(ev.endTime);
      date = formatLocalDate(s);
      startTime = `${String(s.getHours()).padStart(2, '0')}:${String(s.getMinutes()).padStart(2, '0')}`;
      endTime = `${String(e.getHours()).padStart(2, '0')}:${String(e.getMinutes()).padStart(2, '0')}`;
    } catch {
      // fallback
    }
    setFixedForm({
      id: ev.id,
      title: ev.title,
      type: ev.type,
      date,
      startTime,
      endTime,
      allDay: ev.allDay,
      courseId: ev.courseId ?? '',
    });
    setFixedFormError(null);
    setFixedModalOpen(true);
  };

  const handleSubmitFixedEvent = () => {
    const cleanTitle = fixedForm.title.trim();
    if (!cleanTitle) {
      setFixedFormError('请填写固定事件标题');
      return;
    }
    if (!fixedForm.date) {
      setFixedFormError('请选择日期');
      return;
    }

    let startIso: string;
    let endIso: string;
    if (fixedForm.allDay) {
      startIso = `${fixedForm.date}T00:00:00`;
      endIso = `${fixedForm.date}T23:59:00`;
    } else {
      try {
        const sMin = timeStrToMinutes(fixedForm.startTime);
        const eMin = timeStrToMinutes(fixedForm.endTime);
        if (eMin <= sMin) {
          setFixedFormError('结束时间必须晚于开始时间');
          return;
        }
      } catch {
        setFixedFormError('请输入有效的起止时间');
        return;
      }
      startIso = `${fixedForm.date}T${fixedForm.startTime}:00`;
      endIso = `${fixedForm.date}T${fixedForm.endTime}:00`;
    }

    const eventData: Omit<FixedEvent, 'id'> = {
      title: cleanTitle,
      type: fixedForm.type,
      startTime: startIso,
      endTime: endIso,
      allDay: fixedForm.allDay,
      source: 'manual',
      courseId: fixedForm.courseId || null,
    };

    const tempId = fixedForm.id ?? `fe-preview-${Date.now()}`;
    const nextFixedEvents: FixedEvent[] = fixedForm.id
      ? fixedEvents.map((fe) =>
          fe.id === fixedForm.id ? { ...eventData, id: fe.id } : fe,
        )
      : [...fixedEvents, { ...eventData, id: tempId }];

    const { conflictingBlockIds, lockedConflictingBlockIds } =
      findConflictsForState({ fixedEvents: nextFixedEvents });

    if (conflictingBlockIds.length > 0) {
      setFixedModalOpen(false);
      setFixedConflict({
        mode: fixedForm.id ? 'edit' : 'add',
        eventData,
        eventId: fixedForm.id ?? undefined,
        nextFixedEvents,
        conflictingBlockIds,
        lockedConflictingBlockIds,
      });
      return;
    }

    if (fixedForm.id) {
      updateFixedEvent(fixedForm.id, eventData);
      toast.success(`已更新固定事件「${cleanTitle}」`);
    } else {
      addFixedEvent(eventData);
      toast.success(`已添加固定事件「${cleanTitle}」`);
    }
    setFixedModalOpen(false);
  };

  const handleResolveFixedConflictLocalReschedule = () => {
    if (!fixedConflict) return;
    const actionName =
      fixedConflict.mode === 'add'
        ? `新增固定事件「${fixedConflict.eventData.title}」并局部重排`
        : `更新固定事件「${fixedConflict.eventData.title}」并局部重排`;
    previewLocalReschedule(
      actionName,
      { fixedEvents: fixedConflict.nextFixedEvents },
      new Date(),
      [
        `${fixedConflict.mode === 'add' ? '新增' : '更新'}固定事件：${fixedConflict.eventData.title}（${formatBlockTimeRange(fixedConflict.eventData.startTime, fixedConflict.eventData.endTime)}）`,
      ],
    );
    setFixedConflict(null);
    toast.info('已触发局部重排，请核对前后对比后确认生效');
  };

  const handleResolveFixedConflictNeedsReview = () => {
    if (!fixedConflict) return;
    if (fixedConflict.mode === 'edit' && fixedConflict.eventId) {
      updateFixedEvent(fixedConflict.eventId, fixedConflict.eventData);
    } else {
      addFixedEvent(fixedConflict.eventData);
    }
    markBlocksNeedsReview(fixedConflict.conflictingBlockIds);
    toast.warning(
      `已保存固定事件，并将 ${fixedConflict.conflictingBlockIds.length} 个冲突块标为「需复核」`,
    );
    setFixedConflict(null);
  };

  const nowMinutes = getMinutesOfDay(today);
  const nowInGrid = nowMinutes >= gridStartMin && nowMinutes <= gridEndMin;

  const clearDayTargetCount = useMemo(() => {
    return committedBlocks.filter((b) => {
      if (b.status === 'completed') return false;
      try {
        return (
          formatLocalDate(parseLocalDateTime(b.startTime)) === clearDayDateStr
        );
      } catch {
        return false;
      }
    }).length;
  }, [committedBlocks, clearDayDateStr]);

  const showEmptyWelcome =
    !emptyDismissed &&
    courses.length === 0 &&
    tasks.length === 0 &&
    displayBlocks.length === 0 &&
    displayFixedEvents.length === 0;

  // Quick-add popover strictly clamped inside viewport on desktop, bottom-sheet on mobile
  const quickAddStyle = useMemo<React.CSSProperties>(() => {
    if (!quickAdd || typeof window === 'undefined') return {};
    if (isMobile) {
      return {
        left: '12px',
        right: '12px',
        bottom: 'calc(max(12px, env(safe-area-inset-bottom)) + 64px)',
        width: 'auto',
        maxHeight: '72dvh',
      };
    }
    const popW = 324;
    const maxLeft = Math.max(16, window.innerWidth - 340);
    const maxTop = Math.max(74, window.innerHeight - 360);
    const left = clamp(quickAdd.anchorX + 12, 16, maxLeft);
    const top = clamp(quickAdd.anchorY - 40, 74, maxTop);
    return {
      left: `${left}px`,
      top: `${top}px`,
      width: `${popW}px`,
      maxHeight: 'calc(100vh - 96px)',
    };
  }, [quickAdd, isMobile]);

  const visibleDays = useMemo(() => {
    if (isMobileDayView) {
      const idx = clamp(selectedDayIndex, 0, 6);
      return [{ day: weekDays[idx], dayIdx: idx }];
    }
    return weekDays.map((day, dayIdx) => ({ day, dayIdx }));
  }, [isMobileDayView, selectedDayIndex, weekDays]);

  const timeGutterWidth = isMobileDayView ? 52 : isMobile ? 42 : 64;
  const activeDay = weekDays[clamp(selectedDayIndex, 0, 6)];
  const activeDayMins = dayScheduledMinutes[clamp(selectedDayIndex, 0, 6)];
  const activeDayOverCap = activeDayMins > effectiveDailyCap;

  const renderLegendPopover = () => (
    <div className="lg-popover lg-animate-scale absolute top-full right-0 z-50 mt-1.5 w-64 max-w-[calc(100vw-28px)] space-y-3 p-3.5 text-left md:right-auto md:left-1.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold lg-text-primary">
          日程状态图例
        </span>
        <button
          type="button"
          onClick={() => setLegendOpen(false)}
          className="lg-btn lg-btn-ghost h-5 w-5 rounded p-0"
          aria-label="关闭图例"
        >
          <X className="h-3 w-3" />
        </button>
      </div>

      <div className="grid grid-cols-2 gap-1.5 text-[11px]">
        <span className="inline-flex items-center gap-1.5 lg-text-secondary">
          <span className="lg-course-block inline-block h-3 w-4 rounded-xs" />
          固定课程
        </span>
        <span className="inline-flex items-center gap-1.5 lg-text-secondary">
          <span className="lg-fixed-block inline-block h-3 w-4 rounded-xs" />
          固定占位
        </span>
        <span className="inline-flex items-center gap-1.5 lg-text-secondary">
          <span className="lg-fixed-block lg-fixed-block-exam inline-block h-3 w-4 rounded-xs" />
          考试日程
        </span>
        {BLOCK_STATUS_ORDER.map((status) => {
          const meta = BLOCK_STATUS_META[status];
          return (
            <span
              key={status}
              className="inline-flex items-center gap-1.5 lg-text-secondary"
            >
              <span
                className={`lg-block ${meta.blockClass} inline-block h-3 w-4 rounded-xs`}
              />
              {meta.label}
            </span>
          );
        })}
      </div>

      <div className="lg-divider space-y-1 border-t pt-2.5 text-[11px] lg-text-muted">
        <div>
          可用窗口：{displayConstraints.dailyStartTime} –{' '}
          {displayConstraints.dailyEndTime}
        </div>
        <div>每日有效上限：{formatHoursCompact(effectiveDailyCap)}h</div>
        <div>提示：点击空白处快速新建 · 拖拽改时段 · 拖底边改时长</div>
      </div>

      <div className="lg-divider flex flex-wrap items-center gap-1.5 border-t pt-2.5">
        <GlassButton
          variant="secondary"
          size="xs"
          disabled={isPreviewMode}
          icon={<Eraser className="h-3 w-3" />}
          onClick={() => {
            setLegendOpen(false);
            setClearDayDateStr(activeDay.dateStr);
            setClearDayOpen(true);
          }}
        >
          清空某天
        </GlassButton>
        <GlassButton
          variant="ghost"
          size="xs"
          icon={<Settings2 className="h-3 w-3" />}
          onClick={() => {
            setLegendOpen(false);
            onOpenConstraints();
          }}
        >
          约束设置
        </GlassButton>
      </div>
    </div>
  );

  return (
    <div
      className={`lg-mobile-calendar-shell relative flex h-full w-full min-w-0 flex-col overflow-hidden pr-2.5 pl-2.5 transition-[padding-left] duration-200 md:pt-[68px] md:pr-3 md:pb-3 md:pl-3 ${
        sidebarOpen ? 'lg:pl-[308px]' : ''
      }`}
    >
      {/* Subtle draft-preview top accent bar */}
      {isPreviewMode && (
        <div
          className="fixed inset-x-0 top-0 z-40 h-[2.5px] w-full bg-[#007AFF] dark:bg-[#0A84FF]"
          aria-hidden="true"
        />
      )}

      {/* Clean Apple macOS Tahoe Rounded Calendar Workspace Card sitting cleanly beside floating sidebar & below floating top islands */}
      <div className="lg-calendar-card relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[20px]">
        {/* Mobile Agenda / Single-Day / Week Header & Horizontal Mon-Sun Pill Selector (< 768px) */}
        {isMobile ? (
          <div
            className="lg-divider z-20 shrink-0 border-b"
            style={{ backgroundColor: 'var(--lg-calendar-header-bg)' }}
          >
            {/* Compact Utility Strip: Selected Day Meta + 今日/时间轴/周 Toggle + Quick Actions */}
            <div className="flex items-center justify-between gap-1.5 px-3 pt-2.5 pb-1.5">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[13px] font-semibold tracking-tight tabular-nums lg-text-primary">
                  {isMobileSingleDayHeader
                    ? `${activeDay.monthDay} · ${activeDay.label}`
                    : `第 ${selectedWeek} 周`}
                </span>
                {isMobileSingleDayHeader && (
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold tabular-nums ${
                      activeDayOverCap
                        ? 'bg-[#FF3B30]/14 text-[#C92218] dark:bg-[#FF453A]/20 dark:text-[#FF8A82]'
                        : 'bg-[#007AFF]/10 text-[#0066D6] dark:bg-[#0A84FF]/20 dark:text-[#66B2FF]'
                    }`}
                  >
                    {formatHoursCompact(activeDayMins)}/
                    {formatHoursCompact(effectiveDailyCap)}h
                  </span>
                )}
              </div>

              <div
                ref={legendRef}
                className="relative flex shrink-0 items-center gap-1"
              >
                <div
                  role="group"
                  aria-label="切换今日、时间轴或周视图"
                  className="lg-nav-track inline-flex rounded-full p-0.5"
                >
                  <button
                    type="button"
                    aria-pressed={mobileViewMode === 'agenda'}
                    onClick={() => setMobileViewMode('agenda')}
                    className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap transition-all ${
                      mobileViewMode === 'agenda'
                        ? 'lg-nav-pill-active'
                        : 'lg-text-secondary'
                    }`}
                  >
                    今日
                  </button>
                  <button
                    type="button"
                    aria-pressed={mobileViewMode === 'day'}
                    onClick={() => setMobileViewMode('day')}
                    className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap transition-all ${
                      mobileViewMode === 'day'
                        ? 'lg-nav-pill-active'
                        : 'lg-text-secondary'
                    }`}
                  >
                    时间轴
                  </button>
                  <button
                    type="button"
                    aria-pressed={mobileViewMode === 'week'}
                    onClick={() => setMobileViewMode('week')}
                    className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap transition-all ${
                      mobileViewMode === 'week'
                        ? 'lg-nav-pill-active'
                        : 'lg-text-secondary'
                    }`}
                  >
                    周
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setLegendOpen((v) => !v)}
                  title="状态图例与快捷操作"
                  aria-label="状态图例"
                  className={`lg-btn h-7 w-7 rounded-full p-0 ${
                    legendOpen ? 'lg-btn-secondary' : 'lg-btn-ghost'
                  }`}
                >
                  <HelpCircle className="h-3.5 w-3.5" />
                </button>

                {legendOpen && renderLegendPopover()}
              </div>
            </div>

            {/* Horizontal 7-Day Mon-Sun Pill Selector Strip (Agenda & Single-Day Timeline Modes) */}
            {isMobileSingleDayHeader ? (
              <div
                role="tablist"
                aria-label="选择星期"
                className="grid grid-cols-7 gap-1 px-2 pb-2"
              >
                {weekDays.map((day, idx) => {
                  const isToday = isSameLocalDate(day.date, today);
                  const isSelected = idx === selectedDayIndex;
                  const hasScheduled = blocksByDay[idx].length > 0;
                  const hasCourses = coursesByDay[idx].length > 0;

                  return (
                    <button
                      key={day.dateStr}
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      aria-label={`${day.label} ${day.monthDay}`}
                      onClick={() => setSelectedDayIndex(idx)}
                      className={`flex min-h-[54px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-2xl py-1 transition-colors ${
                        isSelected
                          ? 'bg-[#007AFF]/10 dark:bg-[#0A84FF]/18'
                          : 'hover:bg-black/[0.03] dark:hover:bg-white/[0.05]'
                      }`}
                    >
                      <span
                        className={`text-[10px] leading-none font-medium ${
                          isSelected || isToday
                            ? 'font-semibold text-[#007AFF] dark:text-[#66B2FF]'
                            : 'lg-text-muted'
                        }`}
                      >
                        {WEEKDAY_SHORT_CHARS[idx]}
                      </span>
                      <span
                        className={`mt-0.5 inline-flex h-7 w-7 items-center justify-center rounded-full text-[13px] font-semibold tabular-nums transition-all ${
                          isSelected
                            ? 'bg-[#007AFF] text-white shadow-[0_2px_8px_rgba(0,122,255,0.42)] dark:bg-[#0A84FF]'
                            : isToday
                              ? 'bg-[#007AFF]/12 text-[#007AFF] dark:bg-[#0A84FF]/22 dark:text-[#66B2FF]'
                              : 'lg-text-primary'
                        }`}
                      >
                        {day.dayNum}
                      </span>
                      <span className="mt-0.5 flex h-1.5 items-center justify-center gap-0.5">
                        {isToday && (
                          <span
                            className="h-1.5 w-1.5 rounded-full bg-[#FF3B30] dark:bg-[#FF453A]"
                            title="今天"
                          />
                        )}
                        {hasScheduled ? (
                          <span
                            className="h-1 w-1 rounded-full bg-[#007AFF] dark:bg-[#66B2FF]"
                            title="有排程块"
                          />
                        ) : hasCourses ? (
                          <span
                            className="h-1 w-1 rounded-full bg-black/25 dark:bg-white/30"
                            title="有课程"
                          />
                        ) : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : (
              /* Compact 7-Column Weekday Header in Mobile Week-Glance Mode */
              <div
                className="lg-divider grid border-t"
                style={{
                  gridTemplateColumns: `${timeGutterWidth}px repeat(7, minmax(0, 1fr))`,
                }}
              >
                <div className="lg-divider border-r py-1.5" />
                {weekDays.map((day, idx) => {
                  const isToday = isSameLocalDate(day.date, today);
                  return (
                    <button
                      key={day.dateStr}
                      type="button"
                      onClick={() => {
                        setSelectedDayIndex(idx);
                        setMobileViewMode('day');
                      }}
                      className="lg-divider flex min-w-0 cursor-pointer flex-col items-center justify-center border-r py-1.5 last:border-r-0"
                      style={
                        isToday
                          ? { backgroundColor: 'var(--lg-today-col-bg)' }
                          : undefined
                      }
                    >
                      <span
                        className={`text-[10px] font-medium ${
                          isToday
                            ? 'font-semibold text-[#007AFF] dark:text-[#0A84FF]'
                            : 'lg-text-muted'
                        }`}
                      >
                        {WEEKDAY_SHORT_CHARS[idx]}
                      </span>
                      <span
                        className={`mt-0.5 inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-semibold tabular-nums ${
                          isToday
                            ? 'bg-[#007AFF] text-white dark:bg-[#0A84FF]'
                            : 'lg-text-primary'
                        }`}
                      >
                        {day.dayNum}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          /* Crisp Pinned 7-Day Weekday Header (Desktop >= 768px — 100% unchanged) */
          <div
            className="lg-divider z-20 grid shrink-0 border-b"
            style={{
              gridTemplateColumns: '64px repeat(7, minmax(0, 1fr))',
              backgroundColor: 'var(--lg-calendar-header-bg)',
            }}
          >
            {/* Left Corner Micro Action Icons (新增占位 / 清空某天 / 图例?) */}
            <div
              ref={legendRef}
              className="lg-divider relative flex items-center justify-center gap-0.5 border-r px-0.5 py-2"
            >
              <button
                type="button"
                disabled={isPreviewMode}
                onClick={() => openNewFixedEventModal(weekDays[0].dateStr)}
                title="新增固定占位事件"
                aria-label="新增固定占位"
                className="lg-btn lg-btn-ghost h-5 w-5 rounded-md p-0"
              >
                <CalendarPlus className="h-3 w-3" />
              </button>
              <button
                type="button"
                disabled={isPreviewMode}
                onClick={() => {
                  setClearDayDateStr(weekDays[0].dateStr);
                  setClearDayOpen(true);
                }}
                title="清空某天未完成排程"
                aria-label="清空某天"
                className="lg-btn lg-btn-ghost h-5 w-5 rounded-md p-0"
              >
                <Eraser className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => setLegendOpen((v) => !v)}
                title="状态图例"
                aria-label="状态图例"
                className={`lg-btn h-5 w-5 rounded-md p-0 ${
                  legendOpen ? 'lg-btn-secondary' : 'lg-btn-ghost'
                }`}
              >
                <HelpCircle className="h-3 w-3" />
              </button>

              {legendOpen && renderLegendPopover()}
            </div>

            {/* 7 Crisp Day Column Headers */}
            {weekDays.map((day, idx) => {
              const isToday = isSameLocalDate(day.date, today);
              const dayMins = dayScheduledMinutes[idx];
              const ratio =
                effectiveDailyCap > 0
                  ? Math.min(1, dayMins / effectiveDailyCap)
                  : 0;
              const overCap = dayMins > effectiveDailyCap;

              return (
                <div
                  key={day.dateStr}
                  className="lg-divider flex min-w-0 flex-col items-center justify-center border-r px-1 py-2 last:border-r-0"
                  style={
                    isToday
                      ? { backgroundColor: 'var(--lg-today-col-bg)' }
                      : undefined
                  }
                >
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`text-xs font-medium ${
                        isToday
                          ? 'font-semibold text-[#007AFF] dark:text-[#0A84FF]'
                          : 'lg-text-secondary'
                      }`}
                    >
                      {day.label}
                    </span>
                    <span
                      className={`inline-flex h-6 min-w-[24px] items-center justify-center rounded-full px-1 text-xs font-semibold tabular-nums ${
                        isToday
                          ? 'bg-[#007AFF] text-white dark:bg-[#0A84FF]'
                          : 'lg-text-primary'
                      }`}
                    >
                      {day.dayNum}
                    </span>
                  </div>

                  {/* Subtle Daily Load Micro-Bar + Compact Hours Readout */}
                  <div
                    className="mt-1 flex items-center gap-1.5"
                    title={`${day.monthDay} 已排 ${formatHoursCompact(dayMins)}h / 有效上限 ${formatHoursCompact(effectiveDailyCap)}h`}
                  >
                    <div className="h-1 w-9 overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.12]">
                      <div
                        className={`h-full rounded-full transition-all duration-200 ${
                          overCap
                            ? 'bg-[#FF3B30] dark:bg-[#FF453A]'
                            : ratio > 0.8
                              ? 'bg-[#FF9500] dark:bg-[#FF9F0A]'
                              : 'bg-[#007AFF] dark:bg-[#0A84FF]'
                        }`}
                        style={{ width: `${Math.round(ratio * 100)}%` }}
                      />
                    </div>
                    <span
                      className={`text-[10px] leading-none tabular-nums ${
                        overCap
                          ? 'font-semibold text-[#FF3B30] dark:text-[#FF453A]'
                          : 'lg-text-muted'
                      }`}
                    >
                      {formatHoursCompact(dayMins)}/
                      {formatHoursCompact(effectiveDailyCap)}h
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {isMobileAgendaView ? (
          <MobileAgendaView
            day={activeDay}
            isToday={isSameLocalDate(activeDay.date, today)}
            nowMinutes={nowMinutes}
            dailyStartMin={dailyStartMin}
            dailyEndMin={dailyEndMin}
            effectiveDailyCap={effectiveDailyCap}
            dayScheduledMinutes={activeDayMins}
            isPreviewMode={isPreviewMode}
            courses={coursesByDay[clamp(selectedDayIndex, 0, 6)]}
            timedFixed={timedFixedByDay[clamp(selectedDayIndex, 0, 6)]}
            allDayFixed={allDayFixedByDay[clamp(selectedDayIndex, 0, 6)]}
            blocks={blocksByDay[clamp(selectedDayIndex, 0, 6)]}
            unavailable={unavailableByDay[clamp(selectedDayIndex, 0, 6)]}
            courseMap={courseMap}
            taskMap={taskMap}
            onSelectCourseSlot={(item) => {
              setQuickAdd(null);
              setSelectedCourseSlot(item);
            }}
            onSelectFixedEvent={(ev) => {
              setQuickAdd(null);
              openEditFixedEventModal(ev);
            }}
            onSelectBlock={(blk) => openBlockDetail(blk)}
            onQuickToggleBlockComplete={handleQuickToggleBlockComplete}
            onScheduleGap={(startMin, endMin) =>
              openQuickAddForSlot(selectedDayIndex, startMin, endMin, 'fixed')
            }
            onOpenNewFixedEvent={() => openNewFixedEventModal(activeDay.dateStr)}
            onQuickAddTask={() =>
              openQuickAddForSlot(
                selectedDayIndex,
                clamp(dailyStartMin, 8 * 60, 20 * 60),
                clamp(dailyStartMin + 90, 9 * 60, 21 * 60 + 30),
                'task',
              )
            }
            onSwitchToTimeline={() => setMobileViewMode('day')}
          />
        ) : (
          <>
            {/* All-Day Fixed Events Row (pinned cleanly below header when present) */}
            {hasAnyAllDay &&
              (!isMobileDayView ||
                allDayFixedByDay[clamp(selectedDayIndex, 0, 6)].length > 0) && (
                <div
                  className="lg-divider grid shrink-0 border-b bg-black/[0.02] dark:bg-white/[0.03]"
                  style={{
                    gridTemplateColumns: `${timeGutterWidth}px repeat(${visibleDays.length}, minmax(0, 1fr))`,
                  }}
                >
                  <div className="lg-divider flex items-center justify-center border-r px-1 py-1 text-[10px] lg-text-muted">
                    全天
                  </div>
                  {visibleDays.map(({ day, dayIdx }) => (
                    <div
                      key={day.dateStr}
                      className="lg-divider flex min-w-0 flex-col gap-0.5 border-r p-1 last:border-r-0"
                    >
                      {allDayFixedByDay[dayIdx].map((ev) => (
                        <button
                          key={ev.id}
                          type="button"
                          onClick={() => openEditFixedEventModal(ev)}
                          className={`lg-fixed-block ${
                            ev.type === 'exam' ? 'lg-fixed-block-exam' : ''
                          } cursor-pointer truncate px-1.5 py-0.5 text-left text-[10px] font-medium`}
                          title={`${ev.title}（全天 · 点击编辑）`}
                        >
                          {ev.title}
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              )}

            {/* Internal Scrollable Time Grid Body (comfortable bottom padding on mobile & desktop) */}
            <div className="lg-scroll relative min-h-0 flex-1 overflow-x-hidden overflow-y-auto pt-[6px] pb-6 md:pb-4">
              <div
                className="relative grid"
            style={{
              gridTemplateColumns: `${timeGutterWidth}px minmax(0, 1fr)`,
              height: `${totalGridHeight}px`,
            }}
          >
            {/* Left Time Gutter */}
            <div className="lg-divider relative border-r select-none">
              {hourTicks.map((m) => {
                const top = (m - gridStartMin) * pxPerMin;
                return (
                  <div
                    key={m}
                    className="absolute right-1.5 left-0 -translate-y-1/2 text-right text-[10px] font-medium tabular-nums lg-text-muted md:right-2"
                    style={{ top: `${top}px` }}
                  >
                    {minutesToTimeStr(m)}
                  </div>
                );
              })}
            </div>

          {/* Day Columns (1 full-width column in mobile single-day view, 7 columns otherwise) */}
          <div
            ref={columnsContainerRef}
            className={`relative grid ${isMobileDayView ? 'grid-cols-1' : 'grid-cols-7'}`}
          >
            {/* Horizontal Hour & Half-Hour Grid Lines */}
            <div className="pointer-events-none absolute inset-0">
              {hourTicks.map((m) => {
                const top = (m - gridStartMin) * pxPerMin;
                const halfTop = top + 30 * pxPerMin;
                return (
                  <React.Fragment key={m}>
                    {m > gridStartMin && (
                      <div
                        className="absolute inset-x-0 border-t"
                        style={{
                          top: `${top}px`,
                          borderColor: 'var(--lg-grid-line-major)',
                        }}
                      />
                    )}
                    {m + 30 < gridEndMin && (
                      <div
                        className="absolute inset-x-0 border-t border-dashed opacity-70"
                        style={{
                          top: `${halfTop}px`,
                          borderColor: 'var(--lg-grid-line)',
                        }}
                      />
                    )}
                  </React.Fragment>
                );
              })}
            </div>

            {visibleDays.map(({ day, dayIdx }) => {
              const isToday = isSameLocalDate(day.date, today);
              return (
                <div
                  key={day.dateStr}
                  onClick={(e) => handleEmptyCellClick(e, dayIdx)}
                  className="lg-divider relative min-w-0 cursor-cell border-r last:border-r-0"
                  style={
                    isToday
                      ? { backgroundColor: 'var(--lg-today-col-bg)' }
                      : undefined
                  }
                >
                  {/* Outside Daily Window Shading */}
                  {dailyStartMin > gridStartMin && (
                    <div
                      className="pointer-events-none absolute inset-x-0 top-0 bg-slate-900/[0.04] dark:bg-black/20"
                      style={{
                        height: `${(dailyStartMin - gridStartMin) * pxPerMin}px`,
                      }}
                    />
                  )}
                  {dailyEndMin < gridEndMin && (
                    <div
                      className="pointer-events-none absolute inset-x-0 bottom-0 bg-slate-900/[0.04] dark:bg-black/20"
                      style={{
                        height: `${(gridEndMin - dailyEndMin) * pxPerMin}px`,
                      }}
                    />
                  )}

                  {/* Quick-Add Ghost Slot Highlight */}
                  {quickAdd && quickAdd.dayIndex === dayIdx && (
                    <div
                      className="pointer-events-none absolute right-1 left-1 z-[3] flex items-center justify-center rounded-lg border border-dashed border-blue-500/80 bg-blue-500/15 text-[10px] font-semibold text-blue-700 dark:text-sky-200"
                      style={{
                        top: `${(quickAdd.startMin - gridStartMin) * pxPerMin}px`,
                        height: `${Math.max(22, (quickAdd.endMin - quickAdd.startMin) * pxPerMin)}px`,
                      }}
                    >
                      {minutesToTimeStr(quickAdd.startMin)}–
                      {minutesToTimeStr(quickAdd.endMin)}
                    </div>
                  )}

                  {/* Layer 1: Unavailable Slots */}
                  {unavailableByDay[dayIdx].map((u) => {
                    const s = clamp(u.startMin, gridStartMin, gridEndMin);
                    const e = clamp(u.endMin, gridStartMin, gridEndMin);
                    if (e <= s) return null;
                    return (
                      <div
                        key={u.id}
                        className="lg-unavailable-slot pointer-events-none absolute right-0.5 left-0.5 z-[1] flex items-center justify-center rounded-md px-1"
                        style={{
                          top: `${(s - gridStartMin) * pxPerMin}px`,
                          height: `${(e - s) * pxPerMin}px`,
                        }}
                      >
                        <span className="truncate rounded-full bg-[#f5f5f7] px-2 py-0.5 text-[9.5px] font-medium lg-text-muted dark:bg-[#1c1c1e]">
                          {u.label}
                        </span>
                      </div>
                    );
                  })}

                  {/* Layer 2: Fixed Timetable Course Tiles */}
                  {coursesByDay[dayIdx].map(
                    ({
                      slot,
                      course,
                      startMin,
                      endMin,
                      startTimeStr,
                      endTimeStr,
                    }) => {
                      const s = clamp(startMin, gridStartMin, gridEndMin);
                      const e = clamp(endMin, gridStartMin, gridEndMin);
                      if (e <= s) return null;
                      const height = Math.max(
                        isMobileDayView ? 44 : 22,
                        (e - s) * pxPerMin - 2,
                      );
                      return (
                        <button
                          key={slot.id}
                          type="button"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            setQuickAdd(null);
                            setSelectedCourseSlot({
                              slot,
                              course,
                              startTimeStr,
                              endTimeStr,
                            });
                          }}
                          className={`lg-course-block absolute z-[4] flex cursor-pointer flex-col justify-start overflow-hidden text-left ${
                            isMobileDayView
                              ? 'right-2 left-2 px-3 py-2'
                              : 'right-1 left-1 px-2 py-1.5'
                          }`}
                          style={
                            {
                              top: `${(s - gridStartMin) * pxPerMin + 1}px`,
                              height: `${height}px`,
                              '--course-color': course?.color ?? '#007AFF',
                            } as React.CSSProperties
                          }
                          title={`${course?.name ?? '课程'} · ${startTimeStr}–${endTimeStr}${slot.location ? ` · ${slot.location}` : ''}${slot.teacher ? ` · ${slot.teacher}` : ''}`}
                        >
                          <div
                            className={`truncate leading-snug font-semibold tracking-tight ${
                              isMobileDayView ? 'text-[13.5px]' : 'text-[12px]'
                            }`}
                          >
                            {course?.name ?? '未命名课程'}
                          </div>
                          {height >= 36 && (
                            <div
                              className={`mt-0.5 truncate leading-tight tabular-nums opacity-80 ${
                                isMobileDayView ? 'text-[11.5px]' : 'text-[10.5px]'
                              }`}
                            >
                              {startTimeStr}–{endTimeStr}
                              {slot.location ? ` · ${slot.location}` : ''}
                            </div>
                          )}
                          {height >= 58 && slot.teacher && (
                            <div
                              className={`mt-0.5 truncate leading-tight tabular-nums opacity-65 ${
                                isMobileDayView ? 'text-[11px]' : 'text-[10px]'
                              }`}
                            >
                              {slot.teacher} · 第{slot.startPeriod}-{slot.endPeriod}节
                            </div>
                          )}
                        </button>
                      );
                    },
                  )}

                  {/* Layer 3: Fixed Non-Course Events (FR-501: non-draggable; exam coral salience & course overlap protection) */}
                  {timedFixedByDay[dayIdx].map(({ event, startMin, endMin, timeRangeLabel }) => {
                    const s = clamp(startMin, gridStartMin, gridEndMin);
                    const e = clamp(endMin, gridStartMin, gridEndMin);
                    if (e <= s) return null;
                    const height = Math.max(
                      isMobileDayView ? 44 : 22,
                      (e - s) * pxPerMin - 2,
                    );
                    const isExam = event.type === 'exam';
                    const overlapsCourse = coursesByDay[dayIdx].some(
                      (c) => c.startMin < endMin && c.endMin > startMin,
                    );
                    return (
                      <button
                        key={event.id}
                        type="button"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          setQuickAdd(null);
                          openEditFixedEventModal(event);
                        }}
                        className={`lg-fixed-block ${
                          isExam ? 'lg-fixed-block-exam' : ''
                        } absolute flex cursor-pointer flex-col justify-start overflow-hidden text-left ${
                          overlapsCourse
                            ? 'z-[9]'
                            : isMobileDayView
                              ? 'right-2 left-2 z-[5]'
                              : 'right-1 left-1 z-[5]'
                        } ${isMobileDayView ? 'px-3 py-2' : 'px-2 py-1'}`}
                        style={{
                          top: `${(s - gridStartMin) * pxPerMin + 1}px`,
                          height: `${height}px`,
                          ...(overlapsCourse
                            ? {
                                left: '48%',
                                right: isMobileDayView ? '8px' : '4px',
                              }
                            : undefined),
                        }}
                        title={`${event.title}（${FIXED_EVENT_TYPE_LABELS[event.type]} · 不可拖动 · 点击编辑）`}
                      >
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`shrink-0 rounded px-1 py-0.5 text-[9.5px] font-semibold ${
                              isExam
                                ? 'bg-rose-500/18 text-rose-700 dark:bg-rose-400/22 dark:text-rose-200'
                                : 'bg-black/[0.08] dark:bg-white/[0.14]'
                            }`}
                          >
                            {FIXED_EVENT_TYPE_LABELS[event.type]}
                          </span>
                          <span
                            className={`truncate leading-snug font-semibold ${
                              isMobileDayView ? 'text-[13px]' : 'text-[11.5px]'
                            }`}
                          >
                            {event.title}
                          </span>
                        </div>
                        {height >= 36 && (
                          <div
                            className={`mt-0.5 truncate tabular-nums opacity-75 ${
                              isMobileDayView ? 'text-[11.5px]' : 'text-[10px]'
                            }`}
                          >
                            {timeRangeLabel}
                          </div>
                        )}
                      </button>
                    );
                  })}

                  {/* Layer 4: Scheduled Blocks (Zero backdrop-filter, 60 FPS) */}
                  {blocksByDay[dayIdx].map(
                    ({ block, startMin, endMin, timeRangeLabel, colIndex, colCount }) => {
                      const s = clamp(startMin, gridStartMin, gridEndMin);
                      const e = clamp(endMin, gridStartMin, gridEndMin);
                      if (e <= s) return null;

                      const height = Math.max(
                        isMobileDayView ? 44 : 22,
                        (e - s) * pxPerMin - 2,
                      );
                      const task = taskMap.get(block.taskId);
                      const course = task?.courseId
                        ? courseMap.get(task.courseId)
                        : undefined;
                      const statusMeta = BLOCK_STATUS_META[block.status];
                      const isDraggingThis =
                        dragState?.hasMoved && dragState.block.id === block.id;

                      const widthPct = 100 / colCount;
                      const leftPct = colIndex * widthPct;
                      const canDrag =
                        !isPreviewMode && block.status !== 'completed';
                      const insetPx = isMobileDayView ? 8 : 3;

                      return (
                        <div
                          key={block.id}
                          role="button"
                          tabIndex={0}
                          onClick={(ev) => {
                            ev.stopPropagation();
                            if (isMobile) {
                              openBlockDetail(block);
                            }
                          }}
                          onPointerDown={(ev) => {
                            if (isMobile) return;
                            startBlockPointerInteraction(ev, block, 'move');
                          }}
                          onKeyDown={(ev) => {
                            if (ev.key === 'Enter' || ev.key === ' ') {
                              ev.preventDefault();
                              openBlockDetail(block);
                            }
                          }}
                          className={`lg-block ${statusMeta.blockClass} absolute z-[8] flex flex-col justify-start text-left ${
                            isMobileDayView ? 'px-3 py-2' : 'px-2 py-1'
                          } ${
                            canDrag && !isMobile
                              ? 'cursor-grab active:cursor-grabbing'
                              : 'cursor-pointer'
                          } ${isDraggingThis ? 'opacity-30' : ''}`}
                          style={
                            {
                              top: `${(s - gridStartMin) * pxPerMin + 1}px`,
                              height: `${height}px`,
                              left: `calc(${leftPct}% + ${insetPx}px)`,
                              width: `calc(${widthPct}% - ${insetPx * 2}px)`,
                              '--block-accent': course?.color ?? undefined,
                              touchAction: isMobile ? 'manipulation' : 'none',
                            } as React.CSSProperties
                          }
                          title={`${task?.title ?? block.taskId} · ${timeRangeLabel} · ${statusMeta.label}`}
                        >
                          <div className="flex items-center justify-between gap-1.5">
                            <span
                              className={`truncate leading-snug font-semibold tracking-tight ${
                                isMobileDayView ? 'text-[13px]' : 'text-[11.5px]'
                              } ${
                                block.status === 'completed'
                                  ? 'line-through'
                                  : ''
                              }`}
                            >
                              {task?.title ?? '未命名任务'}
                            </span>
                            <span className="flex shrink-0 items-center gap-1 opacity-85">
                              {isMobileDayView && (
                                <span className="rounded-full bg-black/[0.06] px-1.5 py-0.5 text-[9.5px] font-semibold dark:bg-white/[0.12]">
                                  {statusMeta.label}
                                </span>
                              )}
                              {block.status === 'locked' && (
                                <Lock className="h-3 w-3" />
                              )}
                              {block.status === 'completed' && (
                                <CheckCircle2 className="h-3 w-3" />
                              )}
                              {block.status === 'needs_review' && (
                                <AlertTriangle className="h-3 w-3" />
                              )}
                              {block.status === 'draft' && (
                                <Sparkles className="h-3 w-3" />
                              )}
                            </span>
                          </div>

                          {height >= 36 && (
                            <div
                              className={`mt-0.5 flex items-center justify-between gap-1.5 leading-tight opacity-80 ${
                                isMobileDayView ? 'text-[11.5px]' : 'text-[10px]'
                              }`}
                            >
                              <span className="truncate tabular-nums">
                                {timeRangeLabel}
                              </span>
                              {course && (
                                <span className="flex shrink-0 items-center gap-1">
                                  <span
                                    className="h-2 w-2 shrink-0 rounded-full"
                                    style={{ backgroundColor: course.color }}
                                  />
                                  {isMobileDayView && (
                                    <span className="max-w-[110px] truncate text-[10.5px] font-medium">
                                      {course.name}
                                    </span>
                                  )}
                                </span>
                              )}
                            </div>
                          )}

                          {/* Bottom Resize Handle (Desktop FR-501) */}
                          {canDrag && !isMobile && (
                            <div
                              onPointerDown={(ev) =>
                                startBlockPointerInteraction(ev, block, 'resize')
                              }
                              title="拖动底边调整时长"
                              className="absolute inset-x-1 bottom-0 flex h-2 cursor-ns-resize items-center justify-center opacity-0 transition-opacity hover:opacity-100"
                            >
                              <span className="h-0.5 w-5 rounded-full bg-current opacity-70" />
                            </div>
                          )}
                        </div>
                      );
                    },
                  )}

                  {/* Layer 5: Real-Time Drag / Resize Drop Feedback Overlay (FR-502) */}
                  {dragState?.hasMoved &&
                    dragState.targetDayIndex === dayIdx && (
                      <div
                        className={`pointer-events-none absolute right-1 left-1 z-30 flex flex-col justify-between px-1.5 py-1 ${
                          dragState.validation.valid
                            ? 'lg-drop-valid'
                            : 'lg-drop-invalid'
                        }`}
                        style={{
                          top: `${(dragState.targetStartMin - gridStartMin) * pxPerMin}px`,
                          height: `${Math.max(22, (dragState.targetEndMin - dragState.targetStartMin) * pxPerMin)}px`,
                        }}
                      >
                        <div className="flex items-center justify-between gap-1 text-[9.5px] font-bold">
                          <span className="tabular-nums">
                            {minutesToTimeStr(dragState.targetStartMin)}–
                            {minutesToTimeStr(dragState.targetEndMin)}
                          </span>
                          <span>
                            {dragState.targetEndMin - dragState.targetStartMin}m
                          </span>
                        </div>
                        {dragState.validation.valid && (
                          <div className="truncate text-[8.5px] font-medium">
                            松手锁定
                          </div>
                        )}

                        {!dragState.validation.valid && (
                          <div
                            className={`absolute z-40 w-52 rounded-xl border border-rose-400/60 bg-rose-600/95 px-2.5 py-1.5 text-[10px] leading-snug font-medium text-white shadow-lg ${
                              dayIdx >= 5 ? 'right-0' : 'left-0'
                            } ${
                              dragState.targetStartMin - gridStartMin < 60
                                ? 'top-full mt-1'
                                : '-top-10'
                            }`}
                          >
                            {dragState.validation.violations[0]?.message ??
                              '目标位置违反硬约束'}
                          </div>
                        )}
                      </div>
                    )}

                  {/* Current Time Indicator */}
                  {isToday && nowInGrid && (
                    <div
                      className="pointer-events-none absolute inset-x-0 z-10 flex items-center"
                      style={{
                        top: `${(nowMinutes - gridStartMin) * pxPerMin}px`,
                      }}
                    >
                      <span className="-ml-1 h-2 w-2 rounded-full bg-rose-500 shadow-xs" />
                      <span className="h-[1.5px] flex-1 bg-rose-500/85" />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        </div>
          </>
        )}

        {/* Welcoming Empty State Overlay (when 0 courses & 0 tasks) */}
        {showEmptyWelcome && (
          <div className="pointer-events-none absolute inset-0 z-[18] flex items-center justify-center bg-slate-900/10 px-4 pt-14 pb-6 backdrop-blur-[3px] dark:bg-black/25 md:pt-12 md:pb-6">
            <div className="lg-empty-welcome-card lg-animate-scale pointer-events-auto relative w-full max-w-md space-y-4 rounded-[22px] border border-black/[0.08] bg-white/95 p-6 text-center shadow-[0_20px_50px_-12px_rgba(15,23,42,0.22),0_4px_16px_-4px_rgba(15,23,42,0.10)] backdrop-blur-xl dark:border-white/[0.14] dark:bg-slate-900/92 dark:shadow-[0_24px_60px_-12px_rgba(0,0,0,0.65)]">
              <button
                type="button"
                onClick={() => setEmptyDismissed(true)}
                title="收起引导直接浏览空白周历"
                aria-label="关闭欢迎卡片"
                className="lg-btn lg-btn-ghost absolute top-4 right-4 h-7 w-7 rounded-full p-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>

              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-[#007AFF] text-white shadow-[0_6px_18px_rgba(0,122,255,0.32)] dark:bg-[#0A84FF]">
                <Sparkles className="h-6 w-6" />
              </div>

              <div className="space-y-1.5">
                <h3 className="text-base font-bold tracking-tight lg-text-primary">
                  开启你的清晰一周
                </h3>
                <p className="text-xs leading-relaxed lg-text-secondary">
                  导入 Excel / WakeUp 课表，或一键体验内置示例课表；也可以直接点击任意空白时段快速添加日程。
                </p>
              </div>

              <div className="flex flex-col gap-2 sm:flex-row sm:justify-center">
                <GlassButton
                  variant="primary"
                  size="md"
                  icon={<Upload className="h-4 w-4" />}
                  onClick={onOpenImport}
                >
                  导入课表（Excel / ICS / CSV）
                </GlassButton>
                <GlassButton
                  variant="secondary"
                  size="md"
                  icon={<Sparkles className="h-4 w-4 text-indigo-500" />}
                  onClick={() => {
                    loadDemoData();
                    toast.success('已加载示例课表与日程，随时可在设置中重置');
                  }}
                >
                  快速体验示例数据
                </GlassButton>
              </div>

              <div className="flex items-center justify-center gap-3 pt-1 text-[11px] lg-text-muted">
                <button
                  type="button"
                  onClick={() => {
                    setEmptyDismissed(true);
                    onOpenTasksDrawer();
                  }}
                  className="cursor-pointer underline-offset-2 hover:underline lg-text-secondary"
                >
                  直接去任务池新建任务
                </button>
                <span>·</span>
                <button
                  type="button"
                  onClick={() => setEmptyDismissed(true)}
                  className="cursor-pointer underline-offset-2 hover:underline"
                >
                  点击空白格子手写日程
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ===================================================================== */}
      {/* Click-to-Add Floating Glass Quick-Add Popover                         */}
      {/* ===================================================================== */}
      {quickAdd &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={quickAddRef}
            style={quickAddStyle}
            className="lg-popover lg-animate-scale lg-scroll fixed z-50 space-y-3 overflow-y-auto p-4"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="lg-nav-track inline-flex rounded-full p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() =>
                    setQuickAdd((q) =>
                      q ? { ...q, tab: 'fixed', error: null } : q,
                    )
                  }
                  className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-all ${
                    quickAdd.tab === 'fixed'
                      ? 'lg-nav-pill-active'
                      : 'lg-text-secondary'
                  }`}
                >
                  <CalendarPlus className="h-3 w-3" />
                  <span>固定占位</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setQuickAdd((q) =>
                      q ? { ...q, tab: 'task', error: null } : q,
                    )
                  }
                  className={`flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-all ${
                    quickAdd.tab === 'task'
                      ? 'lg-nav-pill-active'
                      : 'lg-text-secondary'
                  }`}
                >
                  <ListPlus className="h-3 w-3" />
                  <span>新建任务</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => setQuickAdd(null)}
                aria-label="关闭快速新建"
                className="lg-btn lg-btn-ghost h-6 w-6 rounded-full p-0"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-1.5 text-[11px] lg-text-muted">
              <Clock className="h-3 w-3" />
              <span>
                {quickAdd.dateStr} {WEEKDAY_NAMES[quickAdd.dayIndex]} ·{' '}
                {minutesToTimeStr(quickAdd.startMin)}–
                {minutesToTimeStr(quickAdd.endMin)}
              </span>
            </div>

            {quickAdd.error && (
              <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300">
                {quickAdd.error}
              </div>
            )}

            {quickAdd.tab === 'fixed' ? (
              <div className="space-y-2.5">
                <input
                  autoFocus
                  type="text"
                  value={quickAdd.fixedTitle}
                  onChange={(e) =>
                    setQuickAdd((q) =>
                      q ? { ...q, fixedTitle: e.target.value, error: null } : q,
                    )
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleQuickAddSubmit();
                  }}
                  placeholder="输入占位名称（如：班会 / 体检 / 补课）"
                  className="lg-input h-9 px-3 text-xs"
                />

                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={quickAdd.fixedType}
                    onChange={(e) =>
                      setQuickAdd((q) =>
                        q
                          ? {
                              ...q,
                              fixedType: e.target.value as FixedEventType,
                            }
                          : q,
                      )
                    }
                    className="lg-input h-8 px-2.5 text-xs"
                  >
                    <option value="personal">个人占位</option>
                    <option value="reschedule">调课</option>
                    <option value="makeup">补课</option>
                    <option value="exam">考试</option>
                  </select>

                  <select
                    value={quickAdd.fixedCourseId}
                    onChange={(e) =>
                      setQuickAdd((q) =>
                        q ? { ...q, fixedCourseId: e.target.value } : q,
                      )
                    }
                    className="lg-input h-8 px-2.5 text-xs"
                  >
                    <option value="">不关联课程</option>
                    {courses.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="time"
                    value={minutesToTimeStr(quickAdd.startMin)}
                    onChange={(e) => {
                      try {
                        const m = timeStrToMinutes(e.target.value);
                        setQuickAdd((q) =>
                          q ? { ...q, startMin: m, error: null } : q,
                        );
                      } catch {
                        // ignore
                      }
                    }}
                    className="lg-input h-8 px-2.5 text-xs"
                  />
                  <input
                    type="time"
                    value={minutesToTimeStr(quickAdd.endMin)}
                    onChange={(e) => {
                      try {
                        const m = timeStrToMinutes(e.target.value);
                        setQuickAdd((q) =>
                          q ? { ...q, endMin: m, error: null } : q,
                        );
                      } catch {
                        // ignore
                      }
                    }}
                    className="lg-input h-8 px-2.5 text-xs"
                  />
                </div>

                <div className="flex items-center justify-end gap-1.5 pt-1">
                  <GlassButton
                    variant="ghost"
                    size="xs"
                    onClick={() => setQuickAdd(null)}
                  >
                    取消
                  </GlassButton>
                  <GlassButton
                    variant="primary"
                    size="xs"
                    icon={<Plus className="h-3.5 w-3.5" />}
                    onClick={() => handleQuickAddSubmit()}
                  >
                    添加占位
                  </GlassButton>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <input
                  autoFocus
                  type="text"
                  value={quickAdd.taskTitle}
                  onChange={(e) =>
                    setQuickAdd((q) =>
                      q ? { ...q, taskTitle: e.target.value, error: null } : q,
                    )
                  }
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleQuickAddSubmit(false);
                  }}
                  placeholder="输入任务名称（如：复习第五章 / 写实验报告）"
                  className="lg-input h-9 px-3 text-xs"
                />

                <div className="grid grid-cols-2 gap-2">
                  <select
                    value={quickAdd.taskCourseId}
                    onChange={(e) =>
                      setQuickAdd((q) =>
                        q ? { ...q, taskCourseId: e.target.value } : q,
                      )
                    }
                    className="lg-input h-8 px-2.5 text-xs"
                  >
                    <option value="">不关联课程</option>
                    {courses.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>

                  <select
                    value={quickAdd.taskPriority}
                    onChange={(e) =>
                      setQuickAdd((q) =>
                        q
                          ? {
                              ...q,
                              taskPriority: e.target.value as TaskPriority,
                            }
                          : q,
                      )
                    }
                    className="lg-input h-8 px-2.5 text-xs"
                  >
                    <option value="high">高优先级</option>
                    <option value="medium">中优先级</option>
                    <option value="low">低优先级</option>
                  </select>
                </div>

                {/* Quick duration chips */}
                <div className="flex items-center justify-between gap-1.5">
                  <span className="text-[11px] lg-text-muted">预计耗时</span>
                  <div className="flex items-center gap-1">
                    {[30, 60, 90, 120, 180].map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() =>
                          setQuickAdd((q) =>
                            q ? { ...q, taskMinutes: m } : q,
                          )
                        }
                        className={`cursor-pointer rounded-full border px-2 py-0.5 text-[10px] transition-all ${
                          quickAdd.taskMinutes === m
                            ? 'border-blue-500/60 bg-blue-500/20 font-semibold text-blue-700 dark:text-sky-200'
                            : 'border-white/40 bg-white/30 lg-text-secondary dark:border-white/15 dark:bg-white/5'
                        }`}
                      >
                        {m >= 60 && m % 60 === 0 ? `${m / 60}h` : `${m}m`}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <label className="flex cursor-pointer items-center gap-1.5 lg-text-secondary">
                    <input
                      type="checkbox"
                      checked={quickAdd.taskHasDeadline}
                      onChange={(e) =>
                        setQuickAdd((q) =>
                          q ? { ...q, taskHasDeadline: e.target.checked } : q,
                        )
                      }
                      className="rounded accent-blue-600"
                    />
                    <span>截止日期</span>
                  </label>
                  {quickAdd.taskHasDeadline && (
                    <input
                      type="date"
                      value={quickAdd.taskDeadlineDate}
                      onChange={(e) =>
                        setQuickAdd((q) =>
                          q ? { ...q, taskDeadlineDate: e.target.value } : q,
                        )
                      }
                      className="lg-input h-7 w-36 px-2 text-[11px]"
                    />
                  )}
                </div>

                <div className="flex items-center justify-end gap-1.5 pt-1">
                  <GlassButton
                    variant="secondary"
                    size="xs"
                    onClick={() => handleQuickAddSubmit(false)}
                  >
                    仅加任务
                  </GlassButton>
                  <GlassButton
                    variant="primary"
                    size="xs"
                    icon={<Sparkles className="h-3 w-3" />}
                    onClick={() => handleQuickAddSubmit(true)}
                  >
                    保存并排程
                  </GlassButton>
                </div>
              </div>
            )}
          </div>,
          document.body,
        )}

      {/* ===================================================================== */}
      {/* Block Detail & "为什么排在这里" Modal (FR-308, FR-501, AC-12)          */}
      {/* ===================================================================== */}
      <GlassModal
        open={Boolean(selectedBlock)}
        onClose={() => setSelectedBlockId(null)}
        size="md"
        title={
          selectedBlock && (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                {taskMap.get(selectedBlock.taskId)?.title ?? '排程块详情'}
              </span>
              <GlassBadge
                variant={BLOCK_STATUS_META[selectedBlock.status].badgeVariant}
                size="sm"
                dot
              >
                {BLOCK_STATUS_META[selectedBlock.status].label}
              </GlassBadge>
              {selectedBlock.userMoved && (
                <GlassBadge variant="purple" size="sm">
                  手动调整
                </GlassBadge>
              )}
            </div>
          )
        }
        subtitle={
          selectedBlock
            ? (() => {
                const s = parseLocalDateTime(selectedBlock.startTime);
                const dow = WEEKDAY_NAMES[getDayOfWeek(s) - 1];
                const dur = Math.round(
                  minutesBetween(selectedBlock.startTime, selectedBlock.endTime),
                );
                return `${formatLocalDate(s)} ${dow} ${formatBlockTimeRange(selectedBlock.startTime, selectedBlock.endTime)}（共 ${dur} 分钟）`;
              })()
            : undefined
        }
      >
        {selectedBlock &&
          (() => {
            const task = taskMap.get(selectedBlock.taskId);
            const course = task?.courseId
              ? courseMap.get(task.courseId)
              : undefined;
            const isCompleted = selectedBlock.status === 'completed';
            const isLocked = selectedBlock.status === 'locked';

            // Deduplicate translated Chinese factor chips
            const translatedFactors = Array.from(
              new Set(
                (selectedBlock.reasonFactors ?? []).map((f) => ({
                  raw: f,
                  label: translateReasonFactor(f),
                })),
              ),
            ).filter(
              (item, idx, arr) =>
                arr.findIndex((x) => x.label === item.label) === idx,
            );

            return (
              <div className="space-y-4">
                {/* Course & Task Meta */}
                {(course || task?.deadline) && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {course && (
                      <span className="lg-tile inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 font-medium lg-text-primary">
                        <span
                          className="h-2.5 w-2.5 rounded-full"
                          style={{ backgroundColor: course.color }}
                        />
                        {course.name}
                      </span>
                    )}
                    {task?.deadline && (
                      <GlassBadge variant="default" size="sm">
                        截止：{task.deadline.slice(0, 16).replace('T', ' ')}
                      </GlassBadge>
                    )}
                  </div>
                )}

                {/* FR-308 & AC-12: "为什么排在这里" Reason Card */}
                <div className="rounded-2xl border border-blue-500/30 bg-blue-500/10 p-3.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-blue-700 dark:text-sky-300">
                    <Sparkles className="h-4 w-4" />
                    <span>为什么排在这里</span>
                  </div>
                  <p className="mt-1.5 text-sm leading-relaxed lg-text-primary">
                    {selectedBlock.reasonText ||
                      '由规则求解器根据截止时间、优先级与可用空档安排于此，严格满足全部硬约束。'}
                  </p>
                  {translatedFactors.length > 0 && (
                    <div className="mt-2.5 flex flex-wrap gap-1.5">
                      {translatedFactors.map(({ raw, label }) => (
                        <GlassBadge
                          key={raw}
                          variant={
                            raw === 'exam_boost' ||
                            raw === 'deadline_urgent' ||
                            raw === 'deadline_soon' ||
                            raw === 'near_deadline'
                              ? 'warning'
                              : raw === 'high_priority' ||
                                  raw === 'priority_high'
                                ? 'danger'
                                : 'info'
                          }
                          size="sm"
                        >
                          {label}
                        </GlassBadge>
                      ))}
                    </div>
                  )}
                </div>

                {/* FR-204: Completion Check-in */}
                {!isPreviewMode && (
                  <div className="lg-tile space-y-2.5 rounded-2xl p-3.5">
                    <div className="text-xs font-semibold lg-text-secondary">
                      完成打卡（自动计入学习投入）
                    </div>
                    {isCompleted ? (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 text-xs text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-4 w-4" />
                          <span>
                            已完成打卡，实际耗时{' '}
                            <strong>
                              {selectedBlock.actualMinutes ??
                                Math.round(
                                  minutesBetween(
                                    selectedBlock.startTime,
                                    selectedBlock.endTime,
                                  ),
                                )}
                            </strong>{' '}
                            分钟
                          </span>
                        </div>
                        <GlassButton
                          variant="secondary"
                          size="xs"
                          onClick={() => {
                            uncompleteBlock(selectedBlock.id);
                            toast.info('已取消完成状态');
                          }}
                        >
                          取消完成
                        </GlassButton>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-end gap-2.5">
                        <GlassInput
                          label="实际耗时（分钟）"
                          type="number"
                          min={5}
                          max={600}
                          step={5}
                          value={actualMinutesInput}
                          onChange={(e) =>
                            setActualMinutesInput(
                              Math.max(5, Number(e.target.value) || 0),
                            )
                          }
                          containerClassName="w-36"
                        />
                        <GlassButton
                          variant="success"
                          size="sm"
                          icon={<CheckCircle2 className="h-4 w-4" />}
                          onClick={() => {
                            completeBlock(selectedBlock.id, actualMinutesInput);
                            toast.success(
                              `已完成打卡（记录 ${actualMinutesInput} 分钟）`,
                            );
                            setSelectedBlockId(null);
                          }}
                        >
                          完成打卡
                        </GlassButton>
                      </div>
                    )}
                  </div>
                )}

                {/* Actions: Copy, Lock/Unlock, Delete */}
                {!isPreviewMode && (
                  <div className="lg-divider space-y-3 border-t pt-3">
                    <div className="flex flex-wrap items-end gap-2">
                      <GlassInput
                        label="复制到另一天（保留相同时段）"
                        type="date"
                        value={copyTargetDate}
                        onChange={(e) => setCopyTargetDate(e.target.value)}
                        containerClassName="w-44"
                      />
                      <GlassButton
                        variant="secondary"
                        size="sm"
                        icon={<Copy className="h-3.5 w-3.5" />}
                        onClick={() => {
                          if (!copyTargetDate) {
                            toast.warning('请先选择目标日期');
                            return;
                          }
                          const res = copyBlockToDate(
                            selectedBlock.id,
                            copyTargetDate,
                          );
                          if (res.ok) {
                            toast.success(`已复制排程块至 ${copyTargetDate}`);
                          } else {
                            toast.error(
                              res.error ?? '目标日期时段冲突，无法复制',
                            );
                          }
                        }}
                      >
                        复制
                      </GlassButton>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <GlassButton
                        variant="secondary"
                        size="sm"
                        disabled={isCompleted}
                        icon={
                          isLocked ? (
                            <Unlock className="h-3.5 w-3.5" />
                          ) : (
                            <Lock className="h-3.5 w-3.5" />
                          )
                        }
                        onClick={() => {
                          toggleLockBlock(selectedBlock.id);
                          toast.info(
                            isLocked
                              ? '已解锁，后续重排可调整该块'
                              : '已锁定，后续重排将固定保留该块',
                          );
                        }}
                      >
                        {isLocked ? '解锁' : '锁定'}
                      </GlassButton>

                      <GlassButton
                        variant="danger"
                        size="sm"
                        icon={<Trash2 className="h-3.5 w-3.5" />}
                        onClick={() => setDeleteBlockConfirmId(selectedBlock.id)}
                      >
                        删除
                      </GlassButton>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
      </GlassModal>

      <ConfirmDialog
        open={Boolean(deleteBlockConfirmId)}
        onClose={() => setDeleteBlockConfirmId(null)}
        onConfirm={() => {
          if (deleteBlockConfirmId) {
            deleteBlock(deleteBlockConfirmId);
            setDeleteBlockConfirmId(null);
            setSelectedBlockId(null);
            toast.info('已删除该排程块（可随时撤销）');
          }
        }}
        title="确认删除排程块"
        description="删除后对应任务将回到未排状态，不会删除原任务。"
        confirmText="确认删除"
        variant="danger"
      />

      {/* ===================================================================== */}
      {/* Course Slot Info Modal + "本周停课（释放空档）" (Q1)                   */}
      {/* ===================================================================== */}
      <GlassModal
        open={Boolean(selectedCourseSlot)}
        onClose={() => setSelectedCourseSlot(null)}
        size="sm"
        title={
          selectedCourseSlot && (
            <div className="flex items-center gap-2">
              <span
                className="h-3 w-3 rounded-full"
                style={{
                  backgroundColor:
                    selectedCourseSlot.course?.color ?? '#3b82f6',
                }}
              />
              <span>{selectedCourseSlot.course?.name ?? '课程信息'}</span>
            </div>
          )
        }
        subtitle={
          selectedCourseSlot
            ? `${WEEKDAY_NAMES[selectedCourseSlot.slot.dayOfWeek - 1]} 第 ${selectedCourseSlot.slot.startPeriod}–${selectedCourseSlot.slot.endPeriod} 节（${selectedCourseSlot.startTimeStr}–${selectedCourseSlot.endTimeStr}）`
            : undefined
        }
        footer={
          selectedCourseSlot && (
            <div className="flex w-full items-center justify-between gap-2">
              <GlassButton
                variant="secondary"
                size="sm"
                onClick={() => setSelectedCourseSlot(null)}
              >
                关闭
              </GlassButton>
              {!isPreviewMode && (
                <GlassButton
                  variant="danger"
                  size="sm"
                  icon={<CalendarOff className="h-3.5 w-3.5" />}
                  onClick={() => {
                    const res = cancelCourseSlotForWeek(
                      selectedCourseSlot.slot.id,
                      selectedWeek,
                    );
                    if (res.ok) {
                      toast.success(
                        `已取消第 ${selectedWeek} 周《${selectedCourseSlot.course?.name ?? '课程'}》，空档已释放`,
                      );
                      setSelectedCourseSlot(null);
                    } else {
                      toast.error(res.error ?? '停课操作失败');
                    }
                  }}
                >
                  本周停课（释放空档）
                </GlassButton>
              )}
            </div>
          )
        }
      >
        {selectedCourseSlot && (
          <div className="space-y-2.5 text-xs lg-text-secondary">
            <div className="flex items-center gap-2">
              <Clock className="h-3.5 w-3.5 lg-text-muted" />
              <span>
                时间：{selectedCourseSlot.startTimeStr} –{' '}
                {selectedCourseSlot.endTimeStr}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <MapPin className="h-3.5 w-3.5 lg-text-muted" />
              <span>
                地点：{selectedCourseSlot.slot.location || '未填写'}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <User className="h-3.5 w-3.5 lg-text-muted" />
              <span>
                教师：{selectedCourseSlot.slot.teacher || '未填写'}
              </span>
            </div>
            <div className="flex items-start gap-2">
              <BookOpen className="mt-0.5 h-3.5 w-3.5 shrink-0 lg-text-muted" />
              <span>
                上课周次：第 {selectedCourseSlot.slot.weeks.join('、')} 周
              </span>
            </div>
            <div className="lg-tile rounded-xl p-2.5 text-[11px] lg-text-muted">
              点击“本周停课”仅释放第 {selectedWeek}{' '}
              周空档，其他周次课程保持不变（可撤销）。
            </div>
          </div>
        )}
      </GlassModal>

      {/* ===================================================================== */}
      {/* Fixed Event Create / Edit Modal (FR-106, FR-501, FR-504)              */}
      {/* ===================================================================== */}
      <GlassModal
        open={fixedModalOpen}
        onClose={() => setFixedModalOpen(false)}
        size="sm"
        title={fixedForm.id ? '编辑固定占位事件' : '新增固定占位事件'}
        subtitle="固定事件不可拖动，排程器将自动避开该时段。"
        footer={
          <div className="flex w-full items-center justify-between gap-2">
            <div>
              {fixedForm.id && (
                <GlassButton
                  variant="danger"
                  size="sm"
                  icon={<Trash2 className="h-3.5 w-3.5" />}
                  onClick={() => setDeleteFixedConfirmId(fixedForm.id)}
                >
                  删除
                </GlassButton>
              )}
            </div>
            <div className="flex items-center gap-2">
              <GlassButton
                variant="secondary"
                size="sm"
                onClick={() => setFixedModalOpen(false)}
              >
                取消
              </GlassButton>
              <GlassButton
                variant="primary"
                size="sm"
                onClick={handleSubmitFixedEvent}
              >
                {fixedForm.id ? '保存修改' : '添加事件'}
              </GlassButton>
            </div>
          </div>
        }
      >
        <div className="space-y-3">
          {fixedFormError && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
              {fixedFormError}
            </div>
          )}

          <GlassInput
            label="事件标题 *"
            value={fixedForm.title}
            onChange={(e) =>
              setFixedForm((f) => ({ ...f, title: e.target.value }))
            }
            placeholder="例如：体检 / 计组补课 / 期末考试"
          />

          <div className="grid grid-cols-2 gap-2.5">
            <GlassSelect
              label="事件类型"
              value={fixedForm.type}
              onChange={(e) =>
                setFixedForm((f) => ({
                  ...f,
                  type: e.target.value as FixedEventType,
                }))
              }
              options={[
                { value: 'personal', label: '固定占位' },
                { value: 'reschedule', label: '调课' },
                { value: 'makeup', label: '补课' },
                { value: 'exam', label: '考试' },
              ]}
            />
            <GlassInput
              label="日期 *"
              type="date"
              value={fixedForm.date}
              onChange={(e) =>
                setFixedForm((f) => ({ ...f, date: e.target.value }))
              }
            />
          </div>

          <GlassSwitch
            size="sm"
            checked={fixedForm.allDay}
            onChange={(checked) =>
              setFixedForm((f) => ({ ...f, allDay: checked }))
            }
            label="全天事件"
          />

          {!fixedForm.allDay && (
            <div className="grid grid-cols-2 gap-2.5">
              <GlassInput
                label="开始时间"
                type="time"
                value={fixedForm.startTime}
                onChange={(e) =>
                  setFixedForm((f) => ({ ...f, startTime: e.target.value }))
                }
              />
              <GlassInput
                label="结束时间"
                type="time"
                value={fixedForm.endTime}
                onChange={(e) =>
                  setFixedForm((f) => ({ ...f, endTime: e.target.value }))
                }
              />
            </div>
          )}

          <GlassSelect
            label="关联课程（可选）"
            value={fixedForm.courseId}
            onChange={(e) =>
              setFixedForm((f) => ({ ...f, courseId: e.target.value }))
            }
            options={[
              { value: '', label: '不关联课程' },
              ...courses.map((c) => ({ value: c.id, label: c.name })),
            ]}
          />
        </div>
      </GlassModal>

      <ConfirmDialog
        open={Boolean(deleteFixedConfirmId)}
        onClose={() => setDeleteFixedConfirmId(null)}
        onConfirm={() => {
          if (deleteFixedConfirmId) {
            deleteFixedEvent(deleteFixedConfirmId);
            setDeleteFixedConfirmId(null);
            setFixedModalOpen(false);
            toast.info('已删除该固定事件');
          }
        }}
        title="确认删除固定事件"
        description="确定要删除该固定事件吗？删除后该时段将重新变回可用空档。"
        confirmText="确认删除"
        variant="danger"
      />

      {/* FR-503: Fixed Event Conflict Resolution Modal */}
      <GlassModal
        open={Boolean(fixedConflict)}
        onClose={() => setFixedConflict(null)}
        size="md"
        title="检测到排程冲突"
        subtitle="新固定事件与以下已排程块时间重叠，请选择处理方式："
        footer={
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            <GlassButton
              variant="ghost"
              size="sm"
              onClick={() => setFixedConflict(null)}
            >
              取消
            </GlassButton>
            <GlassButton
              variant="secondary"
              size="sm"
              onClick={handleResolveFixedConflictNeedsReview}
            >
              标为需复核
            </GlassButton>
            <GlassButton
              variant="primary"
              size="sm"
              icon={<Sparkles className="h-3.5 w-3.5" />}
              onClick={handleResolveFixedConflictLocalReschedule}
            >
              局部重排
            </GlassButton>
          </div>
        }
      >
        {fixedConflict && (
          <div className="space-y-3">
            <div className="rounded-xl border border-amber-500/35 bg-amber-500/12 p-3 text-xs text-amber-900 dark:text-amber-200">
              固定事件「{fixedConflict.eventData.title}」与{' '}
              <strong>{fixedConflict.conflictingBlockIds.length}</strong>{' '}
              个排程块时间冲突
              {fixedConflict.lockedConflictingBlockIds.length > 0
                ? `（含 ${fixedConflict.lockedConflictingBlockIds.length} 个已锁定块）`
                : ''}
              。
            </div>
            <div className="lg-scroll max-h-52 space-y-1.5 overflow-y-auto">
              {fixedConflict.conflictingBlockIds.map((bid) => {
                const blk = committedBlocks.find((b) => b.id === bid);
                if (!blk) return null;
                const t = tasks.find((x) => x.id === blk.taskId);
                const isLocked =
                  fixedConflict.lockedConflictingBlockIds.includes(bid);
                return (
                  <div
                    key={bid}
                    className="lg-tile flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium lg-text-primary">
                        {t?.title ?? bid}
                      </span>
                      {isLocked && (
                        <GlassBadge variant="purple" size="sm">
                          已锁定
                        </GlassBadge>
                      )}
                    </div>
                    <span className="shrink-0 text-[11px] tabular-nums lg-text-muted">
                      {formatBlockTimeRange(blk.startTime, blk.endTime)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </GlassModal>

      {/* Clear Day ConfirmDialog (FR-504) */}
      <ConfirmDialog
        open={clearDayOpen}
        onClose={() => setClearDayOpen(false)}
        onConfirm={() => {
          clearDayBlocks(clearDayDateStr);
          toast.info(`已清空 ${clearDayDateStr} 的未完成排程块（可撤销）`);
          setClearDayOpen(false);
        }}
        title="清空某天未完成排程"
        description="仅移除当天的未完成排程块（课程、固定事件和已完成打卡不受影响，支持撤销）。"
        confirmText={`确认清空（${clearDayTargetCount} 块）`}
        variant="danger"
      >
        <div className="pt-2">
          <GlassSelect
            label="选择本周日期"
            value={clearDayDateStr}
            onChange={(e) => setClearDayDateStr(e.target.value)}
            options={weekDays.map((d) => ({
              value: d.dateStr,
              label: `${d.label}（${d.dateStr}）`,
            }))}
          />
          <div className="mt-1.5 text-xs lg-text-muted">
            {clearDayTargetCount > 0
              ? `该日共有 ${clearDayTargetCount} 个未完成排程块将被清空。`
              : '该日当前没有未完成排程块。'}
          </div>
        </div>
      </ConfirmDialog>
    </div>
  );
}

export const WeekCalendarView = React.memo(WeekCalendarViewImpl);
