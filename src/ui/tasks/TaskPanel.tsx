import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Calendar,
  CalendarClock,
  CheckCircle2,
  Clock,
  Edit3,
  ListChecks,
  Plus,
  Scissors,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  addDays,
  combineDateAndTime,
  diffDays,
  formatLocalDateTime,
  parseLocalDateTime,
} from '@/core/dateUtils';
import type {
  StudyBlockType,
  Task,
  TaskPriority,
  TaskSplitItem,
  TaskStatus,
  TimePreference,
} from '@/core/types';
import {
  getCourseWorkloadSummary,
  useAppStore,
} from '@/store/useAppStore';
import {
  ConfirmDialog,
  GlassBadge,
  GlassButton,
  GlassCard,
  GlassInput,
  GlassModal,
  GlassSelect,
  GlassSwitch,
  GlassTextarea,
  TASK_PRIORITY_META,
  toast,
} from '@/ui/components/GlassPrimitives';

type FilterTab = 'all' | 'pending' | 'scheduled' | 'overdue' | 'completed';

const TASK_STATUS_LABEL: Record<
  TaskStatus,
  {
    label: string;
    variant: 'default' | 'info' | 'success' | 'warning' | 'danger';
  }
> = {
  pending: { label: '待排', variant: 'warning' },
  scheduled: { label: '已排', variant: 'info' },
  partial: { label: '进行中', variant: 'info' },
  completed: { label: '已完成', variant: 'success' },
  overdue: { label: '已延期', variant: 'danger' },
  abandoned: { label: '已放弃', variant: 'default' },
};

const STUDY_TYPE_LABEL: Record<StudyBlockType, string> = {
  preview: '预习',
  review: '复习',
  homework: '作业',
  sprint: '冲刺',
};

const TIME_PREF_LABEL: Record<TimePreference, string> = {
  any: '任意时段',
  day: '仅白天',
  night: '仅晚间',
};

const PRIORITY_DOT_CLASS: Record<TaskPriority, string> = {
  high: 'bg-[#FF3B30] dark:bg-[#FF453A]',
  medium: 'bg-[#FF9500] dark:bg-[#FF9F0A]',
  low: 'bg-slate-400 dark:bg-slate-500',
};

const ERROR_STEP_CN: Record<string, string> = {
  config_check: '未配置模型接口',
  missing_api_key: '未配置模型接口',
  network_request: '网络请求异常',
  network: '网络请求异常',
  timeout: '请求超时',
  http_error: '接口返回异常',
  aborted: '请求已取消',
  response_parse: '响应解析失败',
  invalid_json: '返回格式异常',
  parse: '指令解析失败',
  schema_validation: '结构化校验未通过',
  schema: '结构化校验未通过',
  validation: '结构化校验未通过',
  replay_lookup: '回放库未命中',
  replay_match: '回放库未命中',
  replay_miss: '回放库未命中',
  replay_validation: '回放数据校验失败',
};

function translateErrorStep(rawStep?: string, rawReason?: string): string {
  for (const key of [rawStep, rawReason]) {
    if (!key) continue;
    const trimmed = key.trim();
    if (!trimmed) continue;
    const mapped = ERROR_STEP_CN[trimmed.toLowerCase()];
    if (mapped) return mapped;
    if (/[\u4e00-\u9fa5]/.test(trimmed)) return trimmed;
  }
  return '解析失败';
}

interface TaskFormState {
  title: string;
  courseId: string;
  hasDeadline: boolean;
  deadlineDate: string;
  deadlineTime: string;
  estimatedMinutes: number;
  splittable: boolean;
  priority: TaskPriority;
  timePreference: TimePreference;
  notes: string;
}

function defaultFormState(): TaskFormState {
  const defaultDue = combineDateAndTime(addDays(new Date(), 3), '23:59');
  const iso = formatLocalDateTime(defaultDue);
  return {
    title: '',
    courseId: '',
    hasDeadline: true,
    deadlineDate: iso.slice(0, 10),
    deadlineTime: '23:59',
    estimatedMinutes: 120,
    splittable: true,
    priority: 'medium',
    timePreference: 'any',
    notes: '',
  };
}

function taskToFormState(task: Task): TaskFormState {
  let deadlineDate = formatLocalDateTime(addDays(new Date(), 3)).slice(0, 10);
  let deadlineTime = '23:59';
  if (task.deadline) {
    try {
      const dt = parseLocalDateTime(task.deadline);
      const iso = formatLocalDateTime(dt);
      deadlineDate = iso.slice(0, 10);
      deadlineTime = iso.slice(11, 16);
    } catch {
      // keep default
    }
  }
  return {
    title: task.title,
    courseId: task.courseId ?? '',
    hasDeadline: Boolean(task.deadline),
    deadlineDate,
    deadlineTime,
    estimatedMinutes: task.estimatedMinutes,
    splittable: task.splittable,
    priority: task.priority,
    timePreference: task.timePreference,
    notes: task.notes ?? '',
  };
}

function formatHoursCompact(minutes: number): string {
  if (minutes <= 0) return '0h';
  const h = minutes / 60;
  return h % 1 === 0 ? `${h}h` : `${h.toFixed(1)}h`;
}

function formatDeadlineInfo(deadline?: string | null): {
  text: string;
  urgent: boolean;
  overdue: boolean;
} {
  if (!deadline) return { text: '无截止日期', urgent: false, overdue: false };
  try {
    const dt = parseLocalDateTime(deadline);
    const days = diffDays(new Date(), dt);
    const mm = String(dt.getMonth() + 1).padStart(2, '0');
    const dd = String(dt.getDate()).padStart(2, '0');
    if (days < 0) {
      return {
        text: `${mm}/${dd} · 已超 ${Math.abs(days)} 天`,
        urgent: true,
        overdue: true,
      };
    }
    if (days === 0) {
      return { text: `${mm}/${dd} · 今天截止`, urgent: true, overdue: false };
    }
    if (days <= 2) {
      return { text: `${mm}/${dd} · 剩 ${days} 天`, urgent: true, overdue: false };
    }
    return {
      text: `${mm}/${dd} · 剩 ${days} 天`,
      urgent: false,
      overdue: false,
    };
  } catch {
    return { text: deadline, urgent: false, overdue: false };
  }
}

