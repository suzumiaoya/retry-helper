import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Ban,
  CalendarMinus,
  CalendarPlus,
  CheckCircle2,
  Edit3,
  ListPlus,
  Plus,
  Scissors,
  Send,
  ShieldAlert,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  addDays,
  formatLocalDateTime,
  parseLocalDateTime,
} from '@/core/dateUtils';
import { DEMO_AI_PROMPTS } from '@/core/demo/replayLibrary';
import type {
  AdjustmentAction,
  AdjustmentPlan,
  Task,
  TaskPriority,
  TaskSplitItem,
  TimePreference,
} from '@/core/types';
import { useAppStore } from '@/store/useAppStore';
import {
  GlassBadge,
  GlassButton,
  GlassInput,
  GlassModal,
  GlassSelect,
  GlassSwitch,
  GlassTextarea,
  toast,
} from '@/ui/components/GlassPrimitives';
import { LiquidGlassSurface } from '@/ui/components/LiquidGlassLens';

type PaletteMode = 'adjust' | 'task';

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
  return '指令解析失败';
}

interface TaskDraftForm {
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

function getActionMeta(action: AdjustmentAction): {
  label: string;
  badgeVariant: 'info' | 'warning' | 'danger' | 'purple' | 'default';
  icon: React.ReactNode;
  detail: string;
} {
  switch (action.type) {
    case 'add_unavailable': {
      const when = action.date
        ? `${action.date} ${action.startTime}–${action.endTime}`
        : action.dayOfWeek
          ? `每周${['', '一', '二', '三', '四', '五', '六', '日'][action.dayOfWeek]} ${action.startTime}–${action.endTime}`
          : `每日 ${action.startTime}–${action.endTime}`;
      return {
        label: '新增不可用时段',
        badgeVariant: 'warning',
        icon: <Ban className="h-3.5 w-3.5" />,
        detail: `${action.label}（${when}）`,
      };
    }
    case 'cancel_course_slot':
      return {
        label: '停课释放空档',
        badgeVariant: 'info',
        icon: <CalendarMinus className="h-3.5 w-3.5" />,
        detail: `${action.courseName ?? '指定课程'}${action.week ? ` · 第 ${action.week} 周` : ''}${action.startTime && action.endTime ? ` ${action.startTime}–${action.endTime}` : ''}`,
      };
    case 'add_fixed_event':
      return {
        label: '新增固定事件',
        badgeVariant: 'purple',
        icon: <CalendarPlus className="h-3.5 w-3.5" />,
        detail: `${action.title}（${action.startTime.slice(0, 16).replace('T', ' ')} ~ ${action.endTime.slice(11, 16)}）`,
      };
    case 'remove_fixed_event':
      return {
        label: '删除固定事件',
        badgeVariant: 'danger',
        icon: <Trash2 className="h-3.5 w-3.5" />,
        detail: '移除指定的固定事件',
      };
    case 'update_task': {
      const parts: string[] = [];
      if (action.patch.deadline !== undefined) {
        parts.push(
          `截止 → ${action.patch.deadline ? action.patch.deadline.slice(0, 16).replace('T', ' ') : '无'}`,
        );
      }
      if (action.patch.priority) {
        parts.push(
          `优先级 → ${PRIORITY_CN[action.patch.priority] ?? action.patch.priority}`,
        );
      }
      if (action.patch.estimatedMinutes) {
        parts.push(`预计耗时 → ${action.patch.estimatedMinutes} 分钟`);
      }
      if (action.patch.timePreference) {
        parts.push(
          `时段偏好 → ${TIME_PREF_CN[action.patch.timePreference] ?? action.patch.timePreference}`,
        );
      }
      return {
        label: '修改任务属性',
        badgeVariant: 'info',
        icon: <Edit3 className="h-3.5 w-3.5" />,
        detail: `${action.taskTitleHint ?? '指定任务'}：${parts.join('，') || '更新字段'}`,
      };
    }
    case 'add_course_restriction':
      return {
        label: '课程时段限制',
        badgeVariant: 'warning',
        icon: <ShieldAlert className="h-3.5 w-3.5" />,
        detail: `${action.courseName ?? '课程'} · ${action.date ?? '周期'} ${action.startTime}–${action.endTime}`,
      };
  }
}

export function AiAdjustmentBar({
  onApplied,
}: {
  onApplied?: () => void;
}): React.JSX.Element {
  const courses = useAppStore((s) => s.courses);
  const replayMode = useAppStore((s) => s.llmConfig.replayMode);
  const updateLlmConfig = useAppStore((s) => s.updateLlmConfig);
  const aiParseAdjustment = useAppStore((s) => s.aiParseAdjustment);
  const applyAdjustmentPlan = useAppStore((s) => s.applyAdjustmentPlan);
  const aiParseTask = useAppStore((s) => s.aiParseTask);
  const aiSplitTask = useAppStore((s) => s.aiSplitTask);
  const addTask = useAppStore((s) => s.addTask);
  const applyAiSplit = useAppStore((s) => s.applyAiSplit);

  // Spotlight Command Palette open/mode state
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [mode, setMode] = useState<PaletteMode>('adjust');
  const [inputText, setInputText] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorInfo, setErrorInfo] = useState<{
    stepLabel: string;
    message: string;
    isConfigError?: boolean;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Adjustment Confirmation Modal (FR-309)
  const [parsedPlan, setParsedPlan] = useState<{
    plan: AdjustmentPlan;
    fromReplay: boolean;
  } | null>(null);
  const [cancelWholeSemester, setCancelWholeSemester] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);

