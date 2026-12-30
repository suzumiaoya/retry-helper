import React, { useMemo } from 'react';
import {
  AlertTriangle,
  CalendarPlus,
  CheckCircle2,
  Circle,
  Clock,
  ListPlus,
  Lock,
  MapPin,
  Plus,
  Sparkles,
  User,
} from 'lucide-react';
import { minutesToTimeStr } from '@/core/dateUtils';
import type {
  Block,
  Course,
  CourseSlot,
  DayOfWeek,
  FixedEvent,
  FixedEventType,
  Task,
} from '@/core/types';
import { BLOCK_STATUS_META } from '@/ui/components/GlassPrimitives';

const FIXED_EVENT_TYPE_LABELS: Record<FixedEventType, string> = {
  reschedule: '调课',
  makeup: '补课',
  exam: '考试',
  personal: '固定占位',
};

function formatHoursCompact(minutes: number): string {
  const h = minutes / 60;
  if (h <= 0) return '0';
  return Number.isInteger(h) ? String(h) : h.toFixed(1);
}

function formatCountdown(diffMin: number): string {
  if (diffMin < 60) return `${Math.max(1, Math.round(diffMin))} 分钟后`;
  const h = Math.floor(diffMin / 60);
  const m = Math.round(diffMin % 60);
  return m > 0 ? `${h} 小时 ${m} 分后` : `${h} 小时后`;
}

export interface MobileAgendaCourseItem {
  slot: CourseSlot;
  course: Course | undefined;
  startMin: number;
  endMin: number;
  startTimeStr: string;
  endTimeStr: string;
}

export interface MobileAgendaViewProps {
  day: {
    dow: DayOfWeek;
    date: Date;
    dateStr: string;
    label: string;
    dayNum: string;
    monthDay: string;
  };
  isToday: boolean;
  nowMinutes: number;
  dailyStartMin: number;
  dailyEndMin: number;
  effectiveDailyCap: number;
  dayScheduledMinutes: number;
  isPreviewMode: boolean;
  courses: MobileAgendaCourseItem[];
  timedFixed: Array<{ event: FixedEvent; startMin: number; endMin: number }>;
  allDayFixed: FixedEvent[];
  blocks: Array<{ block: Block; startMin: number; endMin: number }>;
  unavailable: Array<{
    id: string;
    label: string;
    startMin: number;
    endMin: number;
  }>;
  courseMap: Map<string, Course>;
  taskMap: Map<string, Task>;
  onSelectCourseSlot: (item: MobileAgendaCourseItem) => void;
  onSelectFixedEvent: (event: FixedEvent) => void;
  onSelectBlock: (block: Block) => void;
  onQuickToggleBlockComplete: (block: Block) => void;
  onScheduleGap: (startMin: number, endMin: number) => void;
  onOpenNewFixedEvent: () => void;
  onQuickAddTask: () => void;
  onSwitchToTimeline: () => void;
}

type AgendaEntry =
  | {
      kind: 'course';
      key: string;
      startMin: number;
      endMin: number;
      data: MobileAgendaCourseItem;
    }
  | {
      kind: 'fixed';
      key: string;
      startMin: number;
      endMin: number;
      event: FixedEvent;
    }
  | {
      kind: 'block';
      key: string;
      startMin: number;
      endMin: number;
      block: Block;
    };

type StreamRow =
  | AgendaEntry
  | {
      kind: 'gap';
      key: string;
      startMin: number;
      endMin: number;
      durationMin: number;
    };

