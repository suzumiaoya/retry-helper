import React, { useEffect, useMemo, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Layers } from 'lucide-react';
import {
  addDays,
  formatLocalDate,
  getDateForWeekAndDay,
  getWeekMonday,
  getWeekNumberForDate,
  isSameLocalDate,
  minutesBetween,
  parseLocalDateTime,
} from '@/core/dateUtils';
import { getEffectiveMaxDailyMinutes } from '@/core/scheduler/validator';
import { useAppStore } from '@/store/useAppStore';
import { LiquidGlassSurface } from '@/ui/components/LiquidGlassLens';

const MINI_WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'] as const;

function formatHoursCompact(minutes: number): string {
  const h = minutes / 60;
  if (h <= 0) return '0';
  return Number.isInteger(h) ? String(h) : h.toFixed(1);
}

export interface CalendarSidebarProps {
  selectedWeek: number;
  onSelectWeek: (week: number) => void;
  hiddenCourseIds: string[];
  onToggleCourseVisibility: (courseId: string) => void;
  onResetCourseVisibility: () => void;
}

export function CalendarSidebar({
  selectedWeek,
  onSelectWeek,
  hiddenCourseIds,
  onToggleCourseVisibility,
  onResetCourseVisibility,
}: CalendarSidebarProps): React.JSX.Element {
  const settings = useAppStore((s) => s.settings);
  const constraints = useAppStore((s) => s.constraints);
  const courses = useAppStore((s) => s.courses);
  const courseSlots = useAppStore((s) => s.courseSlots);
  const committedBlocks = useAppStore((s) => s.blocks);
  const pendingPlan = useAppStore((s) => s.pendingPlan);

  const displayBlocks = pendingPlan ? pendingPlan.blocks : committedBlocks;
  const displayConstraints =
    pendingPlan?.previewMutations?.constraints ?? constraints;

  const today = useMemo(() => new Date(), []);

  // Anchor mini month calendar to the Monday of selectedWeek
  const selectedWeekMonday = useMemo(() => {
    try {
      return getDateForWeekAndDay(settings.termStartDate, selectedWeek, 1);
    } catch {
      return getWeekMonday(today);
    }
  }, [settings.termStartDate, selectedWeek, today]);

  const [viewMonth, setViewMonth] = useState<{ year: number; month: number }>(
    () => ({
      year: selectedWeekMonday.getFullYear(),
      month: selectedWeekMonday.getMonth(),
    }),
  );

  // Sync viewed month when user navigates weeks via top bar
  useEffect(() => {
    setViewMonth({
      year: selectedWeekMonday.getFullYear(),
      month: selectedWeekMonday.getMonth(),
    });
  }, [selectedWeekMonday]);

  // Build 6x7 (42 days) Monday-start calendar matrix for viewMonth
  const monthDays = useMemo(() => {
    const firstOfMonth = new Date(viewMonth.year, viewMonth.month, 1);
    const gridStart = getWeekMonday(firstOfMonth);
    const days: Array<{
      date: Date;
      dateStr: string;
      dayNum: number;
      inCurrentMonth: boolean;
      isToday: boolean;
      inSelectedWeek: boolean;
      weekNum: number;
    }> = [];

    const selectedWeekDates = new Set<string>();
    for (let i = 0; i < 7; i++) {
      selectedWeekDates.add(formatLocalDate(addDays(selectedWeekMonday, i)));
    }

    for (let i = 0; i < 42; i++) {
      const d = addDays(gridStart, i);
      const dateStr = formatLocalDate(d);
      let weekNum = selectedWeek;
      try {
        weekNum = getWeekNumberForDate(d, settings.termStartDate);
      } catch {
        weekNum = selectedWeek;
      }
      days.push({
        date: d,
        dateStr,
        dayNum: d.getDate(),
        inCurrentMonth: d.getMonth() === viewMonth.month,
        isToday: isSameLocalDate(d, today),
        inSelectedWeek: selectedWeekDates.has(dateStr),
        weekNum,
      });
    }
    return days;
  }, [
    viewMonth,
    selectedWeekMonday,
    settings.termStartDate,
    selectedWeek,
    today,
  ]);

  // Weekly load summary
  const weeklySummary = useMemo(() => {
    const weekDates = new Set<string>();
    for (let i = 0; i < 7; i++) {
      weekDates.add(formatLocalDate(addDays(selectedWeekMonday, i)));
    }
    let scheduledMinutes = 0;
    let blockCount = 0;
    for (const blk of displayBlocks) {
      try {
        const s = parseLocalDateTime(blk.startTime);
        if (!weekDates.has(formatLocalDate(s))) continue;
        scheduledMinutes += Math.max(
          0,
          Math.round(minutesBetween(blk.startTime, blk.endTime)),
        );
        blockCount += 1;
      } catch {
        // ignore
      }
    }
    const activeCourseSlots = courseSlots.filter((slot) =>
      slot.weeks.includes(selectedWeek),
    ).length;
    const weeklyCap = getEffectiveMaxDailyMinutes(displayConstraints) * 7;
    const ratio = weeklyCap > 0 ? Math.min(1, scheduledMinutes / weeklyCap) : 0;
    return {
      scheduledMinutes,
      weeklyCap,
      ratio,
      blockCount,
      activeCourseSlots,
    };
  }, [
    selectedWeekMonday,
    displayBlocks,
    courseSlots,
    selectedWeek,
    displayConstraints,
  ]);

  const hiddenSet = useMemo(() => new Set(hiddenCourseIds), [hiddenCourseIds]);

  const handleShiftMonth = (delta: number) => {
    setViewMonth((prev) => {
      const d = new Date(prev.year, prev.month + delta, 1);
      return { year: d.getFullYear(), month: d.getMonth() };
    });
  };

  return (
    <LiquidGlassSurface
      as="aside"
      aria-label="日历侧边栏"
      variant="sidebar"
      radius={20}
      className="fixed top-[68px] bottom-3 left-3 z-25 hidden w-[236px] lg:block"
      contentClassName="flex-col items-stretch overflow-hidden p-3.5"
    >
      {/* 1. Mini Month Calendar */}
      <div className="shrink-0">
        <div className="mb-2 flex items-center justify-between px-1">
          <span className="text-[13px] font-semibold tracking-tight tabular-nums lg-text-primary">
            {viewMonth.year}年 {viewMonth.month + 1}月
          </span>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              aria-label="上个月"
              onClick={() => handleShiftMonth(-1)}
              className="lg-btn lg-btn-ghost h-6 w-6 p-0"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label="下个月"
              onClick={() => handleShiftMonth(1)}
              className="lg-btn lg-btn-ghost h-6 w-6 p-0"
            >
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* 7 Weekday Labels */}
        <div className="mb-1 grid grid-cols-7 text-center text-[10px] font-medium lg-text-muted">
          {MINI_WEEKDAYS.map((w) => (
            <div key={w} className="py-0.5">
              {w}
            </div>
          ))}
        </div>

        {/* 6x7 Day Cells grouped by week rows for clean active-week highlight pill */}
        <div className="space-y-0.5">
          {[0, 1, 2, 3, 4, 5].map((rowIdx) => {
            const rowDays = monthDays.slice(rowIdx * 7, rowIdx * 7 + 7);
            const isSelectedRow = rowDays.some((d) => d.inSelectedWeek);
            return (
              <div
                key={rowIdx}
                className={`grid grid-cols-7 rounded-full py-0.5 transition-colors ${
                  isSelectedRow
                    ? 'bg-[#007AFF]/10 dark:bg-[#0A84FF]/18'
                    : ''
                }`}
              >
                {rowDays.map((day) => {
                  const clampedWeek = Math.max(1, Math.min(30, day.weekNum));
                  return (
                    <button
                      key={day.dateStr}
                      type="button"
                      onClick={() => onSelectWeek(clampedWeek)}
                      title={`${day.dateStr}（第 ${clampedWeek} 周）`}
                      className="flex h-6 cursor-pointer items-center justify-center rounded-full text-[11px] tabular-nums transition-transform hover:scale-105"
                    >
                      <span
                        className={`inline-flex h-5 w-5 items-center justify-center rounded-full font-medium ${
                          day.isToday
                            ? 'bg-[#FF3B30] font-semibold text-white shadow-[0_1px_4px_rgba(255,59,48,0.45)]'
                            : day.inSelectedWeek
                              ? 'font-semibold text-[#007AFF] dark:text-[#66B2FF]'
                              : day.inCurrentMonth
                                ? 'lg-text-primary'
                                : 'text-slate-600/55 dark:text-sky-100/50'
                        }`}
                      >
                        {day.dayNum}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      <div className="lg-divider my-3 shrink-0 border-t" />

      {/* 2. 课程日历过滤清单 */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="mb-2 flex items-center justify-between px-1">
          <span className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide lg-text-muted">
            <Layers className="h-3 w-3" />
            <span>课程日历</span>
          </span>
          {hiddenCourseIds.length > 0 && (
            <button
              type="button"
              onClick={onResetCourseVisibility}
              className="cursor-pointer text-[10.5px] font-medium text-[#007AFF] hover:underline dark:text-[#66B2FF]"
            >
              全部显示
            </button>
          )}
        </div>

        <div className="lg-scroll flex-1 space-y-1 overflow-y-auto pr-0.5">
          {courses.length === 0 ? (
            <div className="rounded-xl px-2 py-3 text-center text-[11px] lg-text-muted">
              暂无课程，可导入或加载示例课表
            </div>
          ) : (
            courses.map((course) => {
              const visible = !hiddenSet.has(course.id);
              return (
                <button
                  key={course.id}
                  type="button"
                  role="checkbox"
                  aria-checked={visible}
                  onClick={() => onToggleCourseVisibility(course.id)}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 text-left text-[12px] transition-colors hover:bg-black/[0.045] dark:hover:bg-white/[0.08]"
                >
                  <span
                    className="flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border transition-all"
                    style={
                      visible
                        ? {
                            backgroundColor: course.color,
                            borderColor: course.color,
                          }
                        : {
                            backgroundColor: 'transparent',
                            borderColor: course.color,
                            opacity: 0.55,
                          }
                    }
                  >
                    {visible && (
                      <Check
                        className="h-2.5 w-2.5 text-white"
                        strokeWidth={3}
                      />
                    )}
                  </span>
                  <span
                    className={`truncate font-medium ${
                      visible
                        ? 'lg-text-primary'
                        : 'lg-text-muted line-through opacity-60'
                    }`}
                  >
                    {course.name}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* 3. 本周负载概览 */}
      <div className="lg-divider mt-3 shrink-0 border-t pt-3">
        <div className="rounded-2xl bg-black/[0.035] px-3 py-2.5 dark:bg-white/[0.055]">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-semibold lg-text-secondary">
              本周负载概览
            </span>
            <span className="font-semibold tabular-nums lg-text-primary">
              {formatHoursCompact(weeklySummary.scheduledMinutes)} /{' '}
              {formatHoursCompact(weeklySummary.weeklyCap)}h
            </span>
          </div>
          <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.12]">
            <div
              className="h-full rounded-full bg-[#007AFF] transition-all duration-300 dark:bg-[#0A84FF]"
              style={{ width: `${Math.round(weeklySummary.ratio * 100)}%` }}
            />
          </div>
          <div className="mt-1.5 flex items-center justify-between text-[10px] tabular-nums lg-text-muted">
            <span>课程 {weeklySummary.activeCourseSlots} 节</span>
            <span>排程块 {weeklySummary.blockCount} 个</span>
          </div>
        </div>
      </div>
    </LiquidGlassSurface>
  );
}