  // Task Draft & Split Confirmation Modal (FR-202, FR-203)
  const [taskDraftModalOpen, setTaskDraftModalOpen] = useState(false);
  const [taskDraftFromReplay, setTaskDraftFromReplay] = useState(false);
  const [taskForm, setTaskForm] = useState<TaskDraftForm>({
    title: '',
    courseId: '',
    hasDeadline: true,
    deadlineDate: formatLocalDateTime(addDays(new Date(), 3)).slice(0, 10),
    deadlineTime: '23:59',
    estimatedMinutes: 120,
    splittable: true,
    priority: 'medium',
    timePreference: 'any',
    notes: '',
  });
  const [taskFormError, setTaskFormError] = useState<string | null>(null);
  const [splitLoading, setSplitLoading] = useState(false);
  const [splitError, setSplitError] = useState<string | null>(null);
  const [splitRationale, setSplitRationale] = useState<string | null>(null);
  const [splitItems, setSplitItems] = useState<TaskSplitItem[] | null>(null);

  // Global Cmd+K / Ctrl+K shortcut to toggle Spotlight Command Palette
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
      } else if (e.key === 'Escape' && paletteOpen) {
        e.stopPropagation();
        setPaletteOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [paletteOpen]);

  // Autofocus input whenever Spotlight opens or mode switches
  useEffect(() => {
    if (paletteOpen) {
      const id = window.setTimeout(() => inputRef.current?.focus(), 20);
      return () => window.clearTimeout(id);
    }
  }, [paletteOpen, mode]);

  const handleSubmitPalette = async (overrideText?: string) => {
    const query = (overrideText ?? inputText).trim();
    if (!query) {
      setErrorInfo({
        stepLabel: '输入提示',
        message:
          mode === 'adjust'
            ? '请输入一句调整指令，例如“周三晚上不行”或“周四下午没课了”。'
            : '请输入一句任务描述，例如“计组实验二报告，下周五前写完，大约4小时”。',
      });
      return;
    }

    setLoading(true);
    setErrorInfo(null);
    setApplyError(null);

    try {
      if (mode === 'adjust') {
        const res = await aiParseAdjustment(query);
        if (!res.ok) {
          setErrorInfo({
            stepLabel: translateErrorStep(res.step, res.reason),
            message: res.message,
            isConfigError:
              res.step === 'config_check' || res.reason === 'missing_api_key',
          });
          return;
        }
        if (!res.data.understood || res.data.actions.length === 0) {
          setErrorInfo({
            stepLabel: '未能识别明确调整',
            message:
              res.data.explanation ||
              '未能识别出明确的结构化变更，当前日程保持不变。',
          });
          return;
        }
        const hasWholeSemester = res.data.actions.some(
          (a) => a.type === 'cancel_course_slot' && a.scope === 'all_weeks',
        );
        setCancelWholeSemester(hasWholeSemester);
        setPaletteOpen(false);
        setParsedPlan({ plan: res.data, fromReplay: res.fromReplay });
      } else {
        const res = await aiParseTask(query);
        if (!res.ok) {
          setErrorInfo({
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
            // fallback
          }
        }

        setTaskForm({
          title: draft.title || query.slice(0, 24),
          courseId: matchedCourseId,
          hasDeadline: Boolean(draft.deadline),
          deadlineDate,
          deadlineTime,
          estimatedMinutes: Math.max(
            15,
            Math.round(draft.estimatedMinutes || 60),
          ),
          splittable: draft.splittable,
          priority: draft.priority || 'medium',
          timePreference: draft.timePreference || 'any',
          notes: draft.notes || '',
        });
        setTaskDraftFromReplay(res.fromReplay);
        setTaskFormError(null);
        setSplitItems(null);
        setSplitRationale(null);
        setSplitError(null);
        setPaletteOpen(false);
        setInputText('');
        setTaskDraftModalOpen(true);
      }
    } catch (err) {
      setErrorInfo({
        stepLabel: '解析异常',
        message:
          err instanceof Error
            ? err.message
            : '解析出现未知错误，原日程数据未受影响。',
      });
    } finally {
      setLoading(false);
    }
  };

  const handleEnableReplayAndRetry = async () => {
    await updateLlmConfig({ replayMode: true });
    toast.success('已开启回放模式（离线零网络请求）');
    if (inputText.trim()) {
      void handleSubmitPalette(inputText);
    } else {
      setErrorInfo(null);
    }
  };

  const handleConfirmAdjustment = () => {
    if (!parsedPlan) return;
    setApplyError(null);
    const res = applyAdjustmentPlan(parsedPlan.plan, {
      cancelWholeSemester,
    });
    if (!res.ok) {
      setApplyError(
        res.error ?? '结构化校验未通过，已放弃本次变更，原数据未受影响。',
      );
      toast.error(res.error ?? '调整校验失败，未修改日程');
      return;
    }
    setParsedPlan(null);
    setInputText('');
    setErrorInfo(null);
    toast.info('已生成局部重排预览，请核对前后对比后确认生效');
    onApplied?.();
  };

  // AI Split inside Spotlight Task Draft Modal
  const handleRunSplit = async () => {
    if (!taskForm.title.trim()) {
      setTaskFormError('请先填写任务标题');
      return;
    }
    if (taskForm.estimatedMinutes <= 60) {
      setSplitError('仅对预计耗时超过 60 分钟且可拆分的任务提供 AI 拆解建议');
      return;
    }
    setSplitLoading(true);
    setSplitError(null);
    const syntheticTask: Task = {
      id: 'spotlight-draft',
      title: taskForm.title.trim(),
      courseId: taskForm.courseId || null,
      deadline: taskForm.hasDeadline
        ? `${taskForm.deadlineDate}T${taskForm.deadlineTime}:00`
        : null,
      estimatedMinutes: Math.round(taskForm.estimatedMinutes),
      splittable: true,
      priority: taskForm.priority,
      timePreference: taskForm.timePreference,
      notes: taskForm.notes,
      status: 'pending',
      source: 'manual',
    };
    try {
      const res = await aiSplitTask(syntheticTask);
      if (!res.ok) {
        setSplitError(res.message);
        return;
      }
      setSplitItems(
        res.data.subtasks.map((s) => ({
          title: s.title,
          estimatedMinutes: s.estimatedMinutes,
          notes: s.notes ?? '',
        })),
      );
      setSplitRationale(res.data.rationale ?? null);
    } catch (err) {
      setSplitError(err instanceof Error ? err.message : '拆解请求失败');
    } finally {
      setSplitLoading(false);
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
    splitItems !== null && splitSum === Math.round(taskForm.estimatedMinutes);

  const handleAutoBalanceSplit = () => {
    if (!splitItems || splitItems.length === 0) return;
    const est = Math.round(taskForm.estimatedMinutes);
    const others = splitItems
      .slice(0, -1)
      .reduce((s, it) => s + Math.round(it.estimatedMinutes), 0);
    const rem = est - others;
    if (rem >= 15) {
      setSplitItems(
        splitItems.map((it, i) =>
          i === splitItems.length - 1 ? { ...it, estimatedMinutes: rem } : it,
        ),
      );
    } else {
      const count = splitItems.length;
      const base = Math.max(15, Math.floor(est / count / 15) * 15);
      setSplitItems(
        splitItems.map((it, i) => ({
          ...it,
          estimatedMinutes: i === count - 1 ? est - base * (count - 1) : base,
        })),
      );
    }
  };

  const handleSaveTaskDraft = (adoptSplit: boolean) => {
    const cleanTitle = taskForm.title.trim();
    if (!cleanTitle) {
      setTaskFormError('任务标题不能为空');
      return;
    }
    const estMins = Math.round(taskForm.estimatedMinutes);
    if (!Number.isFinite(estMins) || estMins < 15) {
      setTaskFormError('预计耗时至少为 15 分钟');
      return;
    }
    if (adoptSplit) {
      if (!splitItems || splitItems.length === 0) {
        setTaskFormError('请至少保留 1 个子块');
        return;
      }
      if (splitItems.some((it) => !it.title.trim() || it.estimatedMinutes < 15)) {
        setTaskFormError('每个子块需填写标题且时长不少于 15 分钟');
        return;
      }
      if (splitSum !== estMins) {
        setTaskFormError(`子块总时长（${splitSum}m）必须等于预计耗时（${estMins}m）`);
        return;
      }
    }

    const created = addTask({
      title: cleanTitle,
      courseId: taskForm.courseId || null,
      deadline: taskForm.hasDeadline
        ? `${taskForm.deadlineDate}T${taskForm.deadlineTime || '23:59'}:00`
        : null,
      estimatedMinutes: estMins,
      splittable: taskForm.splittable,
      priority: taskForm.priority,
      timePreference: taskForm.timePreference,
      notes: taskForm.notes.trim(),
    });

    if (adoptSplit && splitItems) {
      const splitRes = applyAiSplit(created.id, splitItems);
      if (!splitRes.ok) {
        setTaskFormError(splitRes.error ?? '采纳拆解失败');
        return;
      }
      toast.success(
        `已采纳 ${splitItems.length} 个子块，点击顶部「排程」即可安排`,
        '任务已拆解保存',
      );
    } else {
      toast.success(`任务「${cleanTitle}」已加入任务池`);
    }

    setTaskDraftModalOpen(false);
    onApplied?.();
  };

  const hasCancelCourseAction =
    parsedPlan?.plan.actions.some((a) => a.type === 'cancel_course_slot') ??
    false;

  const starterHints =
    mode === 'adjust'
      ? DEMO_AI_PROMPTS.parse_adjustment.slice(0, 3)
      : DEMO_AI_PROMPTS.parse_task.slice(0, 3);

  return (
    <>
      {/* Apple macOS Tahoe Floating Spotlight Liquid Glass Pill (Desktop Bottom-Center) */}
      <div className="pointer-events-none fixed bottom-4 left-1/2 z-40 hidden -translate-x-1/2 md:block">
        <LiquidGlassSurface
          as="button"
          type="button"
          variant="spotlight"
          radius="pill"
          onClick={() => {
            setErrorInfo(null);
            setPaletteOpen(true);
          }}
          aria-label="打开智能指令面板"
          className="pointer-events-auto h-[46px] w-[372px] max-w-[calc(100vw-32px)] cursor-pointer"
          contentClassName="justify-between gap-3 px-4"
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#007AFF] text-white shadow-[0_2px_6px_rgba(0,122,255,0.35)] dark:bg-[#0A84FF]">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <span className="truncate text-[13px] font-medium lg-text-primary">
              一句话建任务或调整日程…
            </span>
          </span>

          <kbd className="shrink-0 rounded-md border border-black/10 bg-black/[0.06] px-1.5 py-0.5 font-sans text-[10px] font-semibold lg-text-secondary dark:border-white/15 dark:bg-white/[0.10]">
            ⌘K
          </kbd>
        </LiquidGlassSurface>
      </div>

      {/* iOS 26 Mobile Floating Liquid Glass AI Pill Button (Cleanly above bottom tab bar) */}
      <div className="pointer-events-none fixed right-4 bottom-[calc(max(12px,env(safe-area-inset-bottom))+68px)] z-40 md:hidden">
        <LiquidGlassSurface
          as="button"
          type="button"
          variant="spotlight"
          radius="pill"
          onClick={() => {
            setErrorInfo(null);
            setPaletteOpen(true);
          }}
          aria-label="打开 AI 智能助手"
          className="pointer-events-auto h-[44px] cursor-pointer"
          contentClassName="gap-2 px-3.5"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#007AFF] text-white shadow-[0_2px_8px_rgba(0,122,255,0.4)] dark:bg-[#0A84FF]">
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <span className="text-[13px] font-semibold tracking-tight lg-text-primary">
            AI
          </span>
        </LiquidGlassSurface>
      </div>

      {/* Floating Glass Spotlight Command Palette (Bottom Sheet on Mobile, Centered Spotlight on Desktop) */}
      {paletteOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="lg-animate-fade fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-start sm:px-4 sm:pt-[14vh]"
            style={{ backgroundColor: 'var(--lg-backdrop-scrim)' }}
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) {
                setPaletteOpen(false);
              }
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label="AI 智能指令面板"
              className="lg-modal lg-animate-sheet-up sm:lg-animate-spotlight w-full max-w-xl overflow-hidden rounded-t-[26px] rounded-b-none p-4 pb-[max(18px,env(safe-area-inset-bottom))] sm:rounded-[22px] sm:pb-4"
            >
              <div
                aria-hidden="true"
                className="mx-auto mb-3 h-1 w-9 rounded-full bg-black/15 sm:hidden dark:bg-white/20"
              />
              {/* Segmented Toggle Header */}
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <div className="lg-nav-track inline-flex rounded-full p-0.5">
                    <button
                      type="button"
                      onClick={() => {
                        setMode('adjust');
                        setErrorInfo(null);
                      }}
                      className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-all ${
                        mode === 'adjust'
                          ? 'lg-nav-pill-active'
                          : 'lg-text-secondary'
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>调整日程</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setMode('task');
                        setErrorInfo(null);
                      }}
                      className={`flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-all ${
                        mode === 'task'
                          ? 'lg-nav-pill-active'
                          : 'lg-text-secondary'
                      }`}
                    >
                      <ListPlus className="h-3.5 w-3.5" />
                      <span>新建任务</span>
                    </button>
                  </div>
                  {replayMode && (
                    <GlassBadge variant="purple" size="sm" dot>
                      回放
                    </GlassBadge>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setPaletteOpen(false)}
                  aria-label="关闭指令面板"
                  className="lg-btn lg-btn-ghost h-7 w-7 rounded-full p-0"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>

              {/* Main Spotlight Input Row */}
              <div className="flex items-center gap-2">
                <input
                  ref={inputRef}
                  type="text"
                  value={inputText}
                  onChange={(e) => {
                    setInputText(e.target.value);
                    if (errorInfo) setErrorInfo(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !loading) {
                      void handleSubmitPalette();
                    }
                  }}
                  placeholder={
                    mode === 'adjust'
                      ? '输入调整指令，例如：周三晚上不行 / 周四下午没课了…'
                      : '输入任务描述，例如：计组实验二报告，下周五前完成，约4小时…'
                  }
                  className="lg-input h-11 flex-1 px-4 text-sm"
                  aria-label={mode === 'adjust' ? '调整日程指令' : '新建任务描述'}
                />
                <GlassButton
                  variant="primary"
                  size="lg"
                  loading={loading}
                  icon={<Send className="h-4 w-4" />}
                  onClick={() => void handleSubmitPalette()}
                >
                  解析
                </GlassButton>
              </div>

              {/* Error Feedback inside Palette (never touches store data; 100% Chinese labels) */}
              {errorInfo && (
                <div
                  role="alert"
                  className="mt-3 flex flex-col gap-2.5 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="font-semibold text-rose-700 dark:text-rose-300">
                        {errorInfo.stepLabel}
                      </div>
                      <div className="lg-text-secondary">
                        {errorInfo.message}
                      </div>
                      <div className="text-[11px] lg-text-muted">
                        当前日程数据未被修改，您也可以直接点击日历空白处或拖拽调整。
                      </div>
                    </div>
                  </div>
                  {errorInfo.isConfigError && !replayMode && (
                    <div className="flex items-center justify-end">
                      <GlassButton
                        variant="primary"
                        size="xs"
                        icon={<Sparkles className="h-3.5 w-3.5" />}
                        onClick={() => void handleEnableReplayAndRetry()}
                      >
                        开启回放模式
                      </GlassButton>
                    </div>
                  )}
                </div>
              )}

              {/* Subtle 1-line starter hints inside open palette only */}
              <div className="mt-3 flex items-center gap-1.5 overflow-x-auto pb-0.5 text-[11px]">
                <span className="shrink-0 lg-text-muted">试试：</span>
                {starterHints.map((hint) => (
                  <button
                    key={hint}
                    type="button"
                    disabled={loading}
                    onClick={() => {
                      setInputText(hint);
                      inputRef.current?.focus();
                    }}
                    className="lg-tile shrink-0 cursor-pointer rounded-full px-2.5 py-1 text-[11px] transition-opacity hover:opacity-100 lg-text-secondary opacity-85"
                  >
                    {hint}
                  </button>
                ))}
              </div>
            </div>
          </div>,
          document.body,
        )}

      {/* ===================================================================== */}
      {/* FR-309 / AC-06: "将要做以下修改" Confirmation Modal                    */}
      {/* ===================================================================== */}
      <GlassModal
        open={Boolean(parsedPlan)}
        onClose={() => {
          setParsedPlan(null);
          setApplyError(null);
        }}
        size="md"
        title={
          <div className="flex flex-wrap items-center gap-2">
            <span>将要做以下修改</span>
            {parsedPlan?.fromReplay && (
              <GlassBadge variant="purple" size="sm">
                演示回放结果
              </GlassBadge>
            )}
          </div>
        }
        subtitle="AI 仅做语义解析，确认后由确定性求解器执行局部重排并展示前后对比。"
        footer={
          <>
            <GlassButton
              variant="secondary"
              size="sm"
              onClick={() => {
                setParsedPlan(null);
                setApplyError(null);
              }}
            >
              取消
            </GlassButton>
            <GlassButton
              variant="primary"
              size="sm"
              icon={<CheckCircle2 className="h-4 w-4" />}
              onClick={handleConfirmAdjustment}
            >
              确认修改并预览重排
            </GlassButton>
          </>
        }
      >
        {parsedPlan && (
          <div className="space-y-4">
            <div className="lg-tile rounded-xl px-3.5 py-2.5 text-xs">
              <div className="lg-text-muted">原始指令</div>
              <div className="mt-0.5 font-medium lg-text-primary">
                “{parsedPlan.plan.rawInput}”
              </div>
              {parsedPlan.plan.explanation && (
                <div className="mt-1 text-[11px] lg-text-secondary">
                  {parsedPlan.plan.explanation}
                </div>
              )}
            </div>

            <div className="space-y-2">
              <div className="text-xs font-semibold lg-text-secondary">
                结构化变更（{parsedPlan.plan.actions.length} 项）
              </div>
              {parsedPlan.plan.actions.map((action, idx) => {
                const meta = getActionMeta(action);
                return (
                  <div
                    key={idx}
                    className="lg-tile flex items-start gap-3 rounded-xl p-3"
                  >
                    <GlassBadge
                      variant={meta.badgeVariant}
                      size="sm"
                      icon={meta.icon}
                      className="mt-0.5 shrink-0"
                    >
                      {meta.label}
                    </GlassBadge>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="text-xs font-semibold lg-text-primary">
                        {action.summary}
                      </div>
                      <div className="text-[11px] lg-text-muted">
                        {meta.detail}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {hasCancelCourseAction && (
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

            {applyError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <div>
                  <div className="font-semibold">结构化校验未通过</div>
                  <div className="mt-0.5">{applyError}</div>
                </div>
              </div>
            )}
          </div>
        )}
      </GlassModal>

      {/* ===================================================================== */}
      {/* FR-202 / FR-203: Spotlight Task Draft & AI Split Confirmation Modal    */}
      {/* ===================================================================== */}
      <GlassModal
        open={taskDraftModalOpen}
        onClose={() => setTaskDraftModalOpen(false)}
        size="lg"
        title={
          <div className="flex flex-wrap items-center gap-2">
            <span>确认 AI 任务草稿</span>
            <GlassBadge variant="info" size="sm">
              草稿待确认
            </GlassBadge>
            {taskDraftFromReplay && (
              <GlassBadge variant="purple" size="sm">
                回放模式
              </GlassBadge>
            )}
          </div>
        }
        subtitle="所有字段均可调整；预计耗时超过 60 分钟时可直接请求 AI 拆解建议。"
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-rose-600 dark:text-rose-400">
              {taskFormError ?? ''}
            </span>
            <div className="flex items-center gap-2">
              <GlassButton
                variant="secondary"
                size="sm"
                onClick={() => setTaskDraftModalOpen(false)}
              >
                取消
              </GlassButton>
              <GlassButton
                variant={splitItems ? 'secondary' : 'primary'}
                size="sm"
                onClick={() => handleSaveTaskDraft(false)}
              >
                保存任务
              </GlassButton>
              {splitItems && splitItems.length > 0 && (
                <GlassButton
                  variant="primary"
                  size="sm"
                  icon={<CheckCircle2 className="h-4 w-4" />}
                  disabled={!splitExactMatch}
                  onClick={() => handleSaveTaskDraft(true)}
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
              value={taskForm.title}
              onChange={(e) =>
                setTaskForm((f) => ({ ...f, title: e.target.value }))
              }
              containerClassName="sm:col-span-2"
            />

            <GlassSelect
              label="所属课程"
              value={taskForm.courseId}
              onChange={(e) =>
                setTaskForm((f) => ({ ...f, courseId: e.target.value }))
              }
              options={[
                { value: '', label: '不关联课程' },
                ...courses.map((c) => ({ value: c.id, label: c.name })),
              ]}
            />

            <GlassInput
              label="预计耗时（分钟）*"
              type="number"
              min={15}
              max={1200}
              step={15}
              value={taskForm.estimatedMinutes}
              onChange={(e) =>
                setTaskForm((f) => ({
                  ...f,
                  estimatedMinutes: Math.max(15, Number(e.target.value) || 0),
                }))
              }
            />

            <div className="lg-tile space-y-2 rounded-xl p-3 sm:col-span-2">
              <GlassSwitch
                size="sm"
                checked={taskForm.hasDeadline}
                onChange={(checked) =>
                  setTaskForm((f) => ({ ...f, hasDeadline: checked }))
                }
                label="设置截止时间（DDL）"
              />
              {taskForm.hasDeadline && (
                <div className="grid grid-cols-2 gap-2.5 pt-1">
                  <GlassInput
                    label="截止日期"
                    type="date"
                    value={taskForm.deadlineDate}
                    onChange={(e) =>
                      setTaskForm((f) => ({
                        ...f,
                        deadlineDate: e.target.value,
                      }))
                    }
                  />
                  <GlassInput
                    label="截止时刻"
                    type="time"
                    value={taskForm.deadlineTime}
                    onChange={(e) =>
                      setTaskForm((f) => ({
                        ...f,
                        deadlineTime: e.target.value,
                      }))
                    }
                  />
                </div>
              )}
            </div>

            <GlassSelect
              label="优先级"
              value={taskForm.priority}
              onChange={(e) =>
                setTaskForm((f) => ({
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
              value={taskForm.timePreference}
              onChange={(e) =>
                setTaskForm((f) => ({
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
                checked={taskForm.splittable}
                onChange={(checked) => {
                  setTaskForm((f) => ({ ...f, splittable: checked }));
                  if (!checked) {
                    setSplitItems(null);
                    setSplitRationale(null);
                  }
                }}
                label="允许拆分为多个时间块"
              />
            </div>

            <GlassTextarea
              label="备注"
              rows={2}
              value={taskForm.notes}
              onChange={(e) =>
                setTaskForm((f) => ({ ...f, notes: e.target.value }))
              }
              containerClassName="sm:col-span-2"
            />
          </div>

          {/* Inline AI Split Suggestion */}
          {taskForm.splittable && taskForm.estimatedMinutes > 60 && (
            <div className="space-y-3 rounded-2xl border border-indigo-500/30 bg-indigo-500/10 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
                    <Scissors className="h-4 w-4" />
                    <span>AI 拆解建议</span>
                  </div>
                  <div className="mt-0.5 text-[11px] lg-text-muted">
                    拆为 2–4 个子块，总耗时严格保持 {taskForm.estimatedMinutes}{' '}
                    分钟
                  </div>
                </div>
                <GlassButton
                  variant="primary"
                  size="xs"
                  loading={splitLoading}
                  icon={<Sparkles className="h-3.5 w-3.5" />}
                  onClick={() => void handleRunSplit()}
                >
                  {splitItems ? '重新生成' : 'AI 拆解建议'}
                </GlassButton>
              </div>

              {splitError && (
                <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-300">
                  {splitError}
                </div>
              )}

              {splitItems && (
                <div className="space-y-2">
                  {splitRationale && (
                    <div className="text-xs lg-text-secondary">
                      {splitRationale}
                    </div>
                  )}
                  {splitItems.map((item, idx) => (
                    <div
                      key={idx}
                      className="lg-tile flex items-center gap-2 rounded-xl p-2"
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
                        className="lg-input h-8 flex-1 px-2.5 text-xs"
                      />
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
                      <span className="text-[11px] lg-text-muted">分钟</span>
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
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-2">
                      <GlassBadge
                        variant={splitExactMatch ? 'success' : 'danger'}
                        size="sm"
                      >
                        合计 {splitSum} / {taskForm.estimatedMinutes} 分钟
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
                    <GlassButton
                      variant="secondary"
                      size="xs"
                      icon={<Plus className="h-3 w-3" />}
                      onClick={() =>
                        setSplitItems((prev) => [
                          ...(prev ?? []),
                          {
                            title: `${taskForm.title.trim() || '任务'} · 阶段 ${(prev?.length ?? 0) + 1}`,
                            estimatedMinutes: 30,
                          },
                        ])
                      }
                    >
                      添加子块
                    </GlassButton>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </GlassModal>
    </>
  );
}
