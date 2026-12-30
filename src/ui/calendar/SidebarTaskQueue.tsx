import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  CalendarClock,
  Clock,
  Plus,
  Wand2,
} from 'lucide-react';
import { diffDays, parseLocalDateTime } from '@/core/dateUtils';
import type { Task, TaskPriority } from '@/core/types';
import { useAppStore } from '@/store/useAppStore';
import { toast } from '@/ui/components/GlassPrimitives';

type QueueFilter = 'pending' | 'overdue' | 'all';

const PRIORITY_DOT_CLASS: Record<TaskPriority, string> = {
  high: 'bg-[#FF3B30] dark:bg-[#FF453A]',
  medium: 'bg-[#FF9500] dark:bg-[#FF9F0A]',
  low: 'bg-slate-400 dark:bg-slate-500',
};

function formatHoursCompact(minutes: number): string {
  if (minutes <= 0) return '0h';
  const h = minutes / 60;
  return Number.isInteger(h) ? `${h}h` : `${h.toFixed(1)}h`;
}

function formatDeadlineCompact(
  deadline: string | null | undefined,
  now: Date,
): {
  label: string;
  urgent: boolean;
} {
  if (!deadline) return { label: '无截止', urgent: false };
  try {
    const dt = parseLocalDateTime(deadline);
    const days = diffDays(now, dt);
    const mm = dt.getMonth() + 1;
    const dd = dt.getDate();
    if (days < 0) {
      return { label: `超期${Math.abs(days)}天`, urgent: true };
    }
    if (days === 0) {
      return { label: '今日截止', urgent: true };
    }
    if (days <= 2) {
      return { label: `${mm}/${dd} · 剩${days}天`, urgent: true };
    }
    return { label: `${mm}/${dd} · 剩${days}天`, urgent: false };
  } catch {
    return { label: deadline.slice(5, 10), urgent: false };
  }
}

export interface SidebarTaskQueueProps {
  onOpenTasksDrawer?: () => void;
  onTriggerSchedule?: () => void;
}

