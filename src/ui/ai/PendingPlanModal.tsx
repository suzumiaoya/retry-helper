import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Eye,
  Lock,
  PlusCircle,
  Settings2,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  getDayOfWeek,
  minutesBetween,
  parseLocalDateTime,
} from '@/core/dateUtils';
import type { Block, DayOfWeek, Task } from '@/core/types';
import { useAppStore } from '@/store/useAppStore';
import {
  GlassBadge,
  GlassButton,
  GlassModal,
  toast,
} from '@/ui/components/GlassPrimitives';
import { LiquidGlassSurface } from '@/ui/components/LiquidGlassLens';

const WEEKDAY_CN: Record<DayOfWeek, string> = {
  1: '周一',
  2: '周二',
  3: '周三',
  4: '周四',
  5: '周五',
  6: '周六',
  7: '周日',
};

function formatRangeShort(startStr: string, endStr: string): string {
  try {
    const start = parseLocalDateTime(startStr);
    const end = parseLocalDateTime(endStr);
    const mm = String(start.getMonth() + 1).padStart(2, '0');
    const dd = String(start.getDate()).padStart(2, '0');
    const dow = WEEKDAY_CN[getDayOfWeek(start)];
    const sh = String(start.getHours()).padStart(2, '0');
    const sm = String(start.getMinutes()).padStart(2, '0');
    const eh = String(end.getHours()).padStart(2, '0');
    const em = String(end.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${dow} ${sh}:${sm}–${eh}:${em}`;
  } catch {
    return `${startStr} ~ ${endStr}`;
  }
}

function formatHours(minutes: number): string {
  const h = minutes / 60;
  return h % 1 === 0 ? `${h}h` : `${h.toFixed(1)}h`;
}

export function PendingPlanModal({
  onOpenConstraints,
}: {
  onOpenConstraints: () => void;
}): React.JSX.Element {
  const pendingPlan = useAppStore((s) => s.pendingPlan);
  const committedBlocks = useAppStore((s) => s.blocks);
  const tasks = useAppStore((s) => s.tasks);
  const courses = useAppStore((s) => s.courses);
  const confirmPendingPlan = useAppStore((s) => s.confirmPendingPlan);
  const discardPendingPlan = useAppStore((s) => s.discardPendingPlan);
  const postponeOverdueTask = useAppStore((s) => s.postponeOverdueTask);
  const updateTask = useAppStore((s) => s.updateTask);
  const abandonTask = useAppStore((s) => s.abandonTask);
  const generatePlan = useAppStore((s) => s.generatePlan);

  const [expanded, setExpanded] = useState(false);
  const [showUnchanged, setShowUnchanged] = useState(false);
  const lastPlanRef = useRef(pendingPlan);

  // Auto-open review modal whenever a brand-new pendingPlan arrives
  useEffect(() => {
    if (pendingPlan && pendingPlan !== lastPlanRef.current) {
      setExpanded(true);
      setShowUnchanged(false);
    }
    if (!pendingPlan) {
      setExpanded(false);
    }
    lastPlanRef.current = pendingPlan;
  }, [pendingPlan]);

  // Expand review modal when AppShell top capsule "待确认方案" button is clicked
  useEffect(() => {
    const handleOpen = () => {
      if (pendingPlan) {
        setExpanded(true);
      }
    };
    window.addEventListener('smart-schedule:open-pending-plan', handleOpen);
    return () => {
      window.removeEventListener('smart-schedule:open-pending-plan', handleOpen);
    };
  }, [pendingPlan]);

  const effectiveTasks: Task[] = useMemo(() => {
    return pendingPlan?.previewMutations?.tasks ?? tasks;
  }, [pendingPlan, tasks]);

  const taskMap = useMemo(
    () => new Map(effectiveTasks.map((t) => [t.id, t])),
    [effectiveTasks],
  );
  const courseMap = useMemo(
    () => new Map(courses.map((c) => [c.id, c])),
    [courses],
  );

  const diffView = useMemo(() => {
    if (!pendingPlan) {
      return {
        moved: [] as Array<{
          blockId: string;
          taskId: string;
          taskTitle: string;
          before: { startTime: string; endTime: string };
          after: { startTime: string; endTime: string };
        }>,
        added: [] as Block[],
        removed: [] as Block[],
        unchanged: [] as Block[],
      };
    }

    if (pendingPlan.diff) {
      return {
        moved: pendingPlan.diff.moved,
        added: pendingPlan.diff.added,
        removed: pendingPlan.diff.removed,
        unchanged: pendingPlan.diff.unchanged,
      };
    }

    const committedById = new Map(committedBlocks.map((b) => [b.id, b]));
    const pendingIds = new Set(pendingPlan.blocks.map((b) => b.id));
    const added: Block[] = [];
    const unchanged: Block[] = [];
    const moved: Array<{
      blockId: string;
      taskId: string;
      taskTitle: string;
      before: { startTime: string; endTime: string };
      after: { startTime: string; endTime: string };
    }> = [];

    for (const blk of pendingPlan.blocks) {
      const prev = committedById.get(blk.id);
      if (!prev) {
        added.push(blk);
      } else if (
        prev.startTime !== blk.startTime ||
        prev.endTime !== blk.endTime
      ) {
        moved.push({
          blockId: blk.id,
          taskId: blk.taskId,
          taskTitle: taskMap.get(blk.taskId)?.title ?? blk.taskId,
          before: { startTime: prev.startTime, endTime: prev.endTime },
          after: { startTime: blk.startTime, endTime: blk.endTime },
        });
      } else {
        unchanged.push(blk);
      }
    }

    const removed = committedBlocks.filter((b) => !pendingIds.has(b.id));
    return { moved, added, removed, unchanged };
  }, [pendingPlan, committedBlocks, taskMap]);

  if (!pendingPlan) {
    return <></>;
  }

  const handleConfirm = () => {
    const res = confirmPendingPlan();
    if (res.ok) {
      toast.success(
        '排程方案已确认生效并保存快照（可随时撤销）',
        pendingPlan.triggerAction,
      );
    } else {
      toast.error(res.error ?? '确认失败，未通过硬约束校验', '无法生效');
    }
  };

  const handleDiscard = () => {
    discardPendingPlan();
    toast.info('已放弃待确认草稿，原日程保持不变');
  };

  const handlePostponeInfeasible = (taskId: string, taskTitle: string) => {
    const res = postponeOverdueTask(taskId, 3);
    if (res.ok) {
      toast.success(`已将「${taskTitle}」截止顺延 3 天，正在重新求解…`);
      generatePlan();
    } else {
      toast.error(res.error ?? '顺延失败');
    }
  };

  const handleMakeSplittable = (taskId: string, taskTitle: string) => {
    updateTask(taskId, { splittable: true });
    toast.success(`已将「${taskTitle}」设为可拆分，正在重新求解…`);
    generatePlan();
  };

  const handleAbandonInfeasible = (taskId: string, taskTitle: string) => {
    abandonTask(taskId);
    toast.info(`已放弃任务「${taskTitle}」，正在刷新候选方案…`);
    generatePlan();
  };

  const handleOpenConstraints = () => {
    setExpanded(false);
    onOpenConstraints();
  };

  const { moved, added, removed, unchanged } = diffView;
  const infeasibleCount = pendingPlan.infeasible.length;
  const isValid = pendingPlan.validation.valid;

  return (
    <>
      {/* Compact floating top banner shown when review modal is minimized */}
      {!expanded && (
        <div className="pointer-events-none fixed inset-x-0 top-[68px] z-40 flex justify-center px-4">
          <LiquidGlassSurface
            variant="spotlight"
            radius="pill"
            bezelWidth={15}
            refractionScale={20}
            className="lg-animate-scale pointer-events-auto max-w-3xl"
            contentClassName="flex-wrap justify-between gap-3 px-4 py-2"
            role="region"
            aria-label="待确认排程方案栏"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#007AFF]/15 text-[#007AFF] dark:bg-[#0A84FF]/22 dark:text-[#66B2FF]">
                <Sparkles className="h-3.5 w-3.5" />
              </span>
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                <span className="font-semibold lg-text-primary">
                  待确认方案
                </span>
                <span className="text-[11px] lg-text-muted">
                  移动 {moved.length} · 未动 {unchanged.length} · 新增{' '}
                  {added.length}
                  {infeasibleCount > 0 ? ` · 无法排入 ${infeasibleCount}` : ''}
                </span>
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <GlassButton
                variant="secondary"
                size="xs"
                icon={<Eye className="h-3.5 w-3.5" />}
                onClick={() => setExpanded(true)}
              >
                查看对比
              </GlassButton>
              <GlassButton variant="ghost" size="xs" onClick={handleDiscard}>
                放弃草稿
              </GlassButton>
              <GlassButton
                variant="primary"
                size="xs"
                icon={<CheckCircle2 className="h-3.5 w-3.5" />}
                onClick={handleConfirm}
                disabled={!isValid}
              >
                确认生效
              </GlassButton>
            </div>
          </LiquidGlassSurface>
        </div>
      )}

      {/* Translucent Glass Review Sheet Modal */}
      <GlassModal
        open={expanded}
        onClose={() => setExpanded(false)}
        size="lg"
        title={
          <div className="flex flex-wrap items-center gap-2">
            <span>待确认排程方案</span>
            <GlassBadge variant="info" size="sm">
              {pendingPlan.triggerAction}
            </GlassBadge>
            {isValid ? (
              <GlassBadge
                variant="success"
                size="sm"
                icon={<CheckCircle2 className="h-3 w-3" />}
              >
                0 冲突通过校验
              </GlassBadge>
            ) : (
              <GlassBadge
                variant="danger"
                size="sm"
                icon={<XCircle className="h-3 w-3" />}
              >
                {pendingPlan.validation.violations.length} 项冲突
              </GlassBadge>
            )}
          </div>
        }
        subtitle="由确定性求解器生成并经独立硬约束校验；确认后自动保存快照，可随时撤销。"
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <GlassButton
              variant="ghost"
              size="sm"
              onClick={() => setExpanded(false)}
            >
              收起预览日历
            </GlassButton>
            <div className="flex items-center gap-2">
              <GlassButton
                variant="secondary"
                size="sm"
                onClick={handleDiscard}
              >
                放弃草稿
              </GlassButton>
              <GlassButton
                variant="primary"
                size="sm"
                icon={<CheckCircle2 className="h-4 w-4" />}
                onClick={handleConfirm}
                disabled={!isValid}
              >
                确认生效（保存快照）
              </GlassButton>
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          {/* Mutation summary */}
          {pendingPlan.mutationSummary &&
            pendingPlan.mutationSummary.length > 0 && (
              <div className="rounded-2xl border border-sky-500/30 bg-sky-500/10 p-3">
                <div className="mb-1 text-xs font-semibold text-sky-700 dark:text-sky-300">
                  本次将同步生效的变更
                </div>
                <ul className="space-y-1 text-xs lg-text-secondary">
                  {pendingPlan.mutationSummary.map((line, i) => (
                    <li key={i} className="flex items-start gap-1.5">
                      <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-sky-500" />
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

          {/* Crisp 4-Stat Summary (Nested zero-blur .lg-tile) */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="lg-tile rounded-2xl p-3 text-center">
              <div className="text-[11px] lg-text-muted">移动</div>
              <div className="mt-0.5 text-xl font-bold tabular-nums text-amber-600 dark:text-amber-400">
                {moved.length}
              </div>
            </div>
            <div className="lg-tile rounded-2xl p-3 text-center">
              <div className="text-[11px] lg-text-muted">未动</div>
              <div className="mt-0.5 text-xl font-bold tabular-nums lg-text-primary">
                {unchanged.length}
              </div>
            </div>
            <div className="lg-tile rounded-2xl p-3 text-center">
              <div className="text-[11px] lg-text-muted">新增</div>
              <div className="mt-0.5 text-xl font-bold tabular-nums text-sky-600 dark:text-sky-400">
                {added.length}
              </div>
            </div>
            <div className="lg-tile rounded-2xl p-3 text-center">
              <div className="text-[11px] lg-text-muted">无法排入</div>
              <div
                className={`mt-0.5 text-xl font-bold tabular-nums ${
                  infeasibleCount > 0
                    ? 'text-rose-600 dark:text-rose-400'
                    : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {infeasibleCount}
              </div>
            </div>
          </div>

          {/* Hard-constraint validation errors */}
          {!isValid && (
            <div className="rounded-2xl border border-rose-500/40 bg-rose-500/12 p-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-rose-700 dark:text-rose-300">
                <XCircle className="h-4 w-4 shrink-0" />
                <span>硬约束复检未通过，已阻止写入</span>
              </div>
              <ul className="mt-2 space-y-1 text-xs text-rose-700 dark:text-rose-200">
                {pendingPlan.validation.violations.slice(0, 6).map((v, idx) => (
                  <li key={idx}>• {v.message}</li>
                ))}
              </ul>
            </div>
          )}

          {/* FR-307 / AC-04 Infeasible Task Report */}
          {infeasibleCount > 0 && (
            <div className="rounded-2xl border border-rose-500/35 bg-rose-500/10 p-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400" />
                  <h3 className="text-xs font-semibold text-rose-700 dark:text-rose-300">
                    无法排入任务报告（{infeasibleCount} 项未写入，禁止静默越界）
                  </h3>
                </div>
                <GlassButton
                  variant="secondary"
                  size="xs"
                  icon={<Settings2 className="h-3.5 w-3.5" />}
                  onClick={handleOpenConstraints}
                >
                  调整约束
                </GlassButton>
              </div>

              <div className="space-y-2">
                {pendingPlan.infeasible.map((item) => {
                  const task = taskMap.get(item.taskId);
                  return (
                    <div
                      key={item.taskId}
                      className="lg-tile space-y-2 rounded-xl p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold lg-text-primary">
                          {item.taskTitle}
                        </span>
                        <GlassBadge variant="danger" size="sm">
                          需 {formatHours(item.requiredMinutes)} / 可用{' '}
                          {formatHours(item.availableMinutes)}
                        </GlassBadge>
                      </div>
                      <p className="text-xs leading-relaxed text-rose-700 dark:text-rose-300">
                        原因：{item.reason}
                      </p>
                      {item.suggestions.length > 0 && (
                        <ul className="space-y-0.5 text-[11px] lg-text-muted">
                          {item.suggestions.map((sug, i) => (
                            <li key={i}>• {sug}</li>
                          ))}
                        </ul>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <GlassButton
                          variant="secondary"
                          size="xs"
                          icon={<Settings2 className="h-3 w-3" />}
                          onClick={handleOpenConstraints}
                        >
                          调整约束
                        </GlassButton>
                        {task && (
                          <>
                            <GlassButton
                              variant="secondary"
                              size="xs"
                              icon={<CalendarClock className="h-3 w-3" />}
                              onClick={() =>
                                handlePostponeInfeasible(
                                  item.taskId,
                                  item.taskTitle,
                                )
                              }
                            >
                              顺延 +3天
                            </GlassButton>
                            {!task.splittable && (
                              <GlassButton
                                variant="secondary"
                                size="xs"
                                onClick={() =>
                                  handleMakeSplittable(
                                    item.taskId,
                                    item.taskTitle,
                                  )
                                }
                              >
                                改为可拆分
                              </GlassButton>
                            )}
                            <GlassButton
                              variant="ghost"
                              size="xs"
                              icon={<Trash2 className="h-3 w-3" />}
                              onClick={() =>
                                handleAbandonInfeasible(
                                  item.taskId,
                                  item.taskTitle,
                                )
                              }
                            >
                              放弃任务
                            </GlassButton>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Before / After Diff Sections */}
          <div className="space-y-3">
            {moved.length > 0 && (
              <div>
                <h4 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-amber-600 dark:text-amber-400">
                  <ArrowRight className="h-3.5 w-3.5" />
                  移动的排程块（{moved.length}）
                </h4>
                <div className="space-y-1.5">
                  {moved.map((m) => {
                    const task = taskMap.get(m.taskId);
                    const course = task?.courseId
                      ? courseMap.get(task.courseId)
                      : undefined;
                    return (
                      <div
                        key={m.blockId}
                        className="lg-tile flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{
                              backgroundColor: course?.color ?? '#3b82f6',
                            }}
                          />
                          <span className="truncate font-medium lg-text-primary">
                            {m.taskTitle}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px] tabular-nums">
                          <span className="rounded-md bg-slate-500/12 px-1.5 py-0.5 line-through lg-text-muted">
                            {formatRangeShort(
                              m.before.startTime,
                              m.before.endTime,
                            )}
                          </span>
                          <ArrowRight className="h-3 w-3 text-amber-500" />
                          <span className="rounded-md bg-amber-500/18 px-1.5 py-0.5 font-medium text-amber-800 dark:text-amber-200">
                            {formatRangeShort(
                              m.after.startTime,
                              m.after.endTime,
                            )}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {added.length > 0 && (
              <div>
                <h4 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-sky-600 dark:text-sky-400">
                  <PlusCircle className="h-3.5 w-3.5" />
                  新增排程块（{added.length}）
                </h4>
                <div className="space-y-1.5">
                  {added.map((blk) => {
                    const task = taskMap.get(blk.taskId);
                    const course = task?.courseId
                      ? courseMap.get(task.courseId)
                      : undefined;
                    const dur = Math.round(
                      minutesBetween(blk.startTime, blk.endTime),
                    );
                    return (
                      <div
                        key={blk.id}
                        className="lg-tile space-y-1 rounded-xl px-3 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <span
                              className="h-2.5 w-2.5 shrink-0 rounded-full"
                              style={{
                                backgroundColor: course?.color ?? '#0ea5e9',
                              }}
                            />
                            <span className="truncate font-medium lg-text-primary">
                              {task?.title ?? blk.taskId}
                            </span>
                            {course && (
                              <GlassBadge variant="default" size="sm">
                                {course.name}
                              </GlassBadge>
                            )}
                          </div>
                          <div className="flex items-center gap-1 text-[11px] font-medium tabular-nums text-sky-700 dark:text-sky-300">
                            <Clock className="h-3 w-3" />
                            <span>
                              {formatRangeShort(blk.startTime, blk.endTime)}（
                              {dur}m）
                            </span>
                          </div>
                        </div>
                        {blk.reasonText && (
                          <div className="pl-4 text-[11px] lg-text-muted">
                            {blk.reasonText}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {removed.length > 0 && (
              <div>
                <h4 className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400">
                  <Trash2 className="h-3.5 w-3.5" />
                  移除的排程块（{removed.length}）
                </h4>
                <div className="space-y-1.5">
                  {removed.map((blk) => {
                    const task = taskMap.get(blk.taskId);
                    return (
                      <div
                        key={blk.id}
                        className="lg-tile flex flex-wrap items-center justify-between gap-2 rounded-xl px-3 py-2 text-xs opacity-75"
                      >
                        <span className="truncate line-through lg-text-secondary">
                          {task?.title ?? blk.taskId}
                        </span>
                        <span className="text-[11px] line-through tabular-nums lg-text-muted">
                          {formatRangeShort(blk.startTime, blk.endTime)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {unchanged.length > 0 && (
              <div className="lg-tile rounded-xl p-2.5">
                <button
                  type="button"
                  onClick={() => setShowUnchanged((v) => !v)}
                  className="flex w-full cursor-pointer items-center justify-between text-xs font-medium lg-text-secondary"
                >
                  <span className="flex items-center gap-1.5">
                    <Lock className="h-3.5 w-3.5 text-indigo-500" />
                    保持不动的排程块（{unchanged.length} 块）
                  </span>
                  {showUnchanged ? (
                    <ChevronUp className="h-4 w-4" />
                  ) : (
                    <ChevronDown className="h-4 w-4" />
                  )}
                </button>
                {showUnchanged && (
                  <div className="lg-scroll mt-2 max-h-40 space-y-1 overflow-y-auto pr-1">
                    {unchanged.map((blk) => {
                      const task = taskMap.get(blk.taskId);
                      return (
                        <div
                          key={blk.id}
                          className="flex items-center justify-between gap-2 rounded-lg bg-white/30 px-2.5 py-1.5 text-[11px] dark:bg-white/5"
                        >
                          <span className="truncate lg-text-primary">
                            {task?.title ?? blk.taskId}
                          </span>
                          <span className="shrink-0 tabular-nums lg-text-muted">
                            {formatRangeShort(blk.startTime, blk.endTime)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {moved.length === 0 &&
              added.length === 0 &&
              removed.length === 0 &&
              infeasibleCount === 0 && (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-center text-xs text-emerald-700 dark:text-emerald-300">
                  所有待排任务均已合理安排，当前方案无需额外变动。
                </div>
              )}
          </div>
        </div>
      </GlassModal>
    </>
  );
}
