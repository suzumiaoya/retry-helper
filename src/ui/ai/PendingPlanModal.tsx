import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Ban,
  BookOpen,
  CalendarClock,
  CalendarDays,
  CalendarMinus,
  CalendarPlus,
  CalendarRange,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Edit3,
  Eye,
  FileText,
  ListPlus,
  ListTodo,
  Lock,
  PlusCircle,
  Settings2,
  ShieldAlert,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  groupUnifiedActions,
  validateTermStartDate,
  type UnifiedActionGroupKey,
} from '@/core/ai/compoundValidator';
import {
  getDayOfWeek,
  minutesBetween,
  parseLocalDateTime,
} from '@/core/dateUtils';
import type {
  Block,
  Constraints,
  Course,
  DayOfWeek,
  Settings,
  Task,
  TaskPriority,
  TimePreference,
  UnifiedAiAction,
} from '@/core/types';
import { useAppStore } from '@/store/useAppStore';
import {
  GlassBadge,
  GlassButton,
  GlassModal,
  GlassSwitch,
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

const PRIORITY_CN: Record<TaskPriority, string> = {
  high: '高优先级',
  medium: '中优先级',
  low: '低优先级',
};

const TIME_PREF_CN: Record<TimePreference, string> = {
  any: '任意时段',
  day: '仅白天',
  night: '仅晚间',
};

const GROUP_ICON_MAP: Record<UnifiedActionGroupKey, React.ReactNode> = {
  semester: <CalendarRange className="h-4 w-4 text-sky-600 dark:text-sky-400" />,
  constraints: (
    <SlidersHorizontal className="h-4 w-4 text-amber-600 dark:text-amber-400" />
  ),
  schedule: (
    <CalendarDays className="h-4 w-4 text-purple-600 dark:text-purple-400" />
  ),
  tasks: (
    <ListTodo className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
  ),
  study: <BookOpen className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />,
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

function describeActionDiff(
  action: UnifiedAiAction,
  ctx: {
    settings: Settings;
    constraints: Constraints;
    courses: Course[];
  }
): {
  label: string;
  badgeVariant: 'info' | 'warning' | 'danger' | 'purple' | 'success' | 'default';
  icon: React.ReactNode;
  beforeAfter: string;
  subDetails?: string[];
} {
  switch (action.type) {
    case 'update_term_start': {
      const checked = validateTermStartDate(action.termStartDate);
      const target =
        action.alignToMonday !== false && checked.alignedMonday
          ? checked.alignedMonday
          : action.termStartDate;
      return {
        label: '修改开学日期',
        badgeVariant: 'info',
        icon: <CalendarRange className="h-3.5 w-3.5" />,
        beforeAfter: `当前 ${ctx.settings.termStartDate} → ${target}${
          checked.warning ? `（${checked.warning}）` : ''
        }`,
      };
    }

    case 'update_periods': {
      const oldFirst = ctx.settings.periods[0]?.startTime ?? '—';
      const oldLast =
        ctx.settings.periods[ctx.settings.periods.length - 1]?.endTime ?? '—';
      const newFirst = action.periods[0]?.startTime ?? '—';
      const newLast = action.periods[action.periods.length - 1]?.endTime ?? '—';
      return {
        label: '更新节次作息表',
        badgeVariant: 'info',
        icon: <Clock className="h-3.5 w-3.5" />,
        beforeAfter: `当前 ${ctx.settings.periods.length} 节 (${oldFirst}–${oldLast}) → 新 ${action.periods.length} 节 (${newFirst}–${newLast})`,
        subDetails: action.periods
          .slice(0, 4)
          .map((p) => `第${p.period}节 ${p.startTime}–${p.endTime}`)
          .concat(
            action.periods.length > 4
              ? [`…共 ${action.periods.length} 节，末节结束 ${newLast}`]
              : []
          ),
      };
    }

    case 'update_constraints': {
      const diffs: string[] = [];
      const { patch } = action;
      const cur = ctx.constraints;
      if (patch.dailyStartTime !== undefined) {
        diffs.push(`每日开始 ${cur.dailyStartTime} → ${patch.dailyStartTime}`);
      }
      if (patch.dailyEndTime !== undefined) {
        diffs.push(`每日结束 ${cur.dailyEndTime} → ${patch.dailyEndTime}`);
      }
      if (patch.maxDailyMinutes !== undefined) {
        diffs.push(
          `每日上限 ${cur.maxDailyMinutes}m → ${patch.maxDailyMinutes}m`
        );
      }
      if (patch.minBlockMinutes !== undefined) {
        diffs.push(
          `最短单块 ${cur.minBlockMinutes}m → ${patch.minBlockMinutes}m`
        );
      }
      if (patch.maxBlockMinutes !== undefined) {
        diffs.push(
          `最长单块 ${cur.maxBlockMinutes}m → ${patch.maxBlockMinutes}m`
        );
      }
      if (patch.breakMinutes !== undefined) {
        diffs.push(`块间休息 ${cur.breakMinutes}m → ${patch.breakMinutes}m`);
      }
      if (patch.bufferRatio !== undefined) {
        diffs.push(
          `缓冲比例 ${Math.round(cur.bufferRatio * 100)}% → ${Math.round(patch.bufferRatio * 100)}%`
        );
      }
      if (patch.enableExamBoost !== undefined) {
        diffs.push(
          `考前加权 ${cur.enableExamBoost ? '开启' : '关闭'} → ${patch.enableExamBoost ? '开启' : '关闭'}`
        );
      }
      return {
        label: '调整排程约束',
        badgeVariant: 'warning',
        icon: <SlidersHorizontal className="h-3.5 w-3.5" />,
        beforeAfter: diffs.join(' · ') || '更新排程约束参数',
      };
    }

    case 'add_unavailable': {
      const when = action.date
        ? `${action.date} ${action.startTime}–${action.endTime}`
        : action.dayOfWeek
          ? `每周${WEEKDAY_CN[action.dayOfWeek]} ${action.startTime}–${action.endTime}`
          : `每日 ${action.startTime}–${action.endTime}`;
      return {
        label: '新增不可用时段',
        badgeVariant: 'warning',
        icon: <Ban className="h-3.5 w-3.5" />,
        beforeAfter: `${action.label}（${when}）`,
      };
    }

    case 'add_course_restriction':
      return {
        label: '课程时段限制',
        badgeVariant: 'warning',
        icon: <ShieldAlert className="h-3.5 w-3.5" />,
        beforeAfter: `${action.courseName ?? '课程'} · ${action.date ?? '周期'} ${action.startTime}–${action.endTime}`,
      };

    case 'cancel_course_slot':
      return {
        label: '停课释放空档',
        badgeVariant: 'purple',
        icon: <CalendarMinus className="h-3.5 w-3.5" />,
        beforeAfter: `${action.courseName ?? '指定课程'}${action.week ? ` · 第 ${action.week} 周` : ''}${action.startTime && action.endTime ? ` ${action.startTime}–${action.endTime}` : ''}`,
      };

    case 'add_fixed_event':
      return {
        label:
          action.eventType === 'exam'
            ? '新增考试事件'
            : action.eventType === 'makeup'
              ? '新增补课事件'
              : '新增固定事件',
        badgeVariant: 'purple',
        icon: <CalendarPlus className="h-3.5 w-3.5" />,
        beforeAfter: `${action.title}（${action.startTime.slice(0, 16).replace('T', ' ')} ~ ${action.endTime.slice(11, 16)}）`,
      };

    case 'remove_fixed_event':
      return {
        label: '删除固定事件',
        badgeVariant: 'danger',
        icon: <Trash2 className="h-3.5 w-3.5" />,
        beforeAfter: `移除固定事件 (${action.fixedEventId})`,
      };

    case 'create_task': {
      const course = action.courseId
        ? ctx.courses.find((c) => c.id === action.courseId)?.name
        : action.courseNameHint;
      const metaParts = [
        course ? `课程：${course}` : null,
        `耗时 ${action.estimatedMinutes} 分钟`,
        action.deadline
          ? `截止 ${action.deadline.slice(0, 16).replace('T', ' ')}`
          : '无截止',
        action.priority ? PRIORITY_CN[action.priority] : null,
      ].filter(Boolean);
      return {
        label: action.subtasks?.length ? '新建任务并拆解' : '新建任务',
        badgeVariant: 'success',
        icon: <ListPlus className="h-3.5 w-3.5" />,
        beforeAfter: `${action.title}（${metaParts.join(' · ')}）`,
        subDetails: action.subtasks?.map(
          (sub, i) => `子块 ${i + 1}：${sub.title}（${sub.estimatedMinutes}m）`
        ),
      };
    }

    case 'update_task': {
      const parts: string[] = [];
      if (action.patch.deadline !== undefined) {
        parts.push(
          `截止 → ${action.patch.deadline ? action.patch.deadline.slice(0, 16).replace('T', ' ') : '无'}`
        );
      }
      if (action.patch.priority) {
        parts.push(`优先级 → ${PRIORITY_CN[action.patch.priority]}`);
      }
      if (action.patch.estimatedMinutes) {
        parts.push(`预计耗时 → ${action.patch.estimatedMinutes} 分钟`);
      }
      if (action.patch.timePreference) {
        parts.push(`时段偏好 → ${TIME_PREF_CN[action.patch.timePreference]}`);
      }
      return {
        label: '修改任务属性',
        badgeVariant: 'info',
        icon: <Edit3 className="h-3.5 w-3.5" />,
        beforeAfter: `${action.taskTitleHint ?? '指定任务'}：${parts.join('，') || '更新字段'}`,
      };
    }

    case 'annotate_study_notes': {
      const course = action.courseId
        ? ctx.courses.find((c) => c.id === action.courseId)?.name
        : action.courseName;
      return {
        label: '细化学习备注',
        badgeVariant: 'info',
        icon: <FileText className="h-3.5 w-3.5" />,
        beforeAfter: `《${course ?? '课程复习'}》补充 ${action.items.length} 条复习大纲备注`,
        subDetails: action.items.map(
          (it, idx) =>
            `${it.titleHint ?? `第 ${it.blockIndex ?? idx + 1} 块`}：${it.notes}`
        ),
      };
    }
  }
}

export function PendingPlanModal({
  onOpenConstraints,
}: {
  onOpenConstraints: () => void;
}): React.JSX.Element {
  const pendingAiPlan = useAppStore((s) => s.pendingAiPlan);
  const clearPendingAiPlan = useAppStore((s) => s.clearPendingAiPlan);
  const applyAdjustmentActions = useAppStore((s) => s.applyAdjustmentActions);

  const pendingPlan = useAppStore((s) => s.pendingPlan);
  const committedBlocks = useAppStore((s) => s.blocks);
  const tasks = useAppStore((s) => s.tasks);
  const courses = useAppStore((s) => s.courses);
  const settings = useAppStore((s) => s.settings);
  const constraints = useAppStore((s) => s.constraints);
  const confirmPendingPlan = useAppStore((s) => s.confirmPendingPlan);
  const discardPendingPlan = useAppStore((s) => s.discardPendingPlan);
  const postponeOverdueTask = useAppStore((s) => s.postponeOverdueTask);
  const updateTask = useAppStore((s) => s.updateTask);
  const abandonTask = useAppStore((s) => s.abandonTask);
  const generatePlan = useAppStore((s) => s.generatePlan);

  // ============================================================================
  // State for Unified AI Grouped Checkable Confirmation Modal
  // ============================================================================
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(
    () =>
      new Set(pendingAiPlan ? pendingAiPlan.plan.actions.map((_, idx) => idx) : [])
  );
  const [cancelWholeSemester, setCancelWholeSemester] = useState(() =>
    pendingAiPlan
      ? pendingAiPlan.plan.actions.some(
          (a) => a.type === 'cancel_course_slot' && a.scope === 'all_weeks'
        )
      : false
  );
  const [autoScheduleNewTasks, setAutoScheduleNewTasks] = useState(true);
  const [aiApplyError, setAiApplyError] = useState<string | null>(null);
  const lastAiPlanRef = useRef(pendingAiPlan);

  useEffect(() => {
    if (pendingAiPlan && pendingAiPlan !== lastAiPlanRef.current) {
      setSelectedIndices(
        new Set(pendingAiPlan.plan.actions.map((_, idx) => idx))
      );
      setCancelWholeSemester(
        pendingAiPlan.plan.actions.some(
          (a) => a.type === 'cancel_course_slot' && a.scope === 'all_weeks'
        )
      );
      setAutoScheduleNewTasks(true);
      setAiApplyError(null);
    }
    lastAiPlanRef.current = pendingAiPlan;
  }, [pendingAiPlan]);

  const groupedAiActions = useMemo(
    () => (pendingAiPlan ? groupUnifiedActions(pendingAiPlan.plan.actions) : []),
    [pendingAiPlan]
  );

  const selectedCount = selectedIndices.size;
  const totalAiActions = pendingAiPlan?.plan.actions.length ?? 0;

  const hasSelectedCancelCourse = useMemo(() => {
    if (!pendingAiPlan) return false;
    return pendingAiPlan.plan.actions.some(
      (a, idx) => selectedIndices.has(idx) && a.type === 'cancel_course_slot'
    );
  }, [pendingAiPlan, selectedIndices]);

  const hasSelectedCreateTask = useMemo(() => {
    if (!pendingAiPlan) return false;
    return pendingAiPlan.plan.actions.some(
      (a, idx) => selectedIndices.has(idx) && a.type === 'create_task'
    );
  }, [pendingAiPlan, selectedIndices]);

  const toggleActionIndex = (idx: number) => {
    setAiApplyError(null);
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  };

  const toggleGroupIndices = (indices: number[]) => {
    setAiApplyError(null);
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      const allSelected = indices.every((i) => next.has(i));
      if (allSelected) {
        indices.forEach((i) => next.delete(i));
      } else {
        indices.forEach((i) => next.add(i));
      }
      return next;
    });
  };

  const toggleSelectAllAi = () => {
    if (!pendingAiPlan) return;
    setAiApplyError(null);
    if (selectedIndices.size === pendingAiPlan.plan.actions.length) {
      setSelectedIndices(new Set());
    } else {
      setSelectedIndices(
        new Set(pendingAiPlan.plan.actions.map((_, idx) => idx))
      );
    }
  };

  const handleConfirmSelectedAiActions = () => {
    if (!pendingAiPlan || selectedIndices.size === 0) return;
    setAiApplyError(null);
    const chosenActions = pendingAiPlan.plan.actions.filter((_, idx) =>
      selectedIndices.has(idx)
    );
    const res = applyAdjustmentActions(
      chosenActions,
      pendingAiPlan.plan.rawInput,
      {
        cancelWholeSemester,
        autoScheduleNewTasks: hasSelectedCreateTask
          ? autoScheduleNewTasks
          : false,
      }
    );
    if (!res.ok) {
      setAiApplyError(
        res.error ?? '结构化校验未通过，已放弃本次应用，原数据未受影响。'
      );
      toast.error(res.error ?? '变更应用失败，未修改原数据');
      return;
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('smart-schedule:ai-history-applied', {
          detail: {
            rawInput: pendingAiPlan.plan.rawInput,
            appliedCount: chosenActions.length,
          },
        })
      );
    }

    const triggerUndoFromToast = () => {
      const undoRes = useAppStore.getState().undoLastSnapshot();
      if (undoRes.ok) {
        toast.info(
          undoRes.triggerAction
            ? `已撤销：${undoRes.triggerAction}`
            : '已回滚上次 AI 复合变更'
        );
      } else {
        toast.info(undoRes.error ?? '暂无可撤销操作');
      }
    };

    const hasRescheduleModal = Boolean(useAppStore.getState().pendingPlan);
    if (hasRescheduleModal) {
      toast.withUndo(
        `已原子应用 ${chosenActions.length} 项变更，请核对排程预览`,
        triggerUndoFromToast,
        { variant: 'info', durationMs: 4200 }
      );
    } else {
      toast.withUndo(
        `已原子应用 ${chosenActions.length} 项变更`,
        triggerUndoFromToast,
        { variant: 'success', durationMs: 4200 }
      );
    }
  };

  // ============================================================================
  // State for Deterministic Solver / Local Reschedule Diff Review Modal
  // ============================================================================
  const [expanded, setExpanded] = useState(false);
  const [showUnchanged, setShowUnchanged] = useState(false);
  const lastPlanRef = useRef(pendingPlan);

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
    [effectiveTasks]
  );
  const courseMap = useMemo(
    () => new Map(courses.map((c) => [c.id, c])),
    [courses]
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

  const handleConfirm = () => {
    if (!pendingPlan) return;
    const res = confirmPendingPlan();
    if (res.ok) {
      toast.withUndo(
        '排程方案已确认生效并保存快照',
        () => {
          const undoRes = useAppStore.getState().undoLastSnapshot();
          if (undoRes.ok) {
            toast.info(
              undoRes.triggerAction
                ? `已撤销：${undoRes.triggerAction}`
                : '已撤销排程方案'
            );
          }
        },
        {
          title: pendingPlan.triggerAction,
          variant: 'success',
          durationMs: 4200,
        }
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
  const infeasibleCount = pendingPlan?.infeasible.length ?? 0;
  const isValid = pendingPlan?.validation.valid ?? true;

  return (
    <>
      {/* ===================================================================== */}
      {/* Mode 1: Unified AI Grouped Checkable Confirmation Modal               */}
      {/* ===================================================================== */}
      <GlassModal
        open={Boolean(pendingAiPlan)}
        onClose={() => {
          clearPendingAiPlan();
          setAiApplyError(null);
        }}
        size="lg"
        title={
          <div className="flex flex-wrap items-center gap-2">
            <span>确认 AI 复合变更方案</span>
            <GlassBadge variant="info" size="sm">
              共 {totalAiActions} 项 · 已选 {selectedCount} 项
            </GlassBadge>
            {pendingAiPlan?.fromReplay && (
              <GlassBadge variant="purple" size="sm">
                离线回放
              </GlassBadge>
            )}
          </div>
        }
        subtitle="已自动按影响域分组；可逐条勾选保留项，确认后一次性原子应用（支持撤销一步整体回滚）。"
        footer={
          <div className="flex w-full flex-col gap-2.5">
            {aiApplyError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-left text-xs text-rose-700 dark:text-rose-300"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">确定性校验未通过</div>
                  <div className="mt-0.5 leading-relaxed">{aiApplyError}</div>
                </div>
              </div>
            )}
            {hasSelectedCreateTask && (
              <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-[#007AFF]/20 bg-[#007AFF]/[0.05] px-3 py-2 text-xs transition-colors hover:bg-[#007AFF]/[0.08] dark:border-[#0A84FF]/25 dark:bg-[#0A84FF]/[0.08]">
                <input
                  type="checkbox"
                  checked={autoScheduleNewTasks}
                  onChange={(e) => setAutoScheduleNewTasks(e.target.checked)}
                  className="h-4 w-4 shrink-0 cursor-pointer accent-[#007AFF]"
                />
                <span className="font-medium lg-text-primary">
                  应用后自动将新增任务排入空档
                </span>
              </label>
            )}
            <div className="flex w-full flex-wrap items-center justify-between gap-2">
              <GlassButton
                variant="ghost"
                size="xs"
                onClick={toggleSelectAllAi}
              >
                {selectedCount === totalAiActions ? '全部取消勾选' : '全选所有项'}
              </GlassButton>
              <div className="flex items-center gap-2">
                <GlassButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    clearPendingAiPlan();
                    setAiApplyError(null);
                  }}
                >
                  取消
                </GlassButton>
                <GlassButton
                  variant="primary"
                  size="sm"
                  icon={<CheckCircle2 className="h-4 w-4" />}
                  disabled={selectedCount === 0}
                  onClick={handleConfirmSelectedAiActions}
                >
                  确认应用已选 {selectedCount} 项
                </GlassButton>
              </div>
            </div>
          </div>
        }
      >
        {pendingAiPlan && (
          <div className="space-y-4">
            {/* Original Prompt & AI Explanation */}
            <div className="lg-tile rounded-xl px-3.5 py-2.5 text-xs">
              <div className="lg-text-muted">原始指令</div>
              <div className="mt-0.5 whitespace-pre-wrap font-medium lg-text-primary">
                “{pendingAiPlan.plan.rawInput}”
              </div>
              {pendingAiPlan.plan.explanation && (
                <div className="mt-1.5 text-[11px] leading-relaxed lg-text-secondary">
                  {pendingAiPlan.plan.explanation}
                </div>
              )}
            </div>

            {/* Grouped Checkable Action Lists */}
            <div className="space-y-3">
              {groupedAiActions.map((group) => {
                const groupIndices = group.items.map((it) => it.index);
                const groupSelectedCount = groupIndices.filter((i) =>
                  selectedIndices.has(i)
                ).length;
                const allGroupSelected =
                  groupSelectedCount === groupIndices.length;

                return (
                  <div
                    key={group.key}
                    className="lg-tile space-y-2 rounded-2xl p-3"
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] pb-2 dark:border-white/[0.08]">
                      <div className="flex min-w-0 items-center gap-2">
                        {GROUP_ICON_MAP[group.key]}
                        <span className="text-xs font-semibold lg-text-primary">
                          {group.label}
                        </span>
                        <GlassBadge variant="default" size="sm">
                          {groupSelectedCount}/{group.items.length}
                        </GlassBadge>
                      </div>
                      <button
                        type="button"
                        onClick={() => toggleGroupIndices(groupIndices)}
                        className="cursor-pointer text-[11px] font-medium text-[#007AFF] hover:underline dark:text-[#66B2FF]"
                      >
                        {allGroupSelected ? '取消本组' : '全选本组'}
                      </button>
                    </div>

                    <div className="space-y-2">
                      {group.items.map(({ action, index }) => {
                        const checked = selectedIndices.has(index);
                        const meta = describeActionDiff(action, {
                          settings,
                          constraints,
                          courses,
                        });
                        return (
                          <label
                            key={index}
                            className={`flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5 transition-colors ${
                              checked
                                ? 'border-[#007AFF]/30 bg-[#007AFF]/[0.05] dark:border-[#0A84FF]/35 dark:bg-[#0A84FF]/[0.08]'
                                : 'border-transparent bg-black/[0.02] opacity-65 dark:bg-white/[0.03]'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleActionIndex(index)}
                              className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-[#007AFF]"
                            />
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <GlassBadge
                                  variant={meta.badgeVariant}
                                  size="sm"
                                  icon={meta.icon}
                                >
                                  {meta.label}
                                </GlassBadge>
                                <span className="text-xs font-semibold lg-text-primary">
                                  {action.summary}
                                </span>
                              </div>
                              <div className="text-[11px] leading-relaxed lg-text-secondary">
                                {meta.beforeAfter}
                              </div>
                              {meta.subDetails && meta.subDetails.length > 0 && (
                                <ul className="space-y-0.5 pt-0.5 text-[11px] lg-text-muted">
                                  {meta.subDetails.map((line, i) => (
                                    <li key={i}>• {line}</li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>

            {hasSelectedCancelCourse && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3">
                <GlassSwitch
                  checked={cancelWholeSemester}
                  onChange={setCancelWholeSemester}
                  label="整学期删除该课程时段"
                  description={
                    cancelWholeSemester
                      ? '将从整学期课表中删除该课程时段（支持撤销）。'
                      : '默认仅取消本周该节课程，释放本周空档，其余周次保留。'
                  }
                />
              </div>
            )}
          </div>
        )}
      </GlassModal>

      {/* ===================================================================== */}
      {/* Mode 2: Deterministic Solver / Local Reschedule Diff Review Modal     */}
      {/* ===================================================================== */}
      {pendingPlan && (
        <>
          {/* Compact floating top banner shown when review modal is minimized */}
          {!expanded && (
            <div className="pointer-events-none fixed inset-x-0 top-[68px] z-40 flex justify-center px-4">
              <LiquidGlassSurface
                variant="spotlight"
                radius="pill"
                bezelWidth={15}
                refractionScale={20}
                className="lg-animate-scale pointer-events-auto max-w-3xl rounded-2xl! bg-white/92! shadow-lg backdrop-blur-xl sm:rounded-full! sm:bg-transparent! dark:bg-[#1c1c1e]/92! sm:dark:bg-transparent!"
                contentClassName="flex-wrap justify-between gap-2 px-3.5 py-2 sm:gap-3 sm:px-4"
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
                      {infeasibleCount > 0
                        ? ` · 无法排入 ${infeasibleCount}`
                        : ''}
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
                  <GlassButton
                    variant="ghost"
                    size="xs"
                    onClick={handleDiscard}
                  >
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
            open={expanded && !pendingAiPlan}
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
                      本次同步生效的变更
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

              {/* Crisp 4-Stat Summary */}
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
                    {pendingPlan.validation.violations
                      .slice(0, 6)
                      .map((v, idx) => (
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
                        无法排入任务报告（{infeasibleCount}{' '}
                        项未写入，禁止静默越界）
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
                                      item.taskTitle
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
                                        item.taskTitle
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
                                      item.taskTitle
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
                                  m.before.endTime
                                )}
                              </span>
                              <ArrowRight className="h-3 w-3 text-amber-500" />
                              <span className="rounded-md bg-amber-500/18 px-1.5 py-0.5 font-medium text-amber-800 dark:text-amber-200">
                                {formatRangeShort(
                                  m.after.startTime,
                                  m.after.endTime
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
                          minutesBetween(blk.startTime, blk.endTime)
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
                                  {formatRangeShort(blk.startTime, blk.endTime)}
                                  （{dur}m）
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
      )}
    </>
  );
}