export function TaskPanel({
  compact = false,
  onNavigateToCalendar,
}: {
  compact?: boolean;
  onNavigateToCalendar?: () => void;
}): React.JSX.Element {
  const tasks = useAppStore((s) => s.tasks);
  const blocks = useAppStore((s) => s.blocks);
  const courses = useAppStore((s) => s.courses);
  const replayMode = useAppStore((s) => s.llmConfig.replayMode);

  const updateLlmConfig = useAppStore((s) => s.updateLlmConfig);
  const addTask = useAppStore((s) => s.addTask);
  const updateTask = useAppStore((s) => s.updateTask);
  const deleteTask = useAppStore((s) => s.deleteTask);
  const applyAiSplit = useAppStore((s) => s.applyAiSplit);
  const postponeOverdueTask = useAppStore((s) => s.postponeOverdueTask);
  const abandonTask = useAppStore((s) => s.abandonTask);
  const aiParseTask = useAppStore((s) => s.aiParseTask);
  const aiSplitTask = useAppStore((s) => s.aiSplitTask);

  // Filters
  const [activeFilter, setActiveFilter] = useState<FilterTab>('all');
  const [selectedCourseId, setSelectedCourseId] = useState<string>('');

  // Inline AI Natural Language Task Input (clean toggleable bar, ZERO chip wall)
  const [aiInputOpen, setAiInputOpen] = useState(!compact);
  const [nlInput, setNlInput] = useState('');
  const [nlLoading, setNlLoading] = useState(false);
  const [nlError, setNlError] = useState<{
    stepLabel: string;
    message: string;
    isConfigError?: boolean;
  } | null>(null);

  // Task Modal (Create / AI Draft / Edit)
  const [modalOpen, setModalOpen] = useState(false);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [isAiDraft, setIsAiDraft] = useState(false);
  const [aiDraftFromReplay, setAiDraftFromReplay] = useState(false);
  const [form, setForm] = useState<TaskFormState>(defaultFormState);
  const [formError, setFormError] = useState<string | null>(null);

  // AI Split inside Modal
  const [splitLoading, setSplitLoading] = useState(false);
  const [splitError, setSplitError] = useState<{
    stepLabel: string;
    message: string;
  } | null>(null);
  const [splitRationale, setSplitRationale] = useState<string | null>(null);
  const [splitItems, setSplitItems] = useState<TaskSplitItem[] | null>(null);

  // Confirm Dialogs
  const [deleteTarget, setDeleteTarget] = useState<Task | null>(null);
  const [abandonTarget, setAbandonTarget] = useState<Task | null>(null);

  const courseMap = useMemo(
    () => new Map(courses.map((c) => [c.id, c])),
    [courses],
  );

  const leafTasks = useMemo(
    () => tasks.filter((t) => !t.isContainer),
    [tasks],
  );

  const containerChildCountMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of tasks) {
      if (t.parentTaskId) {
        map.set(t.parentTaskId, (map.get(t.parentTaskId) ?? 0) + 1);
      }
    }
    return map;
  }, [tasks]);

  const overdueTasks = useMemo(
    () => leafTasks.filter((t) => t.status === 'overdue'),
    [leafTasks],
  );

  const filterCounts = useMemo(() => {
    const base = selectedCourseId
      ? leafTasks.filter((t) => t.courseId === selectedCourseId)
      : leafTasks;
    return {
      all: base.filter((t) => t.status !== 'abandoned').length,
      pending: base.filter((t) => t.status === 'pending').length,
      scheduled: base.filter(
        (t) => t.status === 'scheduled' || t.status === 'partial',
      ).length,
      overdue: base.filter((t) => t.status === 'overdue').length,
      completed: base.filter((t) => t.status === 'completed').length,
    };
  }, [leafTasks, selectedCourseId]);

  const filteredTasks = useMemo(() => {
    return leafTasks
      .filter((t) => {
        if (selectedCourseId && t.courseId !== selectedCourseId) {
          return false;
        }
        switch (activeFilter) {
          case 'pending':
            return t.status === 'pending';
          case 'scheduled':
            return t.status === 'scheduled' || t.status === 'partial';
          case 'overdue':
            return t.status === 'overdue';
          case 'completed':
            return t.status === 'completed';
          case 'all':
          default:
            return t.status !== 'abandoned';
        }
      })
      .sort((a, b) => {
        const statusOrder: Record<TaskStatus, number> = {
          overdue: 0,
          pending: 1,
          partial: 2,
          scheduled: 3,
          completed: 4,
          abandoned: 5,
        };
        if (statusOrder[a.status] !== statusOrder[b.status]) {
          return statusOrder[a.status] - statusOrder[b.status];
        }
        if (a.deadline && b.deadline) {
          return a.deadline.localeCompare(b.deadline);
        }
        if (a.deadline) return -1;
        if (b.deadline) return 1;
        return 0;
      });
  }, [leafTasks, activeFilter, selectedCourseId]);

  // FR-206 Per-course workload summary
  const courseSummaries = useMemo(() => {
    return courses.map((course) => ({
      course,
      summary: getCourseWorkloadSummary(course.id, tasks, blocks),
    }));
  }, [courses, tasks, blocks]);

  const selectedCourseSummary = useMemo(() => {
    if (!selectedCourseId) return null;
    return (
      courseSummaries.find((cs) => cs.course.id === selectedCourseId) ?? null
    );
  }, [courseSummaries, selectedCourseId]);

  // Open manual create modal
  const openCreateModal = (prefillTitle?: string) => {
    const init = defaultFormState();
    if (prefillTitle) init.title = prefillTitle;
    if (selectedCourseId) init.courseId = selectedCourseId;
    setEditingTaskId(null);
    setIsAiDraft(false);
    setAiDraftFromReplay(false);
    setForm(init);
    setFormError(null);
    setSplitItems(null);
    setSplitRationale(null);
    setSplitError(null);
    setModalOpen(true);
  };

  // Open edit modal
  const openEditModal = (task: Task, triggerSplit?: boolean) => {
    setEditingTaskId(task.id);
    setIsAiDraft(false);
    setAiDraftFromReplay(false);
    setForm(taskToFormState(task));
    setFormError(null);
    setSplitItems(null);
    setSplitRationale(null);
    setSplitError(null);
    setModalOpen(true);
    if (triggerSplit && task.splittable && task.estimatedMinutes > 60) {
      void runAiSplit(task);
    }
  };

  // FR-202: Natural language task parse
  const handleAiParseTask = async () => {
    const query = nlInput.trim();
    if (!query) {
      setNlError({
        stepLabel: '输入提示',
        message: '请输入一句任务描述，例如“计组实验二报告，下周五前写完，约4小时”。',
      });
      return;
    }

    setNlLoading(true);
    setNlError(null);

    try {
      const res = await aiParseTask(query);
      if (!res.ok) {
        setNlError({
          stepLabel: translateErrorStep(res.step, res.reason),
          message: res.message,
          isConfigError:
            res.step === 'config_check' || res.reason === 'missing_api_key',
        });
        return;
      }

      const draft = res.data;
      let matchedCourseId = draft.courseId ?? '';
      if (!matchedCourseId && draft.courseNameHint) {
        const hint = draft.courseNameHint.trim();
        const found = courses.find(
          (c) => c.name.includes(hint) || hint.includes(c.name),
        );
        if (found) matchedCourseId = found.id;
      }

      let deadlineDate = formatLocalDateTime(addDays(new Date(), 5)).slice(
        0,
        10,
      );
      let deadlineTime = '23:59';
      if (draft.deadline) {
        try {
          const dt = parseLocalDateTime(draft.deadline);
          const iso = formatLocalDateTime(dt);
          deadlineDate = iso.slice(0, 10);
          deadlineTime = iso.slice(11, 16);
        } catch {
          // keep fallback
        }
      }

      setEditingTaskId(null);
      setIsAiDraft(true);
      setAiDraftFromReplay(res.fromReplay);
      setForm({
        title: draft.title || query.slice(0, 24),
        courseId: matchedCourseId,
        hasDeadline: Boolean(draft.deadline),
        deadlineDate,
        deadlineTime,
        estimatedMinutes: Math.max(15, Math.round(draft.estimatedMinutes || 60)),
        splittable: draft.splittable,
        priority: draft.priority || 'medium',
        timePreference: draft.timePreference || 'any',
        notes: draft.notes || '',
      });
      setFormError(null);
      setSplitItems(null);
      setSplitRationale(null);
      setSplitError(null);
      setModalOpen(true);
      setNlInput('');
    } catch (err) {
      setNlError({
        stepLabel: '解析异常',
        message:
          err instanceof Error
            ? err.message
            : '解析失败，您可以直接点击「新建任务」手动填写。',
      });
    } finally {
      setNlLoading(false);
    }
  };

  // FR-203: AI Split Suggestion
  const runAiSplit = async (overrideTask?: Task) => {
    const targetTitle = overrideTask?.title ?? form.title.trim();
    const targetMinutes =
      overrideTask?.estimatedMinutes ?? Math.round(form.estimatedMinutes);

    if (!targetTitle) {
      setFormError('请先填写任务标题再请求 AI 拆解');
      return;
    }
    if (targetMinutes <= 60) {
      setSplitError({
        stepLabel: '拆解条件提示',
        message: '仅对预计耗时超过 60 分钟且可拆分的任务提供 AI 拆解建议。',
      });
      return;
    }

    setSplitLoading(true);
    setSplitError(null);

    const syntheticTask: Task = overrideTask ?? {
      id: editingTaskId ?? 'draft-task',
      title: targetTitle,
      courseId: form.courseId || null,
      deadline: form.hasDeadline
        ? `${form.deadlineDate}T${form.deadlineTime}:00`
        : null,
      estimatedMinutes: targetMinutes,
      splittable: true,
      priority: form.priority,
      timePreference: form.timePreference,
      notes: form.notes,
      status: 'pending',
      source: 'manual',
    };

    try {
      const res = await aiSplitTask(syntheticTask);
      if (!res.ok) {
        setSplitError({
          stepLabel: translateErrorStep(res.step, res.reason),
          message: res.message,
        });
        return;
      }

      setSplitItems(
        res.data.subtasks.map((sub) => ({
          title: sub.title,
          estimatedMinutes: sub.estimatedMinutes,
          notes: sub.notes ?? '',
        })),
      );
      setSplitRationale(res.data.rationale ?? null);
    } catch (err) {
      setSplitError({
        stepLabel: '拆解异常',
        message:
          err instanceof Error
            ? err.message
            : 'AI 拆解请求失败，您仍可直接保存或手动添加子块。',
      });
    } finally {
      setSplitLoading(false);
    }
  };

  const buildDeadlineIso = (): string | null => {
    if (!form.hasDeadline || !form.deadlineDate) return null;
    const t = form.deadlineTime || '23:59';
    return `${form.deadlineDate}T${t}:00`;
  };

  const validateBaseForm = (): boolean => {
    if (!form.title.trim()) {
      setFormError('任务标题不能为空');
      return false;
    }
    if (!Number.isFinite(form.estimatedMinutes) || form.estimatedMinutes < 15) {
      setFormError('预计耗时至少为 15 分钟');
      return false;
    }
    if (form.hasDeadline && !form.deadlineDate) {
      setFormError('请填写截止日期或关闭截止开关');
      return false;
    }
    setFormError(null);
    return true;
  };

  const handleSaveTask = (adoptSplit: boolean) => {
    if (!validateBaseForm()) return;

    const estMins = Math.round(form.estimatedMinutes);
    const deadlineIso = buildDeadlineIso();

    if (adoptSplit) {
      if (!splitItems || splitItems.length === 0) {
        setFormError('请至少保留 1 个拆解子块');
        return;
      }
      if (splitItems.some((item) => !item.title.trim())) {
        setFormError('每个子块都必须填写标题');
        return;
      }
      if (splitItems.some((item) => item.estimatedMinutes < 15)) {
        setFormError('每个子块时长至少为 15 分钟');
        return;
      }
      const sum = splitItems.reduce(
        (acc, item) => acc + Math.round(item.estimatedMinutes),
        0,
      );
      if (sum !== estMins) {
        setFormError(
          `子块总时长（${sum} 分钟）必须严格等于预计耗时（${estMins} 分钟）`,
        );
        return;
      }
    }

    let targetId = editingTaskId;
    if (targetId) {
      updateTask(targetId, {
        title: form.title.trim(),
        courseId: form.courseId || null,
        deadline: deadlineIso,
        estimatedMinutes: estMins,
        splittable: form.splittable,
        priority: form.priority,
        timePreference: form.timePreference,
        notes: form.notes.trim(),
      });
    } else {
      const created = addTask({
        title: form.title.trim(),
        courseId: form.courseId || null,
        deadline: deadlineIso,
        estimatedMinutes: estMins,
        splittable: form.splittable,
        priority: form.priority,
        timePreference: form.timePreference,
        notes: form.notes.trim(),
      });
      targetId = created.id;
    }

    if (adoptSplit && splitItems && targetId) {
      const splitRes = applyAiSplit(targetId, splitItems);
      if (!splitRes.ok) {
        setFormError(splitRes.error ?? '采纳拆解失败');
        return;
      }
      toast.success(
        `已采纳 ${splitItems.length} 个子块（总计 ${estMins} 分钟）`,
        'AI 拆解已保存',
      );
    } else {
      toast.success(
        editingTaskId
          ? '任务已更新'
          : `任务「${form.title.trim()}」已加入任务池`,
      );
    }

    setModalOpen(false);
  };

  const handleAutoBalanceSplit = () => {
    if (!splitItems || splitItems.length === 0) return;
    const est = Math.round(form.estimatedMinutes);
    const othersSum = splitItems
      .slice(0, -1)
      .reduce((s, item) => s + Math.round(item.estimatedMinutes), 0);
    const remainder = est - othersSum;
    if (remainder >= 15) {
      setSplitItems(
        splitItems.map((item, idx) =>
          idx === splitItems.length - 1
            ? { ...item, estimatedMinutes: remainder }
            : item,
        ),
      );
    } else {
      const count = splitItems.length;
      const base = Math.max(15, Math.floor(est / count / 15) * 15);
      setSplitItems(
        splitItems.map((item, idx) => ({
          ...item,
          estimatedMinutes:
            idx === count - 1 ? est - base * (count - 1) : base,
        })),
      );
    }
  };

  const splitSum = useMemo(
    () =>
      splitItems
        ? splitItems.reduce(
            (sum, item) => sum + Math.round(item.estimatedMinutes || 0),
            0,
          )
        : 0,
    [splitItems],
  );
  const splitExactMatch =
    splitItems !== null && splitSum === Math.round(form.estimatedMinutes);

  const filterTabs: Array<{ key: FilterTab; label: string; count: number }> = [
    { key: 'all', label: '全部', count: filterCounts.all },
    { key: 'pending', label: '待排', count: filterCounts.pending },
    { key: 'scheduled', label: '已排', count: filterCounts.scheduled },
    { key: 'overdue', label: '已延期', count: filterCounts.overdue },
    { key: 'completed', label: '已完成', count: filterCounts.completed },
  ];

  const editingTaskObj = editingTaskId
    ? tasks.find((t) => t.id === editingTaskId)
    : undefined;

  return (
    <div
      className={
        compact
          ? 'flex min-w-0 flex-col gap-3.5'
          : 'mx-auto flex w-full max-w-6xl min-w-0 flex-col gap-4 pb-24 md:pb-0'
      }
    >
      {/* Clean Top Bar: Title (full mode) + AI Quick Toggle + New Task */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex items-center gap-2">
          {!compact && (
            <>
              <ListChecks className="h-4 w-4 text-blue-600 dark:text-sky-400" />
              <h2 className="text-base font-bold tracking-tight lg-text-primary">
                任务池
              </h2>
            </>
          )}
          <GlassBadge variant="info" size="sm">
            {filterCounts.pending} 待排
          </GlassBadge>
        </div>

        <div className="flex items-center gap-2">
          {compact && (
            <GlassButton
              variant={aiInputOpen ? 'secondary' : 'ghost'}
              size="xs"
              icon={<Sparkles className="h-3.5 w-3.5 text-indigo-500" />}
              onClick={() => setAiInputOpen((v) => !v)}
            >
              一句话建任务
            </GlassButton>
          )}
          {!compact && onNavigateToCalendar && (
            <GlassButton
              variant="secondary"
              size="sm"
              icon={<Calendar className="h-3.5 w-3.5" />}
              onClick={onNavigateToCalendar}
            >
              返回日程
            </GlassButton>
          )}
          <GlassButton
            variant="primary"
            size={compact ? 'xs' : 'sm'}
            icon={<Plus className="h-3.5 w-3.5" />}
            onClick={() => openCreateModal()}
          >
            新建任务
          </GlassButton>
        </div>
      </div>

      {/* Clean Single-Line AI Natural Language Input (ZERO truncated demo chips!) */}
      {aiInputOpen && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <div className="relative flex min-w-0 flex-1 items-center">
              <Sparkles className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-indigo-500" />
              <input
                type="text"
                value={nlInput}
                onChange={(e) => {
                  setNlInput(e.target.value);
                  if (nlError) setNlError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !nlLoading) {
                    void handleAiParseTask();
                  }
                }}
                placeholder="一句话建任务，如：计组实验二报告，下周五前，预计4小时"
                className="lg-input h-9 min-w-0 flex-1 pr-3 pl-9 text-xs"
                aria-label="一句话建任务"
              />
            </div>
            <GlassButton
              variant="secondary"
              size="sm"
              loading={nlLoading}
              onClick={() => void handleAiParseTask()}
            >
              AI 解析
            </GlassButton>
          </div>

          {nlError && (
            <div
              role="alert"
              className="lg-animate-fade flex flex-col gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400" />
                  <div>
                    <div className="font-semibold text-rose-700 dark:text-rose-300">
                      {nlError.stepLabel}
                    </div>
                    <div className="mt-0.5 lg-text-secondary">
                      {nlError.message}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setNlError(null)}
                  className="lg-btn lg-btn-ghost h-6 w-6 shrink-0 rounded p-0"
                  aria-label="关闭提示"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
              <div className="flex items-center justify-end gap-1.5">
                {nlError.isConfigError && !replayMode && (
                  <GlassButton
                    variant="primary"
                    size="xs"
                    icon={<Sparkles className="h-3 w-3" />}
                    onClick={async () => {
                      await updateLlmConfig({ replayMode: true });
                      toast.success('已开启回放模式');
                      void handleAiParseTask();
                    }}
                  >
                    开启回放模式
                  </GlassButton>
                )}
                <GlassButton
                  variant="secondary"
                  size="xs"
                  onClick={() => {
                    const raw = nlInput.trim();
                    setNlError(null);
                    openCreateModal(raw);
                  }}
                >
                  手动填写
                </GlassButton>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Clean Filter Tabs + Minimal Course Filter Dropdown (with Workload Summary) */}
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        <div className="lg-nav-track lg-no-scrollbar inline-flex w-fit max-w-full items-center gap-0.5 overflow-x-auto rounded-full p-1">
          {filterTabs.map((tab) => {
            const active = activeFilter === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setActiveFilter(tab.key)}
                className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium transition-all ${
                  active
                    ? 'lg-nav-pill-active'
                    : 'lg-text-secondary hover:bg-white/30 dark:hover:bg-white/10'
                }`}
              >
                <span>{tab.label}</span>
                {tab.count > 0 && (
                  <span
                    className={`text-[10px] tabular-nums ${
                      tab.key === 'overdue' && !active
                        ? 'font-semibold text-rose-600 dark:text-rose-400'
                        : 'opacity-75'
                    }`}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {compact && courses.length > 0 && (
          <div className="w-full">
            <select
              aria-label="按课程筛选任务"
              value={selectedCourseId}
              onChange={(e) => setSelectedCourseId(e.target.value)}
              className="lg-input h-8 cursor-pointer px-3 text-xs"
            >
              <option value="">全部课程（{courses.length} 门）</option>
              {courseSummaries.map(({ course, summary }) => (
                <option key={course.id} value={course.id}>
                  {course.name} · 待排{' '}
                  {formatHoursCompact(summary.unscheduledMinutes)} / 已排{' '}
                  {formatHoursCompact(summary.scheduledIncompleteMinutes)} / 已完{' '}
                  {formatHoursCompact(summary.completedMinutes)}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* Full-View Tidy 1-Row Course Workload Filter Strip (FR-206) — replaces redundant <select> */}
      {!compact && courseSummaries.length > 0 && (
        <div className="lg-no-scrollbar flex items-center gap-2 overflow-x-auto pb-1">
          <button
            type="button"
            onClick={() => setSelectedCourseId('')}
            className={`lg-tile flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-xs transition-all ${
              selectedCourseId === ''
                ? 'ring-2 ring-blue-500/60 font-semibold lg-text-primary'
                : 'lg-text-secondary hover:opacity-100 opacity-90'
            }`}
          >
            <span>全部课程</span>
            <span className="text-[11px] tabular-nums lg-text-muted">
              {courses.length}
            </span>
          </button>
          {courseSummaries.map(({ course, summary }) => {
            const selected = selectedCourseId === course.id;
            const pillWorkloadLabel =
              summary.unscheduledMinutes > 0
                ? `待排 ${formatHoursCompact(summary.unscheduledMinutes)}`
                : summary.scheduledIncompleteMinutes > 0
                  ? `已排 ${formatHoursCompact(summary.scheduledIncompleteMinutes)}`
                  : summary.completedMinutes > 0
                    ? `已完 ${formatHoursCompact(summary.completedMinutes)}`
                    : '待排 0h';
            const fullBreakdownTooltip = `${course.name} · 待排 ${formatHoursCompact(summary.unscheduledMinutes)} · 已排 ${formatHoursCompact(summary.scheduledIncompleteMinutes)} · 已完 ${formatHoursCompact(summary.completedMinutes)}`;
            return (
              <button
                key={course.id}
                type="button"
                title={fullBreakdownTooltip}
                onClick={() => setSelectedCourseId(selected ? '' : course.id)}
                className={`lg-tile flex shrink-0 cursor-pointer items-center gap-2 rounded-full px-3 py-1.5 text-xs transition-all ${
                  selected
                    ? 'ring-2 ring-blue-500/60 font-semibold lg-text-primary'
                    : 'lg-text-secondary hover:opacity-100 opacity-90'
                }`}
              >
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: course.color }}
                />
                <span>{course.name}</span>
                <span className="text-[11px] tabular-nums lg-text-muted">
                  {pillWorkloadLabel}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Selected course compact summary readout in drawer mode */}
      {compact && selectedCourseSummary && (
        <div className="lg-tile flex items-center justify-between rounded-xl px-3 py-2 text-[11px]">
          <span className="flex items-center gap-1.5 font-medium lg-text-primary">
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: selectedCourseSummary.course.color }}
            />
            {selectedCourseSummary.course.name}
          </span>
          <span className="tabular-nums lg-text-muted">
            待排 {formatHoursCompact(selectedCourseSummary.summary.unscheduledMinutes)} · 已排{' '}
            {formatHoursCompact(selectedCourseSummary.summary.scheduledIncompleteMinutes)} · 已完{' '}
            {formatHoursCompact(selectedCourseSummary.summary.completedMinutes)}
          </span>
        </div>
      )}

      {/* FR-205 Overdue Alert Strip (only if overdue tasks exist and user isn't already filtering completed) */}
      {overdueTasks.length > 0 && activeFilter !== 'completed' && (
        <div className="rounded-2xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="flex items-center gap-1.5 font-semibold text-rose-700 dark:text-rose-300">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{overdueTasks.length} 项任务已延期（系统不自动改截止）</span>
            </span>
            {activeFilter !== 'overdue' && (
              <button
                type="button"
                onClick={() => setActiveFilter('overdue')}
                className="cursor-pointer text-[11px] font-medium text-rose-700 underline-offset-2 hover:underline dark:text-rose-300"
              >
                仅看延期
              </button>
            )}
          </div>
        </div>
      )}

      {/* Spacious Glass Task Cards */}
      <div
        className={
          compact
            ? 'flex flex-col gap-2.5'
            : 'grid grid-cols-1 gap-3 lg:grid-cols-2'
        }
      >
        {filteredTasks.length === 0 ? (
          <GlassCard
            padding="lg"
            className="col-span-full flex flex-col items-center justify-center gap-2.5 py-10 text-center"
          >
            <div className="text-xs lg-text-muted">
              当前筛选下暂无任务
            </div>
            <GlassButton
              variant="secondary"
              size="sm"
              icon={<Plus className="h-3.5 w-3.5" />}
              onClick={() => openCreateModal()}
            >
              新建任务
            </GlassButton>
          </GlassCard>
        ) : (
          filteredTasks.map((task) => {
            const course = task.courseId
              ? courseMap.get(task.courseId)
              : undefined;
            const isCompleted = task.status === 'completed';
            const statusMeta = TASK_STATUS_LABEL[task.status];
            const prioMeta = TASK_PRIORITY_META[task.priority];
            const deadlineInfo = isCompleted
              ? null
              : formatDeadlineInfo(task.deadline);
            const parentTask = task.parentTaskId
              ? tasks.find((t) => t.id === task.parentTaskId)
              : undefined;
            const parentChildCount = parentTask
              ? containerChildCountMap.get(parentTask.id) ?? 0
              : 0;
            const canSplit =
              task.splittable &&
              task.estimatedMinutes > 60 &&
              !isCompleted &&
              task.status !== 'abandoned';

            return (
              <div
                key={task.id}
                className="lg-card lg-card-interactive flex flex-col gap-2.5 p-3.5"
              >
                {/* Row 1: Color Dot + Title + Quick Actions */}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 flex-1 items-start gap-2.5">
                    <span
                      className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{
                        backgroundColor: course?.color ?? '#3b82f6',
                      }}
                    />
                    <div className="min-w-0 flex-1">
                      <div
                        className={`text-sm leading-snug font-semibold lg-text-primary ${
                          isCompleted ? 'line-through opacity-65' : ''
                        }`}
                      >
                        {task.title}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <GlassBadge variant={statusMeta.variant} size="sm" dot>
                          {statusMeta.label}
                        </GlassBadge>
                        {!isCompleted && task.status !== 'abandoned' && (
                          <span className="inline-flex items-center gap-1 px-1 text-[11px] font-medium lg-text-muted">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_DOT_CLASS[task.priority]}`}
                              aria-hidden="true"
                            />
                            <span>{prioMeta.label}</span>
                          </span>
                        )}
                        {course && (
                          <span className="text-[11px] font-medium lg-text-muted">
                            {course.name}
                          </span>
                        )}
                        {task.source === 'ai_split' && (
                          <GlassBadge variant="purple" size="sm">
                            AI 拆解
                            {parentChildCount > 0
                              ? ` · ${parentChildCount}块`
                              : ''}
                          </GlassBadge>
                        )}
                        {task.source === 'study' && (
                          <GlassBadge variant="info" size="sm">
                            {task.studyBlockType
                              ? STUDY_TYPE_LABEL[task.studyBlockType]
                              : '学习计划'}
                          </GlassBadge>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Clean Action Icons */}
                  <div className="flex shrink-0 items-center gap-0.5">
                    {canSplit && (
                      <button
                        type="button"
                        title="AI 拆解建议"
                        onClick={() => openEditModal(task, true)}
                        className="lg-btn lg-btn-ghost h-7 w-7 rounded-lg p-0 text-indigo-600 dark:text-indigo-400"
                      >
                        <Scissors className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      title="编辑任务"
                      onClick={() => openEditModal(task)}
                      className="lg-btn lg-btn-ghost h-7 w-7 rounded-lg p-0"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="删除任务"
                      onClick={() => setDeleteTarget(task)}
                      className="lg-btn lg-btn-ghost h-7 w-7 rounded-lg p-0 hover:text-rose-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Row 2: Duration + Deadline / Completion Metadata + Preference */}
                <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 pl-5 text-[11px] lg-text-muted">
                  <span className="inline-flex items-center gap-1 tabular-nums">
                    <Clock className="h-3 w-3" />
                    {formatHoursCompact(task.estimatedMinutes)}（
                    {task.estimatedMinutes}m）
                  </span>
                  {isCompleted ? (
                    <span className="inline-flex items-center gap-1 tabular-nums lg-text-muted">
                      <CheckCircle2 className="h-3 w-3 text-emerald-600/75 dark:text-emerald-400/75" />
                      {task.actualMinutes != null
                        ? `已完成 · 实耗 ${task.actualMinutes}m`
                        : '已完成'}
                    </span>
                  ) : (
                    deadlineInfo && (
                      <span
                        className={`inline-flex items-center gap-1 tabular-nums ${
                          deadlineInfo.overdue
                            ? 'font-semibold text-rose-600 dark:text-rose-400'
                            : deadlineInfo.urgent
                              ? 'font-medium text-amber-700 dark:text-amber-300'
                              : ''
                        }`}
                      >
                        <CalendarClock className="h-3 w-3" />
                        {deadlineInfo.text}
                      </span>
                    )
                  )}
                  {!isCompleted && task.timePreference !== 'any' && (
                    <span>{TIME_PREF_LABEL[task.timePreference]}</span>
                  )}
                </div>

                {/* Notes Preview */}
                {task.notes && (
                  <p className="line-clamp-1 pl-5 text-[11px] lg-text-secondary">
                    {task.notes}
                  </p>
                )}

                {/* FR-205 Overdue Quick Actions directly on overdue card */}
                {task.status === 'overdue' && (
                  <div className="lg-divider flex flex-wrap items-center gap-1.5 border-t pt-2.5 pl-5">
                    <GlassButton
                      variant="secondary"
                      size="xs"
                      onClick={() => {
                        const res = postponeOverdueTask(task.id, 2);
                        if (res.ok) {
                          toast.success(`「${task.title}」已顺延 +2 天`);
                        }
                      }}
                    >
                      顺延 +2天
                    </GlassButton>
                    <GlassButton
                      variant="secondary"
                      size="xs"
                      onClick={() => {
                        const res = postponeOverdueTask(task.id, 3);
                        if (res.ok) {
                          toast.success(`「${task.title}」已顺延 +3 天`);
                        }
                      }}
                    >
                      顺延 +3天
                    </GlassButton>
                    {canSplit && (
                      <GlassButton
                        variant="secondary"
                        size="xs"
                        icon={<Scissors className="h-3 w-3" />}
                        onClick={() => openEditModal(task, true)}
                      >
                        AI 拆解
                      </GlassButton>
                    )}
                    <GlassButton
                      variant="ghost"
                      size="xs"
                      onClick={() => setAbandonTarget(task)}
                    >
                      放弃
                    </GlassButton>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* ===================================================================== */}
      {/* Full CRUD + AI Split Modal (FR-201, FR-202, FR-203)                    */}
      {/* ===================================================================== */}
      <GlassModal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        size="lg"
        title={
          <div className="flex flex-wrap items-center gap-2">
            <span>
              {editingTaskId
                ? '编辑任务'
                : isAiDraft
                  ? 'AI 任务草稿（请核对后保存）'
                  : '新建任务'}
            </span>
            {isAiDraft && (
              <GlassBadge variant="info" size="sm">
                草稿待确认
              </GlassBadge>
            )}
            {isAiDraft && aiDraftFromReplay && (
              <GlassBadge variant="purple" size="sm">
                回放模式
              </GlassBadge>
            )}
          </div>
        }
        subtitle="所有字段均可自由修改；AI 拆解严格保持总耗时与原任务一致。"
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <div className="text-xs text-rose-600 dark:text-rose-400">
              {formError ?? ''}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <GlassButton
                variant="secondary"
                size="sm"
                onClick={() => setModalOpen(false)}
              >
                取消
              </GlassButton>
              <GlassButton
                variant={splitItems ? 'secondary' : 'primary'}
                size="sm"
                onClick={() => handleSaveTask(false)}
              >
                {editingTaskId ? '保存修改' : '保存任务'}
              </GlassButton>
              {splitItems && splitItems.length > 0 && (
                <GlassButton
                  variant="primary"
                  size="sm"
                  icon={<CheckCircle2 className="h-4 w-4" />}
                  disabled={!splitExactMatch}
                  onClick={() => handleSaveTask(true)}
                >
                  采纳拆解并保存
                </GlassButton>
              )}
            </div>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <GlassInput
              label="任务标题 *"
              value={form.title}
              onChange={(e) =>
                setForm((f) => ({ ...f, title: e.target.value }))
              }
              placeholder="例如：计组实验二报告"
              containerClassName="sm:col-span-2"
            />

            <GlassSelect
              label="所属课程"
              value={form.courseId}
              onChange={(e) =>
                setForm((f) => ({ ...f, courseId: e.target.value }))
              }
              options={[
                { value: '', label: '不关联课程' },
                ...courses.map((c) => ({ value: c.id, label: c.name })),
              ]}
            />

            <div className="flex flex-col gap-1">
              <GlassInput
                label="预计耗时（分钟）*"
                type="number"
                min={15}
                max={1200}
                step={15}
                value={form.estimatedMinutes}
                onChange={(e) =>
                  setForm((f) => ({
                    ...f,
                    estimatedMinutes: Math.max(15, Number(e.target.value) || 0),
                  }))
                }
              />
              <div className="flex flex-wrap gap-1 pt-0.5">
                {[30, 60, 90, 120, 180, 240].map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() =>
                      setForm((f) => ({ ...f, estimatedMinutes: m }))
                    }
                    className={`cursor-pointer rounded-full border px-2 py-0.5 text-[10px] ${
                      form.estimatedMinutes === m
                        ? 'border-blue-500/60 bg-blue-500/18 font-semibold text-blue-700 dark:text-sky-200'
                        : 'border-white/40 bg-white/25 lg-text-muted dark:border-white/15 dark:bg-white/5'
                    }`}
                  >
                    {m >= 60 && m % 60 === 0 ? `${m / 60}h` : `${m}m`}
                  </button>
                ))}
              </div>
            </div>

            <div className="lg-tile space-y-2 rounded-xl p-3 sm:col-span-2">
              <GlassSwitch
                size="sm"
                checked={form.hasDeadline}
                onChange={(checked) =>
                  setForm((f) => ({ ...f, hasDeadline: checked }))
                }
                label="设置截止时间（DDL）"
                description="排程器将确保所有排程块严格在截止时间前结束"
              />
              {form.hasDeadline && (
                <div className="grid grid-cols-2 gap-2.5 pt-1">
                  <GlassInput
                    label="截止日期"
                    type="date"
                    value={form.deadlineDate}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, deadlineDate: e.target.value }))
                    }
                  />
                  <GlassInput
                    label="截止时刻"
                    type="time"
                    value={form.deadlineTime}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, deadlineTime: e.target.value }))
                    }
                  />
                </div>
              )}
            </div>

            <GlassSelect
              label="优先级"
              value={form.priority}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  priority: e.target.value as TaskPriority,
                }))
              }
              options={[
                { value: 'high', label: '高优先级' },
                { value: 'medium', label: '中优先级' },
                { value: 'low', label: '低优先级' },
              ]}
            />

            <GlassSelect
              label="时段偏好"
              value={form.timePreference}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  timePreference: e.target.value as TimePreference,
                }))
              }
              options={[
                { value: 'any', label: '任意时段' },
                { value: 'day', label: '仅白天（06:00–18:00）' },
                { value: 'night', label: '仅晚间（18:00–24:00）' },
              ]}
            />

            <div className="sm:col-span-2">
              <GlassSwitch
                checked={form.splittable}
                onChange={(checked) => {
                  setForm((f) => ({ ...f, splittable: checked }));
                  if (!checked) {
                    setSplitItems(null);
                    setSplitRationale(null);
                  }
                }}
                label="允许拆分为多个时间块"
                description="开启后求解器可按空档拆块排程，且超过 60 分钟时可使用 AI 拆解建议"
              />
            </div>

            <GlassTextarea
              label="备注"
              rows={2}
              value={form.notes}
              onChange={(e) =>
                setForm((f) => ({ ...f, notes: e.target.value }))
              }
              placeholder="选填：实验要求、参考章节或注意事项"
              containerClassName="sm:col-span-2"
            />
          </div>

          {/* FR-203: Inline AI Split Editor */}
          {form.splittable &&
            form.estimatedMinutes > 60 &&
            !editingTaskObj?.isContainer && (
              <div className="space-y-3 rounded-2xl border border-indigo-500/30 bg-indigo-500/10 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                      <Scissors className="h-4 w-4" />
                      <span>AI 拆解建议</span>
                    </div>
                    <div className="mt-0.5 text-[11px] lg-text-muted">
                      拆分为 2–4 个子块，总时长严格等于 {form.estimatedMinutes}{' '}
                      分钟
                    </div>
                  </div>
                  <GlassButton
                    variant="primary"
                    size="xs"
                    loading={splitLoading}
                    icon={<Sparkles className="h-3.5 w-3.5" />}
                    onClick={() => void runAiSplit()}
                  >
                    {splitItems ? '重新生成拆解' : 'AI 拆解建议'}
                  </GlassButton>
                </div>

                {splitError && (
                  <div className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-300">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                    <div>
                      <div className="font-semibold">
                        {splitError.stepLabel}
                      </div>
                      <div className="mt-0.5">{splitError.message}</div>
                    </div>
                  </div>
                )}

                {splitItems && (
                  <div className="space-y-2.5">
                    {splitRationale && (
                      <div className="text-xs lg-text-secondary">
                        {splitRationale}
                      </div>
                    )}

                    <div className="space-y-2">
                      {splitItems.map((item, idx) => (
                        <div
                          key={idx}
                          className="lg-tile flex flex-wrap items-center gap-2 rounded-xl p-2"
                        >
                          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-indigo-500/20 text-[11px] font-semibold text-indigo-700 dark:text-indigo-200">
                            {idx + 1}
                          </span>
                          <input
                            type="text"
                            value={item.title}
                            onChange={(e) =>
                              setSplitItems((prev) =>
                                prev
                                  ? prev.map((it, i) =>
                                      i === idx
                                        ? { ...it, title: e.target.value }
                                        : it,
                                    )
                                  : prev,
                              )
                            }
                            placeholder="子块标题"
                            className="lg-input h-8 min-w-[150px] flex-1 px-2.5 text-xs"
                          />
                          <div className="flex items-center gap-1">
                            <input
                              type="number"
                              min={15}
                              max={600}
                              step={15}
                              value={item.estimatedMinutes}
                              onChange={(e) =>
                                setSplitItems((prev) =>
                                  prev
                                    ? prev.map((it, i) =>
                                        i === idx
                                          ? {
                                              ...it,
                                              estimatedMinutes: Math.max(
                                                0,
                                                Number(e.target.value) || 0,
                                              ),
                                            }
                                          : it,
                                      )
                                    : prev,
                                )
                              }
                              className="lg-input h-8 w-20 px-2 text-center text-xs"
                            />
                            <span className="text-[11px] lg-text-muted">
                              分钟
                            </span>
                          </div>
                          <button
                            type="button"
                            disabled={splitItems.length <= 1}
                            onClick={() =>
                              setSplitItems((prev) =>
                                prev ? prev.filter((_, i) => i !== idx) : prev,
                              )
                            }
                            className="lg-btn lg-btn-ghost h-7 w-7 rounded-lg p-0 hover:text-rose-600"
                            aria-label="删除子块"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <GlassBadge
                          variant={splitExactMatch ? 'success' : 'danger'}
                          size="sm"
                        >
                          子块总计 {splitSum} / {form.estimatedMinutes} 分钟
                          {splitExactMatch ? '（精确一致）' : '（需一致）'}
                        </GlassBadge>
                        {!splitExactMatch && (
                          <GlassButton
                            variant="secondary"
                            size="xs"
                            onClick={handleAutoBalanceSplit}
                          >
                            自动配平
                          </GlassButton>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <GlassButton
                          variant="secondary"
                          size="xs"
                          icon={<Plus className="h-3 w-3" />}
                          onClick={() =>
                            setSplitItems((prev) => [
                              ...(prev ?? []),
                              {
                                title: `${form.title.trim() || '任务'} · 阶段 ${(prev?.length ?? 0) + 1}`,
                                estimatedMinutes: 30,
                              },
                            ])
                          }
                        >
                          添加子块
                        </GlassButton>
                        <GlassButton
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setSplitItems(null);
                            setSplitRationale(null);
                          }}
                        >
                          收起拆解
                        </GlassButton>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}
        </div>
      </GlassModal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) {
            deleteTask(deleteTarget.id);
            toast.info(`已删除任务「${deleteTarget.title}」`);
            setDeleteTarget(null);
          }
        }}
        title="确认删除任务"
        description={
          deleteTarget
            ? `确定要删除任务「${deleteTarget.title}」吗？其关联的未完成排程块也会一并移除（支持撤销）。`
            : undefined
        }
        confirmText="确认删除"
        variant="danger"
      />

      <ConfirmDialog
        open={Boolean(abandonTarget)}
        onClose={() => setAbandonTarget(null)}
        onConfirm={() => {
          if (abandonTarget) {
            abandonTask(abandonTarget.id);
            toast.info(`已放弃任务「${abandonTarget.title}」`);
            setAbandonTarget(null);
          }
        }}
        title="确认放弃延期任务"
        description={
          abandonTarget
            ? `放弃任务「${abandonTarget.title}」后将不再参与后续排程，其未完成排程块会被移除。`
            : undefined
        }
        confirmText="确认放弃"
        variant="warning"
      />
    </div>
  );
}