function MobileAgendaViewImpl({
  day,
  isToday,
  nowMinutes,
  dailyStartMin,
  dailyEndMin,
  effectiveDailyCap,
  dayScheduledMinutes,
  isPreviewMode,
  courses,
  timedFixed,
  allDayFixed,
  blocks,
  unavailable,
  courseMap,
  taskMap,
  onSelectCourseSlot,
  onSelectFixedEvent,
  onSelectBlock,
  onQuickToggleBlockComplete,
  onScheduleGap,
  onOpenNewFixedEvent,
  onQuickAddTask,
  onSwitchToTimeline,
}: MobileAgendaViewProps): React.JSX.Element {
  // 1. Chronological agenda entries
  const entries = useMemo<AgendaEntry[]>(() => {
    const list: AgendaEntry[] = [];
    for (const c of courses) {
      list.push({
        kind: 'course',
        key: `c-${c.slot.id}`,
        startMin: c.startMin,
        endMin: c.endMin,
        data: c,
      });
    }
    for (const f of timedFixed) {
      list.push({
        kind: 'fixed',
        key: `f-${f.event.id}`,
        startMin: f.startMin,
        endMin: f.endMin,
        event: f.event,
      });
    }
    for (const b of blocks) {
      list.push({
        kind: 'block',
        key: `b-${b.block.id}`,
        startMin: b.startMin,
        endMin: b.endMin,
        block: b.block,
      });
    }
    list.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
    return list;
  }, [courses, timedFixed, blocks]);

  // 2. Interleave free gaps >= 90 minutes inside [dailyStartMin, dailyEndMin]
  const streamRows = useMemo<StreamRow[]>(() => {
    const winStart = Math.max(0, dailyStartMin);
    const winEnd = Math.min(1440, Math.max(winStart + 60, dailyEndMin));

    // Merge all busy intervals (courses + fixed + blocks + unavailable)
    const busyRaw: Array<{ start: number; end: number }> = [];
    for (const e of entries) {
      const s = Math.max(winStart, e.startMin);
      const en = Math.min(winEnd, e.endMin);
      if (en > s) busyRaw.push({ start: s, end: en });
    }
    for (const u of unavailable) {
      const s = Math.max(winStart, u.startMin);
      const en = Math.min(winEnd, u.endMin);
      if (en > s) busyRaw.push({ start: s, end: en });
    }
    busyRaw.sort((a, b) => a.start - b.start || a.end - b.end);

    const mergedBusy: Array<{ start: number; end: number }> = [];
    for (const iv of busyRaw) {
      const last = mergedBusy[mergedBusy.length - 1];
      if (!last || iv.start > last.end) {
        mergedBusy.push({ ...iv });
      } else {
        last.end = Math.max(last.end, iv.end);
      }
    }

    const gaps: Array<{
      kind: 'gap';
      key: string;
      startMin: number;
      endMin: number;
      durationMin: number;
    }> = [];

    let cursor = winStart;
    for (const iv of mergedBusy) {
      if (iv.start - cursor >= 90) {
        gaps.push({
          kind: 'gap',
          key: `gap-${cursor}-${iv.start}`,
          startMin: cursor,
          endMin: iv.start,
          durationMin: iv.start - cursor,
        });
      }
      cursor = Math.max(cursor, iv.end);
    }
    if (winEnd - cursor >= 90) {
      gaps.push({
        kind: 'gap',
        key: `gap-${cursor}-${winEnd}`,
        startMin: cursor,
        endMin: winEnd,
        durationMin: winEnd - cursor,
      });
    }

    const combined: StreamRow[] = [...entries, ...gaps];
    combined.sort((a, b) => {
      if (a.startMin !== b.startMin) return a.startMin - b.startMin;
      // Show actual events before a gap starting at the same minute
      if (a.kind === 'gap' && b.kind !== 'gap') return 1;
      if (a.kind !== 'gap' && b.kind === 'gap') return -1;
      return a.endMin - b.endMin;
    });
    return combined;
  }, [entries, unavailable, dailyStartMin, dailyEndMin]);

  // 3. Hero Focus Card computation
  const heroState = useMemo(() => {
    const completedBlocks = blocks.filter(
      (b) => b.block.status === 'completed',
    ).length;

    if (!isToday) {
      return {
        status: 'overview' as const,
        firstEntry: entries[0] ?? null,
        completedBlocks,
      };
    }

    const ongoing = entries.find(
      (e) =>
        e.startMin <= nowMinutes &&
        nowMinutes < e.endMin &&
        !(e.kind === 'block' && e.block.status === 'completed'),
    );
    if (ongoing) {
      return {
        status: 'ongoing' as const,
        entry: ongoing,
        remainingMin: Math.max(1, ongoing.endMin - nowMinutes),
        completedBlocks,
      };
    }

    const upcoming = entries.find(
      (e) =>
        e.startMin > nowMinutes &&
        !(e.kind === 'block' && e.block.status === 'completed'),
    );
    if (upcoming) {
      return {
        status: 'upcoming' as const,
        entry: upcoming,
        untilMin: Math.max(1, upcoming.startMin - nowMinutes),
        completedBlocks,
      };
    }

    return {
      status: 'finished' as const,
      completedBlocks,
    };
  }, [entries, blocks, isToday, nowMinutes]);

  const describeEntry = (entry: AgendaEntry) => {
    if (entry.kind === 'course') {
      return {
        title: entry.data.course?.name ?? '未命名课程',
        subtitle: [
          `${entry.data.startTimeStr}–${entry.data.endTimeStr}`,
          entry.data.slot.location,
        ]
          .filter(Boolean)
          .join(' · '),
        color: entry.data.course?.color ?? '#007AFF',
        badge: '课程',
      };
    }
    if (entry.kind === 'fixed') {
      return {
        title: entry.event.title,
        subtitle: `${minutesToTimeStr(entry.startMin)}–${minutesToTimeStr(entry.endMin)} · ${FIXED_EVENT_TYPE_LABELS[entry.event.type]}`,
        color: entry.event.type === 'exam' ? '#FF3B30' : '#FF9500',
        badge: FIXED_EVENT_TYPE_LABELS[entry.event.type],
      };
    }
    const task = taskMap.get(entry.block.taskId);
    const course = task?.courseId ? courseMap.get(task.courseId) : undefined;
    return {
      title: task?.title ?? '学习排程块',
      subtitle: [
        `${minutesToTimeStr(entry.startMin)}–${minutesToTimeStr(entry.endMin)}`,
        course?.name,
      ]
        .filter(Boolean)
        .join(' · '),
      color: course?.color ?? '#007AFF',
      badge: BLOCK_STATUS_META[entry.block.status].label,
    };
  };

  return (
    <div className="lg-scroll flex-1 space-y-3 overflow-y-auto px-3 pt-3 pb-20">
      {/* 1. Top Hero Focus Card */}
      {heroState.status === 'ongoing' && (() => {
        const heroEntry = heroState.entry;
        const info = describeEntry(heroEntry);
        return (
          <div className="relative overflow-hidden rounded-[18px] border border-[#007AFF]/25 bg-gradient-to-br from-[#007AFF]/[0.10] via-[#007AFF]/[0.05] to-transparent p-3.5 dark:border-[#0A84FF]/35 dark:from-[#0A84FF]/[0.18] dark:via-[#0A84FF]/[0.08]">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[#34C759]/16 px-2.5 py-0.5 text-[11px] font-semibold text-[#1C7C34] dark:bg-[#30D158]/22 dark:text-[#6DE28A]">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#34C759] opacity-75" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-[#34C759]" />
                </span>
                进行中 · 还剩 {heroState.remainingMin} 分钟
              </span>
              <span className="text-[11px] font-medium tabular-nums lg-text-muted">
                {info.badge}
              </span>
            </div>

            <div className="mt-2.5 flex items-end justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-[16px] font-bold tracking-tight lg-text-primary">
                  {info.title}
                </div>
                <div className="mt-0.5 truncate text-xs tabular-nums lg-text-secondary">
                  {info.subtitle}
                </div>
              </div>

              {heroEntry.kind === 'block' ? (
                <button
                  type="button"
                  disabled={isPreviewMode}
                  onClick={() => onQuickToggleBlockComplete(heroEntry.block)}
                  className="lg-btn lg-btn-primary h-8 shrink-0 gap-1 px-3 text-xs"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  <span>打卡</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    if (heroEntry.kind === 'course') {
                      onSelectCourseSlot(heroEntry.data);
                    } else {
                      onSelectFixedEvent(heroEntry.event);
                    }
                  }}
                  className="lg-btn lg-btn-secondary h-8 shrink-0 px-3 text-xs"
                >
                  详情
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {heroState.status === 'upcoming' && (() => {
        const info = describeEntry(heroState.entry);
        return (
          <div className="rounded-[18px] border border-[#007AFF]/20 bg-[#007AFF]/[0.06] p-3.5 dark:border-[#0A84FF]/30 dark:bg-[#0A84FF]/[0.12]">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[#007AFF]/14 px-2.5 py-0.5 text-[11px] font-semibold text-[#0066D6] dark:bg-[#0A84FF]/24 dark:text-[#66B2FF]">
                <Clock className="h-3 w-3" />
                下一项 · {formatCountdown(heroState.untilMin)}
              </span>
              <span className="text-[11px] font-medium tabular-nums lg-text-muted">
                今日 {courses.length} 课 · {blocks.length} 排程
              </span>
            </div>

            <div className="mt-2.5 flex items-end justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-[16px] font-bold tracking-tight lg-text-primary">
                  {info.title}
                </div>
                <div className="mt-0.5 truncate text-xs tabular-nums lg-text-secondary">
                  {info.subtitle}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (heroState.entry.kind === 'course') {
                    onSelectCourseSlot(heroState.entry.data);
                  } else if (heroState.entry.kind === 'fixed') {
                    onSelectFixedEvent(heroState.entry.event);
                  } else {
                    onSelectBlock(heroState.entry.block);
                  }
                }}
                className="lg-btn lg-btn-secondary h-8 shrink-0 px-3 text-xs"
              >
                查看
              </button>
            </div>
          </div>
        );
      })()}

      {heroState.status === 'finished' && (
        <div className="rounded-[18px] border border-emerald-500/25 bg-emerald-500/[0.08] p-3.5 dark:border-emerald-400/30 dark:bg-emerald-500/[0.12]">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="h-4 w-4" />
              {entries.length > 0 ? '今日已收官' : '今日暂无安排'}
            </span>
            <span className="text-[11px] font-semibold tabular-nums lg-text-secondary">
              已排 {formatHoursCompact(dayScheduledMinutes)}/
              {formatHoursCompact(effectiveDailyCap)}h
            </span>
          </div>
          <p className="mt-1.5 text-xs leading-relaxed lg-text-secondary">
            {entries.length > 0
              ? `共 ${courses.length} 节课程、${blocks.length} 个排程块（已完成 ${heroState.completedBlocks} 个），好好休息或预习明日内容。`
              : '今天日程清爽，可以点击下方空闲条快速安排任务或固定占位。'}
          </p>
        </div>
      )}

      {heroState.status === 'overview' && (
        <div className="lg-tile rounded-[18px] p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold lg-text-primary">
              {day.monthDay} · {day.label} 日程概览
            </span>
            <span className="text-[11px] font-medium tabular-nums lg-text-muted">
              {courses.length} 课 · {blocks.length} 排程 ·{' '}
              {formatHoursCompact(dayScheduledMinutes)}h
            </span>
          </div>
          {heroState.firstEntry ? (
            <div className="mt-1.5 truncate text-xs lg-text-secondary">
              首项：{describeEntry(heroState.firstEntry).title}（
              {minutesToTimeStr(heroState.firstEntry.startMin)}–
              {minutesToTimeStr(heroState.firstEntry.endMin)}）
            </div>
          ) : (
            <div className="mt-1.5 text-xs lg-text-muted">
              当日暂无固定课与排程块，可点击空闲条快速安排。
            </div>
          )}
        </div>
      )}

      {/* All-day Fixed Events */}
      {allDayFixed.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {allDayFixed.map((ev) => (
            <button
              key={ev.id}
              type="button"
              onClick={() => onSelectFixedEvent(ev)}
              className="lg-fixed-block inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium"
            >
              <span className="rounded bg-black/[0.08] px-1.5 py-0.2 text-[10px] font-semibold dark:bg-white/[0.14]">
                全天
              </span>
              <span className="truncate">{ev.title}</span>
            </button>
          ))}
        </div>
      )}

      {/* 2. Chronological Mixed Card Stream + >=90m Free Gap Strips */}
      <div className="space-y-2">
        {streamRows.map((row) => {
          if (row.kind === 'gap') {
            return (
              <button
                key={row.key}
                type="button"
                disabled={isPreviewMode}
                onClick={() =>
                  onScheduleGap(
                    row.startMin,
                    Math.min(row.endMin, row.startMin + 90),
                  )
                }
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-2xl border border-dashed border-black/12 bg-black/[0.02] px-3 py-2 text-left transition-colors hover:border-[#007AFF]/45 hover:bg-[#007AFF]/[0.04] disabled:cursor-not-allowed disabled:opacity-55 dark:border-white/15 dark:bg-white/[0.025] dark:hover:border-[#0A84FF]/50"
              >
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  <Clock className="h-3.5 w-3.5 shrink-0 lg-text-muted" />
                  <span className="font-semibold tabular-nums lg-text-secondary">
                    空闲 {formatHoursCompact(row.durationMin)}h
                  </span>
                  <span className="truncate text-[11px] tabular-nums lg-text-muted">
                    {minutesToTimeStr(row.startMin)}–
                    {minutesToTimeStr(row.endMin)}
                  </span>
                </div>
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[#007AFF]/12 px-2.5 py-0.5 text-[11px] font-semibold text-[#0066D6] dark:bg-[#0A84FF]/22 dark:text-[#66B2FF]">
                  <Plus className="h-3 w-3" />
                  <span>安排</span>
                </span>
              </button>
            );
          }

          if (row.kind === 'course') {
            const { slot, course, startTimeStr, endTimeStr } = row.data;
            const color = course?.color ?? '#007AFF';
            return (
              <button
                key={row.key}
                type="button"
                onClick={() => onSelectCourseSlot(row.data)}
                className="lg-card relative flex w-full cursor-pointer items-center gap-3 overflow-hidden rounded-2xl p-3 text-left transition-colors hover:bg-black/[0.015] dark:hover:bg-white/[0.03]"
              >
                <span
                  aria-hidden="true"
                  className="absolute inset-y-2.5 left-1.5 w-1 rounded-full"
                  style={{ backgroundColor: color }}
                />
                <div className="w-[54px] shrink-0 pl-2 text-left tabular-nums">
                  <div className="text-[12.5px] font-semibold lg-text-primary">
                    {startTimeStr}
                  </div>
                  <div className="text-[10.5px] lg-text-muted">{endTimeStr}</div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[14px] font-semibold tracking-tight lg-text-primary">
                      {course?.name ?? '未命名课程'}
                    </span>
                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.2 text-[10px] font-medium lg-text-muted dark:bg-white/[0.09]">
                      第{slot.startPeriod}-{slot.endPeriod}节
                    </span>
                  </div>
                  {(slot.location || slot.teacher) && (
                    <div className="mt-1 flex flex-wrap items-center gap-2.5 text-[11px] lg-text-muted">
                      {slot.location && (
                        <span className="inline-flex items-center gap-1 truncate">
                          <MapPin className="h-3 w-3 shrink-0 opacity-75" />
                          <span className="truncate">{slot.location}</span>
                        </span>
                      )}
                      {slot.teacher && (
                        <span className="inline-flex items-center gap-1 truncate">
                          <User className="h-3 w-3 shrink-0 opacity-75" />
                          <span>{slot.teacher}</span>
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </button>
            );
          }

          if (row.kind === 'fixed') {
            const { event, startMin, endMin } = row;
            const isExam = event.type === 'exam';
            return (
              <button
                key={row.key}
                type="button"
                onClick={() => onSelectFixedEvent(event)}
                className={`lg-card relative flex w-full cursor-pointer items-center gap-3 overflow-hidden rounded-2xl p-3 text-left transition-colors ${
                  isExam
                    ? 'border-rose-500/35 bg-rose-500/[0.06] dark:border-rose-400/35 dark:bg-rose-500/[0.10]'
                    : ''
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`absolute inset-y-2.5 left-1.5 w-1 rounded-full ${
                    isExam ? 'bg-[#FF3B30]' : 'bg-[#FF9500]'
                  }`}
                />
                <div className="w-[54px] shrink-0 pl-2 text-left tabular-nums">
                  <div className="text-[12.5px] font-semibold lg-text-primary">
                    {minutesToTimeStr(startMin)}
                  </div>
                  <div className="text-[10.5px] lg-text-muted">
                    {minutesToTimeStr(endMin)}
                  </div>
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${
                        isExam
                          ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          : 'bg-amber-500/15 text-amber-800 dark:text-amber-300'
                      }`}
                    >
                      {FIXED_EVENT_TYPE_LABELS[event.type]}
                    </span>
                    <span className="truncate text-[14px] font-semibold tracking-tight lg-text-primary">
                      {event.title}
                    </span>
                  </div>
                  <div className="mt-1 text-[11px] lg-text-muted">
                    固定事件 · 点击编辑详情
                  </div>
                </div>
              </button>
            );
          }

          // Scheduled Block Card with quick check-in button
          const { block, startMin, endMin } = row;
          const task = taskMap.get(block.taskId);
          const course = task?.courseId
            ? courseMap.get(task.courseId)
            : undefined;
          const statusMeta = BLOCK_STATUS_META[block.status];
          const isCompleted = block.status === 'completed';

          return (
            <div
              key={row.key}
              className={`lg-block ${statusMeta.blockClass} relative flex items-center gap-2.5 rounded-2xl p-3`}
              style={
                {
                  '--block-accent': course?.color ?? undefined,
                } as React.CSSProperties
              }
            >
              <button
                type="button"
                onClick={() => onSelectBlock(block)}
                className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
              >
                <div className="w-[50px] shrink-0 text-left tabular-nums">
                  <div className="text-[12.5px] font-semibold">
                    {minutesToTimeStr(startMin)}
                  </div>
                  <div className="text-[10.5px] opacity-75">
                    {minutesToTimeStr(endMin)}
                  </div>
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`truncate text-[13.5px] font-semibold tracking-tight ${
                        isCompleted ? 'line-through opacity-75' : ''
                      }`}
                    >
                      {task?.title ?? '未命名任务'}
                    </span>
                    {block.status === 'locked' && (
                      <Lock className="h-3 w-3 shrink-0 opacity-80" />
                    )}
                    {block.status === 'needs_review' && (
                      <AlertTriangle className="h-3 w-3 shrink-0" />
                    )}
                    {block.status === 'draft' && (
                      <Sparkles className="h-3 w-3 shrink-0" />
                    )}
                  </div>

                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] opacity-80">
                    <span className="rounded-full bg-black/[0.06] px-1.5 py-0.2 text-[10px] font-semibold dark:bg-white/[0.12]">
                      {statusMeta.label}
                    </span>
                    <span className="tabular-nums">
                      {formatHoursCompact(endMin - startMin)}h
                    </span>
                    {course && (
                      <span className="inline-flex items-center gap-1 truncate">
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full"
                          style={{ backgroundColor: course.color }}
                        />
                        <span className="truncate">{course.name}</span>
                      </span>
                    )}
                  </div>
                </div>
              </button>

              {/* Quick Check-in Toggle Button */}
              {!isPreviewMode && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onQuickToggleBlockComplete(block);
                  }}
                  aria-label={isCompleted ? '取消完成打卡' : '快捷打卡完成'}
                  title={isCompleted ? '取消完成' : '快捷打卡完成'}
                  className={`flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full transition-all active:scale-95 ${
                    isCompleted
                      ? 'bg-[#34C759]/20 text-[#1C7C34] dark:bg-[#30D158]/25 dark:text-[#6DE28A]'
                      : 'bg-black/[0.05] lg-text-secondary hover:bg-[#34C759]/15 hover:text-[#1C7C34] dark:bg-white/[0.10]'
                  }`}
                >
                  {isCompleted ? (
                    <CheckCircle2 className="h-5 w-5" />
                  ) : (
                    <Circle className="h-5 w-5" />
                  )}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* 3. Bottom Quick Action Strip */}
      <div className="grid grid-cols-3 gap-2 pt-1">
        <button
          type="button"
          disabled={isPreviewMode}
          onClick={onOpenNewFixedEvent}
          className="lg-btn lg-btn-secondary h-9 gap-1 px-2 text-[11.5px]"
        >
          <CalendarPlus className="h-3.5 w-3.5 text-[#007AFF] dark:text-[#66B2FF]" />
          <span className="truncate">固定占位</span>
        </button>
        <button
          type="button"
          disabled={isPreviewMode}
          onClick={onQuickAddTask}
          className="lg-btn lg-btn-secondary h-9 gap-1 px-2 text-[11.5px]"
        >
          <ListPlus className="h-3.5 w-3.5 text-[#34C759] dark:text-[#30D158]" />
          <span className="truncate">记个任务</span>
        </button>
        <button
          type="button"
          onClick={onSwitchToTimeline}
          className="lg-btn lg-btn-ghost h-9 gap-1 px-2 text-[11.5px]"
        >
          <Clock className="h-3.5 w-3.5" />
          <span className="truncate">时间轴</span>
        </button>
      </div>
    </div>
  );
}

export const MobileAgendaView = React.memo(MobileAgendaViewImpl);