export function SidebarTaskQueue({
  onOpenTasksDrawer,
  onTriggerSchedule,
}: SidebarTaskQueueProps): React.JSX.Element {
  const tasks = useAppStore((s) => s.tasks);
  const courses = useAppStore((s) => s.courses);
  const addTask = useAppStore((s) => s.addTask);
  const postponeOverdueTask = useAppStore((s) => s.postponeOverdueTask);
  const undoLastSnapshot = useAppStore((s) => s.undoLastSnapshot);

  const [quickTitle, setQuickTitle] = useState('');
  const [filter, setFilter] = useState<QueueFilter>('pending');

  const courseMap = useMemo(
    () => new Map(courses.map((c) => [c.id, c])),
    [courses],
  );
  const renderNow = new Date();

  const { pendingTasks, overdueTasks, activeTasks } = useMemo(() => {
    const active: Task[] = [];
    const pending: Task[] = [];
    const overdue: Task[] = [];

    for (const t of tasks) {
      if (t.isContainer || t.status === 'completed' || t.status === 'abandoned') {
        continue;
      }
      active.push(t);
      if (t.status === 'overdue') {
        overdue.push(t);
      } else if (t.status === 'pending' || t.status === 'partial') {
        pending.push(t);
      }
    }

    const priorityRank: Record<TaskPriority, number> = {
      high: 0,
      medium: 1,
      low: 2,
    };

    const sortTasks = (list: Task[]) =>
      list.sort((a, b) => {
        if (a.status === 'overdue' && b.status !== 'overdue') return -1;
        if (b.status === 'overdue' && a.status !== 'overdue') return 1;
        const pDiff = priorityRank[a.priority] - priorityRank[b.priority];
        if (pDiff !== 0) return pDiff;
        if (a.deadline && b.deadline) return a.deadline.localeCompare(b.deadline);
        if (a.deadline) return -1;
        if (b.deadline) return 1;
        return a.title.localeCompare(b.title, 'zh-CN');
      });

    return {
      pendingTasks: sortTasks(pending),
      overdueTasks: sortTasks(overdue),
      activeTasks: sortTasks(active),
    };
  }, [tasks]);

  const visibleTasks =
    filter === 'pending'
      ? pendingTasks
      : filter === 'overdue'
        ? overdueTasks
        : activeTasks;

  const handleQuickCreate = (e?: React.FormEvent) => {
    e?.preventDefault();
    const title = quickTitle.trim();
    if (!title) return;

    addTask({
      title,
      courseId: null,
      deadline: null,
      estimatedMinutes: 90,
      splittable: true,
      priority: 'medium',
      timePreference: 'any',
    });
    setQuickTitle('');
    setFilter('pending');
    toast.success(`已快建任务「${title}」（默认 1.5h）`);
  };

  const handleQuickPostpone = (task: Task) => {
    const res = postponeOverdueTask(task.id, 3);
    if (res.ok) {
      toast.withUndo(`已将「${task.title}」顺延 3 天`, () => {
        const u = undoLastSnapshot();
        if (u.ok) toast.info('已撤销顺延操作');
      });
    } else {
      toast.error(res.error ?? '顺延失败');
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* 1-line Enter quick-create input */}
      <form onSubmit={handleQuickCreate} className="relative flex items-center gap-1.5">
        <input
          type="text"
          value={quickTitle}
          onChange={(e) => setQuickTitle(e.target.value)}
          placeholder="回车快建待排任务…"
          aria-label="快速新建待排任务"
          className="lg-input h-8 flex-1 rounded-xl px-2.5 pr-8 text-xs"
        />
        <button
          type="submit"
          disabled={!quickTitle.trim()}
          aria-label="添加任务"
          title="回车或点击快速添加任务"
          className="lg-btn lg-btn-primary absolute right-1 h-6 w-6 rounded-lg p-0"
        >
          <Plus className="h-3.5 w-3.5" />
        </button>
      </form>

      {/* 3-way filter chips: 待排 / 延期 / 全部 */}
      <div
        role="tablist"
        aria-label="筛选侧栏任务"
        className="grid grid-cols-3 gap-1 rounded-xl bg-black/[0.045] p-0.5 dark:bg-white/[0.07]"
      >
        {(
          [
            { key: 'pending', label: '待排', count: pendingTasks.length },
            { key: 'overdue', label: '延期', count: overdueTasks.length },
            { key: 'all', label: '全部', count: activeTasks.length },
          ] as const
        ).map((tab) => {
          const active = filter === tab.key;
          return (
            <button
              key={tab.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setFilter(tab.key)}
              className={`flex h-6 cursor-pointer items-center justify-center gap-1 rounded-[9px] text-[11px] font-medium transition-all ${
                active
                  ? 'bg-white font-semibold shadow-xs lg-text-primary dark:bg-white/[0.16]'
                  : 'lg-text-muted hover:lg-text-primary'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`text-[10px] tabular-nums ${
                  tab.key === 'overdue' && tab.count > 0
                    ? 'font-semibold text-[#FF3B30] dark:text-[#FF453A]'
                    : 'opacity-70'
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Compact scrollable task card list */}
      <div className="lg-scroll flex-1 space-y-1.5 overflow-y-auto pr-0.5">
        {visibleTasks.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-black/10 px-3 py-5 text-center text-[11.5px] leading-relaxed lg-text-muted dark:border-white/12">
            {filter === 'overdue'
              ? '暂无延期任务，节奏保持不错'
              : filter === 'pending'
                ? '暂无待排任务，上方输入回车即可快建'
                : '当前没有进行中的任务'}
          </div>
        ) : (
          visibleTasks.map((task) => {
            const course = task.courseId ? courseMap.get(task.courseId) : undefined;
            const dl = formatDeadlineCompact(task.deadline, renderNow);
            const isOverdue = task.status === 'overdue';
            const isScheduled = task.status === 'scheduled';

            return (
              <div
                key={task.id}
                className={`group rounded-2xl border px-2.5 py-2 transition-colors ${
                  isOverdue
                    ? 'border-[#FF3B30]/30 bg-[#FF3B30]/[0.06] dark:border-[#FF453A]/35 dark:bg-[#FF453A]/[0.10]'
                    : 'border-black/[0.06] bg-white/75 hover:bg-white dark:border-white/[0.08] dark:bg-white/[0.05] dark:hover:bg-white/[0.09]'
                }`}
              >
                <div className="flex items-start justify-between gap-1.5">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`mt-0.5 h-2 w-2 shrink-0 rounded-full ${
                        course ? '' : PRIORITY_DOT_CLASS[task.priority]
                      }`}
                      style={course ? { backgroundColor: course.color } : undefined}
                      title={course ? course.name : undefined}
                    />
                    <span className="truncate text-[12px] font-semibold leading-snug lg-text-primary">
                      {task.title}
                    </span>
                  </div>
                  <span className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums lg-text-secondary dark:bg-white/[0.10]">
                    {formatHoursCompact(task.estimatedMinutes)}
                  </span>
                </div>

                <div className="mt-1.5 flex items-center justify-between gap-1.5 text-[10.5px]">
                  <div className="flex min-w-0 items-center gap-1.5 lg-text-muted">
                    {course && (
                      <span className="max-w-[82px] truncate font-medium">
                        {course.name}
                      </span>
                    )}
                    <span
                      className={`inline-flex shrink-0 items-center gap-0.5 tabular-nums ${
                        dl.urgent
                          ? 'font-semibold text-[#C92218] dark:text-[#FF8A82]'
                          : ''
                      }`}
                    >
                      {isOverdue ? (
                        <AlertTriangle className="h-2.5 w-2.5" />
                      ) : (
                        <Clock className="h-2.5 w-2.5 opacity-75" />
                      )}
                      {dl.label}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {isOverdue ? (
                      <button
                        type="button"
                        onClick={() => handleQuickPostpone(task)}
                        className="cursor-pointer rounded-full bg-[#FF3B30]/12 px-2 py-0.5 text-[10px] font-semibold text-[#C92218] hover:bg-[#FF3B30]/20 dark:bg-[#FF453A]/20 dark:text-[#FF8A82]"
                      >
                        顺延3天
                      </button>
                    ) : isScheduled ? (
                      <span className="rounded-full bg-[#007AFF]/10 px-1.5 py-0.5 text-[10px] font-medium text-[#0066D6] dark:bg-[#0A84FF]/20 dark:text-[#66B2FF]">
                        已排
                      </span>
                    ) : (
                      onTriggerSchedule && (
                        <button
                          type="button"
                          onClick={onTriggerSchedule}
                          title="运行排程引擎将待排任务排入本周空档"
                          className="inline-flex cursor-pointer items-center gap-0.5 rounded-full bg-[#007AFF]/12 px-2 py-0.5 text-[10px] font-semibold text-[#0066D6] hover:bg-[#007AFF]/20 dark:bg-[#0A84FF]/22 dark:text-[#66B2FF]"
                        >
                          <Wand2 className="h-2.5 w-2.5" />
                          <span>一键排程</span>
                        </button>
                      )
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Subtle footer shortcut to open full task drawer / panel */}
      {onOpenTasksDrawer && (
        <button
          type="button"
          onClick={onOpenTasksDrawer}
          className="flex w-full shrink-0 cursor-pointer items-center justify-between rounded-xl px-2 py-1.5 text-[11px] font-medium lg-text-secondary transition-colors hover:bg-black/[0.045] dark:hover:bg-white/[0.08]"
        >
          <span className="inline-flex items-center gap-1.5">
            <CalendarClock className="h-3.5 w-3.5 text-[#007AFF] dark:text-[#0A84FF]" />
            <span>打开完整任务池 / AI 拆解</span>
          </span>
          <ArrowUpRight className="h-3.5 w-3.5 opacity-65" />
        </button>
      )}
    </div>
  );
}
