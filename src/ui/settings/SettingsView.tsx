import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  CalendarCog,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Database,
  Download,
  Eye,
  EyeOff,
  FolderOpen,
  HardDrive,
  History,
  Image as ImageIcon,
  Info,
  KeyRound,
  Link2,
  Monitor,
  Moon,
  Mountain,
  Palette,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Upload,
  Wifi,
  X,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_CONSTRAINTS,
  DEFAULT_PERIODS,
  type Constraints,
  type DayOfWeek,
  type LlmConfig,
  type PeriodItem,
  type UnavailableSlot,
  type WallpaperMode,
} from '@/core/types';
import {
  formatLocalDate,
  getWeekNumberForDate,
  timeStrToMinutes,
} from '@/core/dateUtils';
import {
  getDesktopInfo,
  getPlatformDisplayName,
  openDesktopDataDir,
  saveDesktopBackupSnapshot,
  type DesktopRuntimeInfo,
} from '@/services/desktop';
import { checkForAppUpdate } from '@/services/updater';
import {
  fetchLlmModels,
  getOutboundFieldsPreview,
  isLocalhostUrl,
  normalizeModelsUrl,
  testLlmConnection,
} from '@/services/llm';
import { isTauriRuntime } from '@/services/storage';
import { useAppStore } from '@/store/useAppStore';
import {
  ConfirmDialog,
  GlassBadge,
  GlassButton,
  GlassCard,
  GlassInput,
  GlassModal,
  GlassSelect,
  GlassSwitch,
  toast,
} from '@/ui/components/GlassPrimitives';

export type SettingsSection =
  | 'semester'
  | 'constraints'
  | 'ai'
  | 'backup'
  | 'appearance';

export interface SettingsViewProps {
  requestedSection?: { section: SettingsSection; nonce: number } | null;
}

const MAX_WALLPAPER_EDGE = 1920;

function estimateDataUrlKb(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  const base64Len = commaIdx >= 0 ? dataUrl.length - commaIdx - 1 : dataUrl.length;
  return Math.max(1, Math.round((base64Len * 3) / 4 / 1024));
}

async function compressWallpaperFile(file: File): Promise<{
  dataUrl: string;
  width: number;
  height: number;
  sizeKb: number;
}> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(new Error('无法读取该图片文件，请选择 PNG / JPG / WebP 等有效图片'));
      el.src = objectUrl;
    });

    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    if (!naturalW || !naturalH) {
      throw new Error('图片尺寸无效');
    }

    const scale = Math.min(1, MAX_WALLPAPER_EDGE / Math.max(naturalW, naturalH));
    const targetW = Math.max(1, Math.round(naturalW * scale));
    const targetH = Math.max(1, Math.round(naturalH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('浏览器画布不可用，无法压缩壁纸');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, targetW, targetH);

    let dataUrl = canvas.toDataURL('image/jpeg', 0.84);
    if (dataUrl.length > 1_800_000) {
      dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    }
    return {
      dataUrl,
      width: targetW,
      height: targetH,
      sizeKb: estimateDataUrlKb(dataUrl),
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

const PROVIDER_PRESETS = [
  {
    providerName: 'DeepSeek (OpenAI 兼容)',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  {
    providerName: 'Gemini (Google OpenAI 兼容)',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  {
    providerName: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  {
    providerName: 'Claude (中转/兼容接口)',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-3.7-sonnet',
  },
  {
    providerName: '通义千问 (DashScope)',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
  },
  {
    providerName: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
  },
  {
    providerName: 'OpenRouter 聚合中转',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
  },
  {
    providerName: '硅基流动 (SiliconFlow)',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3',
  },
  {
    providerName: 'Ollama / 本地转发',
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen2.5:7b',
  },
] as const;

const COMMON_CHAT_MODEL_PATTERNS = [
  /deepseek-chat/i,
  /gpt-4o-mini/i,
  /gpt-4o/i,
  /qwen-plus/i,
  /qwen-turbo/i,
  /qwen2\.5/i,
  /glm-4-flash/i,
  /glm-4/i,
  /claude-3/i,
  /gemini/i,
  /llama/i,
  /mistral/i,
];

const NON_CHAT_MODEL_PATTERN =
  /(?:embed|embedding|rerank|whisper|tts|dall-e|moderation|audio|transcribe|bge-|text-embedding)/i;

function pickPreferredChatModel(models: string[]): string {
  if (models.length === 0) return '';
  for (const pattern of COMMON_CHAT_MODEL_PATTERNS) {
    const matched = models.find(
      (id) => pattern.test(id) && !NON_CHAT_MODEL_PATTERN.test(id),
    );
    if (matched) return matched;
  }
  const firstChatLike = models.find((id) => !NON_CHAT_MODEL_PATTERN.test(id));
  return firstChatLike ?? models[0];
}

const DAY_LABELS: Record<DayOfWeek, string> = {
  1: '每周一',
  2: '每周二',
  3: '每周三',
  4: '每周四',
  5: '每周五',
  6: '每周六',
  7: '每周日',
};

type SlotKind = 'daily' | 'weekly' | 'date';

function describeSlotScope(slot: UnavailableSlot): string {
  if (slot.date) return `单日 ${slot.date}`;
  if (slot.dayOfWeek != null) return DAY_LABELS[slot.dayOfWeek];
  return '每天';
}

export function SettingsView({ requestedSection }: SettingsViewProps = {}) {
  const settings = useAppStore((s) => s.settings);
  const constraints = useAppStore((s) => s.constraints);
  const llmConfig = useAppStore((s) => s.llmConfig);
  const uiPreferences = useAppStore((s) => s.uiPreferences);
  const courses = useAppStore((s) => s.courses);
  const tasks = useAppStore((s) => s.tasks);
  const blocks = useAppStore((s) => s.blocks);
  const snapshots = useAppStore((s) => s.snapshots);

  const updateSettings = useAppStore((s) => s.updateSettings);
  const updateConstraints = useAppStore((s) => s.updateConstraints);
  const resetConstraintsToDefault = useAppStore(
    (s) => s.resetConstraintsToDefault,
  );
  const findConflictsForState = useAppStore((s) => s.findConflictsForState);
  const previewLocalReschedule = useAppStore((s) => s.previewLocalReschedule);
  const markBlocksNeedsReview = useAppStore((s) => s.markBlocksNeedsReview);
  const updateLlmConfig = useAppStore((s) => s.updateLlmConfig);
  const clearApiKey = useAppStore((s) => s.clearApiKey);
  const setUiPreferences = useAppStore((s) => s.setUiPreferences);
  const loadDemoData = useAppStore((s) => s.loadDemoData);
  const exportBackupJson = useAppStore((s) => s.exportBackupJson);
  const importBackupJson = useAppStore((s) => s.importBackupJson);
  const restoreInitialSnapshot = useAppStore((s) => s.restoreInitialSnapshot);
  const resetAllData = useAppStore((s) => s.resetAllData);

  const [activeSection, setActiveSection] = useState<SettingsSection>(
    () => requestedSection?.section ?? 'semester',
  );

  // Wallpaper customization local state
  const [wallpaperUrlInput, setWallpaperUrlInput] = useState(
    () => uiPreferences.customWallpaperUrl ?? '',
  );
  const [uploadingWallpaper, setUploadingWallpaper] = useState(false);
  const [uploadedDimensions, setUploadedDimensions] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const wallpaperFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (requestedSection?.section) {
      setActiveSection(requestedSection.section);
    }
  }, [requestedSection]);

  useEffect(() => {
    setWallpaperUrlInput(uiPreferences.customWallpaperUrl ?? '');
  }, [uiPreferences.customWallpaperUrl]);

  // Semester & Period local draft
  const [termStartDate, setTermStartDate] = useState(settings.termStartDate);
  const [currentWeekOverride, setCurrentWeekOverride] = useState(
    settings.currentWeekOverride != null
      ? String(settings.currentWeekOverride)
      : '',
  );
  const [studyTargetCoeff, setStudyTargetCoeff] = useState(
    String(settings.studyTargetCoeff),
  );
  const [periodsDraft, setPeriodsDraft] = useState<PeriodItem[]>(() =>
    settings.periods.map((p) => ({ ...p })),
  );

  // Constraints local draft
  const [constraintsDraft, setConstraintsDraft] = useState<Constraints>(() => ({
    ...constraints,
    unavailableSlots: constraints.unavailableSlots.map((u) => ({ ...u })),
  }));
  const [slotLabel, setSlotLabel] = useState('');
  const [slotKind, setSlotKind] = useState<SlotKind>('weekly');
  const [slotDayOfWeek, setSlotDayOfWeek] = useState<DayOfWeek>(3);
  const [slotDate, setSlotDate] = useState('');
  const [slotStart, setSlotStart] = useState('18:00');
  const [slotEnd, setSlotEnd] = useState('22:00');
  const [conflictPrompt, setConflictPrompt] = useState<{
    nextConstraints: Constraints;
    conflictingBlockIds: string[];
    lockedConflictingBlockIds: string[];
    actionLabel: string;
  } | null>(null);

  // LLM config local draft
  const [llmDraft, setLlmDraft] = useState<LlmConfig>({ ...llmConfig });
  const [showApiKey, setShowApiKey] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // LLM auto-fetch models state
  const modelInputId = useId();
  const [availableModels, setAvailableModels] = useState<string[]>([]);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelSearchQuery, setModelSearchQuery] = useState('');
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const modelFetchReqIdRef = useRef(0);
  const modelFetchAbortRef = useRef<AbortController | null>(null);
  const lastFetchedComboRef = useRef<string | null>(null);
  const lastModelsEndpointRef = useRef<string>('');

  // Confirmation dialogs
  const [demoConfirmOpen, setDemoConfirmOpen] = useState(false);
  const [clearAllOpen, setClearAllOpen] = useState(false);
  const [clearAllChecked, setClearAllChecked] = useState(false);
  const [restoreInitOpen, setRestoreInitOpen] = useState(false);
  const [pendingImportJson, setPendingImportJson] = useState<string | null>(
    null,
  );
  const importFileRef = useRef<HTMLInputElement>(null);

  // Desktop / Tauri native runtime state
  const isDesktopApp = isTauriRuntime();
  const [desktopInfo, setDesktopInfo] = useState<DesktopRuntimeInfo | null>(
    null,
  );
  const [openingDataDir, setOpeningDataDir] = useState(false);
  const [savingSnapshot, setSavingSnapshot] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateStatusMessage, setUpdateStatusMessage] = useState<string | null>(
    null,
  );

  useEffect(() => {
    if (!isDesktopApp) {
      return;
    }
    let cancelled = false;
    void getDesktopInfo().then((info) => {
      if (!cancelled && info) {
        setDesktopInfo(info);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isDesktopApp]);

  useEffect(() => {
    setTermStartDate(settings.termStartDate);
    setCurrentWeekOverride(
      settings.currentWeekOverride != null
        ? String(settings.currentWeekOverride)
        : '',
    );
    setStudyTargetCoeff(String(settings.studyTargetCoeff));
    setPeriodsDraft(settings.periods.map((p) => ({ ...p })));
  }, [settings]);

  useEffect(() => {
    setConstraintsDraft({
      ...constraints,
      unavailableSlots: constraints.unavailableSlots.map((u) => ({ ...u })),
    });
  }, [constraints]);

  useEffect(() => {
    setLlmDraft({ ...llmConfig });
  }, [llmConfig]);

  const autoDerivedWeek = useMemo(() => {
    try {
      return getWeekNumberForDate(new Date(), termStartDate);
    } catch {
      return settings.currentWeek;
    }
  }, [termStartDate, settings.currentWeek]);

  const outboundPreview = useMemo(
    () => getOutboundFieldsPreview(llmDraft),
    [llmDraft],
  );

  const filteredAvailableModels = useMemo(() => {
    const query = modelSearchQuery.trim().toLowerCase();
    if (!query) return availableModels;
    return availableModels.filter((id) => id.toLowerCase().includes(query));
  }, [availableModels, modelSearchQuery]);

  const runFetchModels = useCallback(
    async (
      target: Pick<LlmConfig, 'baseUrl' | 'apiKey' | 'timeoutMs'>,
      options: { manual: boolean },
    ) => {
      const trimmedBaseUrl = target.baseUrl.trim();
      const trimmedApiKey = target.apiKey.trim();
      const normalizedUrl = normalizeModelsUrl(trimmedBaseUrl);
      const comboKey = `${normalizedUrl}\n${trimmedApiKey}`;

      if (!options.manual && lastFetchedComboRef.current === comboKey) {
        return;
      }

      modelFetchAbortRef.current?.abort();
      const controller = new AbortController();
      modelFetchAbortRef.current = controller;
      const reqId = ++modelFetchReqIdRef.current;

      if (normalizedUrl !== lastModelsEndpointRef.current) {
        lastModelsEndpointRef.current = normalizedUrl;
        setAvailableModels([]);
        setModelSearchQuery('');
      }

      setFetchingModels(true);
      setModelsError(null);

      try {
        const res = await fetchLlmModels(
          {
            baseUrl: trimmedBaseUrl,
            apiKey: trimmedApiKey,
            timeoutMs: target.timeoutMs,
          },
          controller.signal,
        );

        if (reqId !== modelFetchReqIdRef.current) {
          return;
        }

        lastFetchedComboRef.current = comboKey;

        if (res.ok) {
          setAvailableModels(res.models);
          setModelsError(null);
          setModelPickerOpen(true);
          setLlmDraft((prev) => {
            if (prev.model.trim() !== '') {
              return prev;
            }
            const preferred = pickPreferredChatModel(res.models);
            return preferred ? { ...prev, model: preferred } : prev;
          });
          if (options.manual) {
            toast.success(`已获取 ${res.models.length} 个可用模型`);
          }
        } else if (res.reason !== 'aborted') {
          setAvailableModels([]);
          setModelsError(res.message);
        }
      } finally {
        if (reqId === modelFetchReqIdRef.current) {
          setFetchingModels(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    if (activeSection !== 'ai' || llmDraft.replayMode) {
      return;
    }

    const trimmedUrl = llmDraft.baseUrl.trim();
    const trimmedKey = llmDraft.apiKey.trim();
    const isValidHttpUrl = /^https?:\/\/[^/\s]+/i.test(trimmedUrl);
    const canAutoFetch =
      isValidHttpUrl &&
      (trimmedKey.length >= 8 || isLocalhostUrl(trimmedUrl));

    const normalizedUrl = normalizeModelsUrl(trimmedUrl);
    if (!canAutoFetch) {
      if (normalizedUrl !== lastModelsEndpointRef.current) {
        lastModelsEndpointRef.current = normalizedUrl;
        lastFetchedComboRef.current = null;
        setAvailableModels([]);
        setModelsError(null);
        setModelSearchQuery('');
        setModelPickerOpen(false);
      }
      return;
    }

    const comboKey = `${normalizedUrl}\n${trimmedKey}`;
    if (lastFetchedComboRef.current === comboKey) {
      return;
    }

    const timer = window.setTimeout(() => {
      void runFetchModels(
        {
          baseUrl: trimmedUrl,
          apiKey: trimmedKey,
          timeoutMs: llmDraft.timeoutMs,
        },
        { manual: false },
      );
    }, 600);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    activeSection,
    llmDraft.baseUrl,
    llmDraft.apiKey,
    llmDraft.timeoutMs,
    llmDraft.replayMode,
    runFetchModels,
  ]);

  useEffect(() => {
    return () => {
      modelFetchReqIdRef.current += 1;
      modelFetchAbortRef.current?.abort();
    };
  }, []);

  const effectiveDailyMinutes = Math.floor(
    constraintsDraft.maxDailyMinutes * (1 - constraintsDraft.bufferRatio),
  );

  // Semester handlers
  const handleSaveSemester = () => {
    const coeff = Math.max(0.1, Math.min(3, Number(studyTargetCoeff) || 0.5));
    const overrideNum =
      currentWeekOverride.trim() === ''
        ? null
        : Math.max(1, Math.min(30, Math.round(Number(currentWeekOverride) || 1)));
    const nextCurrentWeek =
      overrideNum ?? Math.max(1, autoDerivedWeek > 0 ? autoDerivedWeek : 1);

    updateSettings({
      termStartDate,
      currentWeek: nextCurrentWeek,
      currentWeekOverride: overrideNum,
      studyTargetCoeff: coeff,
      periods: periodsDraft.map((p) => ({ ...p })),
    });
    toast.success('学期与节次时间表已保存');
  };

  const handleRestoreDefaultPeriods = () => {
    setPeriodsDraft(DEFAULT_PERIODS.map((p) => ({ ...p })));
    toast.info('已重置为默认 1–12 节作息表，点击「保存设置」生效');
  };

  // Constraints handlers
  const validateConstraintsDraft = (c: Constraints): string | null => {
    try {
      if (
        timeStrToMinutes(c.dailyEndTime) <= timeStrToMinutes(c.dailyStartTime)
      ) {
        return '每日可用结束时间必须晚于开始时间';
      }
    } catch {
      return '每日可用时间格式无效';
    }
    if (c.minBlockMinutes < 15) return '单块最短时长不能小于 15 分钟';
    if (c.maxBlockMinutes < c.minBlockMinutes)
      return '单块最长时长不能小于单块最短时长';
    if (c.maxDailyMinutes < c.minBlockMinutes)
      return '每日最长可用时长不能小于单块最短时长';
    return null;
  };

  const commitOrPromptConflicts = (
    nextConstraints: Constraints,
    actionLabel: string,
    isReset = false,
  ) => {
    const err = validateConstraintsDraft(nextConstraints);
    if (err) {
      toast.error(err);
      return;
    }

    const conflicts = findConflictsForState({ constraints: nextConstraints });
    const totalConflicts =
      conflicts.conflictingBlockIds.length +
      conflicts.lockedConflictingBlockIds.length;

    if (totalConflicts > 0) {
      setConflictPrompt({
        nextConstraints,
        conflictingBlockIds: conflicts.conflictingBlockIds,
        lockedConflictingBlockIds: conflicts.lockedConflictingBlockIds,
        actionLabel,
      });
      return;
    }

    if (isReset) {
      resetConstraintsToDefault();
    } else {
      updateConstraints(nextConstraints);
    }
    toast.success(`${actionLabel}已生效`);
  };

  const handleAddUnavailable = () => {
    const label = slotLabel.trim() || '不可用时段';
    try {
      if (timeStrToMinutes(slotEnd) <= timeStrToMinutes(slotStart)) {
        toast.warning('不可用时段结束时间必须晚于开始时间');
        return;
      }
    } catch {
      toast.warning('时间格式无效');
      return;
    }
    if (slotKind === 'date' && !slotDate) {
      toast.warning('请选择具体日期');
      return;
    }
    const newSlot: UnavailableSlot = {
      id: `unavail-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      label,
      dayOfWeek: slotKind === 'weekly' ? slotDayOfWeek : null,
      date: slotKind === 'date' ? slotDate : null,
      startTime: slotStart,
      endTime: slotEnd,
    };
    setConstraintsDraft((prev) => ({
      ...prev,
      unavailableSlots: [...prev.unavailableSlots, newSlot],
    }));
    setSlotLabel('');
  };

  // LLM handlers
  const handleSaveLlmConfig = async () => {
    await updateLlmConfig(llmDraft);
    toast.success('大模型配置已保存到本地');
  };

  const handleToggleReplayMode = async (checked: boolean) => {
    setLlmDraft((prev) => ({ ...prev, replayMode: checked }));
    await updateLlmConfig({ replayMode: checked });
    toast.info(
      checked
        ? '已开启演示回放模式（离线零网络请求）'
        : '已关闭演示回放模式，恢复真实 API 调用',
    );
  };

  const handleClearApiKey = async () => {
    await clearApiKey();
    setLlmDraft((prev) => ({ ...prev, apiKey: '' }));
    setConnResult(null);
    lastFetchedComboRef.current = null;
    if (!isLocalhostUrl(llmDraft.baseUrl)) {
      setAvailableModels([]);
      setModelsError(null);
      setModelSearchQuery('');
      setModelPickerOpen(false);
    }
    toast.success('API Key 已从本地存储彻底清除');
  };

  const handleManualFetchModels = async () => {
    if (llmDraft.replayMode) {
      setModelsError(
        '当前处于演示回放模式（离线零网络请求），请先关闭演示回放模式后再在线获取模型列表，或直接手动输入模型名。',
      );
      return;
    }
    lastFetchedComboRef.current = null;
    await runFetchModels(
      {
        baseUrl: llmDraft.baseUrl,
        apiKey: llmDraft.apiKey,
        timeoutMs: llmDraft.timeoutMs,
      },
      { manual: true },
    );
  };

  const handleTestConnection = async () => {
    setTestingConn(true);
    setConnResult(null);
    try {
      await updateLlmConfig(llmDraft);
      const res = await testLlmConnection(llmDraft);
      setConnResult({ ok: res.ok, message: res.message });
      if (res.ok) toast.success(res.message);
      else toast.error(res.message);
    } finally {
      setTestingConn(false);
    }
  };

  // Backup handlers
  const handleExportBackup = () => {
    const json = exportBackupJson();
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `smart-schedule-backup-${formatLocalDate(new Date())}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast.success('已导出 JSON 备份文件');
  };

  const handleOpenDataDir = async () => {
    setOpeningDataDir(true);
    try {
      const res = await openDesktopDataDir();
      if (res.ok) {
        const isMobile =
          desktopInfo?.platform === 'android' ||
          desktopInfo?.platform === 'ios';
        toast.success(
          isMobile
            ? `本地数据目录：${res.path}`
            : `已打开本地数据目录：${res.path}`,
        );
      } else {
        toast.error(res.error);
      }
    } finally {
      setOpeningDataDir(false);
    }
  };

  const handleSaveDesktopSnapshot = async () => {
    setSavingSnapshot(true);
    try {
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${formatLocalDate(now)}_${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
      const filename = `smart-schedule-snapshot-${stamp}.json`;
      const content = exportBackupJson();
      const res = await saveDesktopBackupSnapshot(filename, content);
      if (res.ok) {
        toast.success(`本地备份快照已保存：${res.path}`);
      } else {
        toast.error(res.error);
      }
    } finally {
      setSavingSnapshot(false);
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    setUpdateStatusMessage(null);
    try {
      const res = await checkForAppUpdate();
      if (!res.ok) {
        setUpdateStatusMessage(res.error);
        toast.warning(res.error);
        return;
      }
      if (res.info.hasUpdate) {
        setUpdateStatusMessage(`发现新版本 v${res.info.latestVersion}`);
        window.dispatchEvent(
          new CustomEvent('smart-schedule:open-update-modal', {
            detail: res.info,
          }),
        );
      } else {
        const msg = `当前已是最新版本 v${res.info.currentVersion}`;
        setUpdateStatusMessage(msg);
        toast.success(msg);
      }
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handlePickBackupFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      if (!content.trim()) {
        toast.error('所选备份文件为空');
        return;
      }
      setPendingImportJson(content);
    };
    reader.readAsText(file, 'utf-8');
    e.target.value = '';
  };

  // Wallpaper handlers
  const wallpaperMode: WallpaperMode = uiPreferences.wallpaperMode ?? 'clean';
  const wallpaperBlur = Math.max(
    0,
    Math.min(20, Math.round(uiPreferences.wallpaperBlur ?? 0)),
  );
  const wallpaperDim = Math.max(
    0,
    Math.min(60, Math.round(uiPreferences.wallpaperDim ?? 10)),
  );
  const activeCustomWallpaper =
    uiPreferences.customWallpaperDataUrl ||
    uiPreferences.customWallpaperUrl ||
    null;
  const customWallpaperSizeKb = uiPreferences.customWallpaperDataUrl
    ? estimateDataUrlKb(uiPreferences.customWallpaperDataUrl)
    : null;

  const handlePickWallpaperFile = async (
    e: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast.warning('请选择图片格式文件（JPG / PNG / WebP 等）');
      return;
    }

    setUploadingWallpaper(true);
    try {
      const compressed = await compressWallpaperFile(file);
      setUploadedDimensions({
        width: compressed.width,
        height: compressed.height,
      });
      setWallpaperUrlInput('');
      setUiPreferences({
        wallpaperMode: 'custom',
        customWallpaperDataUrl: compressed.dataUrl,
        customWallpaperUrl: null,
      });
      toast.success(
        `自定义壁纸已应用（已压缩至 ${compressed.width}×${compressed.height} · 约 ${compressed.sizeKb} KB）`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : '壁纸处理失败，请更换图片重试',
      );
    } finally {
      setUploadingWallpaper(false);
    }
  };

  const handleApplyWallpaperUrl = () => {
    const cleaned = wallpaperUrlInput.replace(/[\r\n]/g, '').trim();
    if (!cleaned) {
      toast.warning('请先输入图片链接 (https://...)');
      return;
    }
    if (!/^(https?:\/\/|data:image\/)/i.test(cleaned)) {
      toast.warning('图片链接需以 http:// 或 https:// 开头');
      return;
    }
    setUploadedDimensions(null);
    setUiPreferences({
      wallpaperMode: 'custom',
      customWallpaperUrl: cleaned,
      customWallpaperDataUrl: null,
    });
    toast.success('已应用自定义网络壁纸');
  };

  const handleClearCustomWallpaper = () => {
    setUploadedDimensions(null);
    setWallpaperUrlInput('');
    setUiPreferences({
      customWallpaperDataUrl: null,
      customWallpaperUrl: null,
    });
    toast.info('已清除自定义壁纸，当前恢复纯净底色');
  };

  const sidebarItems: Array<{
    id: SettingsSection;
    label: string;
    icon: React.ReactNode;
    accentBg: string;
  }> = [
    {
      id: 'semester',
      label: '学期与节次',
      icon: <CalendarCog className="h-4 w-4 text-white" />,
      accentBg: 'bg-[#007AFF]',
    },
    {
      id: 'constraints',
      label: '排程约束',
      icon: <SlidersHorizontal className="h-4 w-4 text-white" />,
      accentBg: 'bg-[#5856D6]',
    },
    {
      id: 'ai',
      label: 'AI 与隐私',
      icon: <Bot className="h-4 w-4 text-white" />,
      accentBg: 'bg-[#AF52DE]',
    },
    {
      id: 'backup',
      label: '备份与演示',
      icon: <Database className="h-4 w-4 text-white" />,
      accentBg: 'bg-[#34C759]',
    },
    {
      id: 'appearance',
      label: '外观',
      icon: <Palette className="h-4 w-4 text-white" />,
      accentBg: 'bg-[#FF9500]',
    },
  ];

  return (
    <div className="mx-auto flex w-full max-w-[1160px] flex-col gap-4 pb-24 md:flex-row md:items-start md:pb-8">
      {/* Left Frosted Sidebar on Desktop / Horizontal Pill Tab Strip on Mobile (<768px) */}
      <aside className="w-full shrink-0 md:sticky md:top-[72px] md:w-[232px]">
        <GlassCard padding="sm" elevated>
          <div className="mb-2 hidden px-2.5 pt-1 text-[11px] font-semibold tracking-wide lg-text-muted md:block">
            系统设置
          </div>
          <nav
            aria-label="设置分类"
            className="lg-no-scrollbar flex flex-row gap-1.5 overflow-x-auto py-0.5 md:flex-col md:gap-1 md:py-0"
          >
            {sidebarItems.map((item) => {
              const active = activeSection === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveSection(item.id)}
                  className={`lg-settings-nav-item !w-auto shrink-0 whitespace-nowrap rounded-full px-3 py-1.5 md:!w-full md:rounded-[11px] md:px-3 md:py-[0.55rem] ${
                    active ? 'lg-settings-nav-item-active' : ''
                  }`}
                >
                  <span
                    className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full shadow-xs md:h-7 md:w-7 md:rounded-lg ${item.accentBg}`}
                  >
                    {item.icon}
                  </span>
                  <span className="truncate">{item.label}</span>
                  {item.id === 'ai' && llmConfig.replayMode && (
                    <span className="ml-1 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500 md:ml-auto" />
                  )}
                </button>
              );
            })}
          </nav>
        </GlassCard>
      </aside>

      {/* Right Spacious Detail Pane */}
      <div className="min-w-0 flex-1">
        {/* Section 1: 学期与节次 (FR-107) */}
        {activeSection === 'semester' && (
          <GlassCard
            padding="lg"
            title="学期与节次"
            subtitle="配置开学日期、当前周次与 1–12 节作息表，用于课表导入反推与周视图时间轴对齐"
            headerAction={
              <GlassButton
                size="xs"
                variant="secondary"
                icon={<RotateCcw className="h-3.5 w-3.5" />}
                onClick={handleRestoreDefaultPeriods}
              >
                恢复默认 12 节
              </GlassButton>
            }
          >
            <div className="space-y-5">
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
                <GlassInput
                  label="开学日期（第一周周一）"
                  type="date"
                  value={termStartDate}
                  onChange={(e) => setTermStartDate(e.target.value)}
                  hint={`自动推算：第 ${Math.max(1, autoDerivedWeek)} 周`}
                />
                <GlassInput
                  label="手动指定当前周（可选）"
                  type="number"
                  min={1}
                  max={30}
                  placeholder={`自动 (${Math.max(1, autoDerivedWeek)})`}
                  value={currentWeekOverride}
                  onChange={(e) => setCurrentWeekOverride(e.target.value)}
                  hint="留空则按开学日期自动计算"
                />
                <GlassInput
                  label="学习目标建议系数"
                  type="number"
                  min={0.1}
                  max={2}
                  step={0.1}
                  value={studyTargetCoeff}
                  onChange={(e) => setStudyTargetCoeff(e.target.value)}
                  hint="建议投入 = 周学时 × 16 × 系数"
                />
              </div>

              <div className="lg-tile lg-scroll max-h-[340px] overflow-x-auto overflow-y-auto rounded-2xl">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 z-10 border-b border-black/[0.06] bg-[#f5f5f7] font-semibold lg-text-secondary dark:border-white/[0.08] dark:bg-[#262629]">
                    <tr>
                      <th className="w-20 px-2.5 py-2.5 whitespace-nowrap sm:w-24 sm:px-4">节次</th>
                      <th className="px-2.5 py-2.5 sm:px-4">开始时间</th>
                      <th className="px-2.5 py-2.5 sm:px-4">结束时间</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-black/[0.06] dark:divide-white/[0.08]">
                    {periodsDraft.map((p, idx) => (
                      <tr key={p.period}>
                        <td className="px-2.5 py-2 font-medium whitespace-nowrap lg-text-primary sm:px-4">
                          第 {p.period} 节
                        </td>
                        <td className="px-2 py-1.5 sm:px-4">
                          <input
                            type="time"
                            value={p.startTime}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPeriodsDraft((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, startTime: val } : item,
                                ),
                              );
                            }}
                            className="lg-input h-8 max-w-[140px] px-2 text-xs sm:px-2.5"
                          />
                        </td>
                        <td className="px-2 py-1.5 sm:px-4">
                          <input
                            type="time"
                            value={p.endTime}
                            onChange={(e) => {
                              const val = e.target.value;
                              setPeriodsDraft((prev) =>
                                prev.map((item, i) =>
                                  i === idx ? { ...item, endTime: val } : item,
                                ),
                              );
                            }}
                            className="lg-input h-8 max-w-[140px] px-2 text-xs sm:px-2.5"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="flex justify-end">
                <GlassButton
                  variant="primary"
                  size="sm"
                  onClick={handleSaveSemester}
                >
                  保存学期与节次设置
                </GlassButton>
              </div>
            </div>
          </GlassCard>
        )}

        {/* Section 2: 排程约束 (FR-302, AC-08) */}
        {activeSection === 'constraints' && (
          <GlassCard
            padding="lg"
            title="排程约束"
            subtitle="所有方案落位前均经独立硬约束校验器全量复检，确保零冲突、零超时"
            headerAction={
              <GlassButton
                size="xs"
                variant="secondary"
                icon={<RotateCcw className="h-3.5 w-3.5" />}
                onClick={() => {
                  const defaults: Constraints = {
                    ...DEFAULT_CONSTRAINTS,
                    unavailableSlots: DEFAULT_CONSTRAINTS.unavailableSlots.map(
                      (u) => ({ ...u }),
                    ),
                  };
                  setConstraintsDraft(defaults);
                  commitOrPromptConflicts(defaults, '恢复默认约束', true);
                }}
              >
                恢复默认约束
              </GlassButton>
            }
          >
            <div className="space-y-5">
              {/* Daily Window */}
              <div className="space-y-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold lg-text-primary">
                  <Clock className="h-3.5 w-3.5 text-blue-500" />
                  每日可用时间窗与时段分界
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <GlassInput
                    label="最早开始"
                    type="time"
                    value={constraintsDraft.dailyStartTime}
                    onChange={(e) =>
                      setConstraintsDraft((prev) => ({
                        ...prev,
                        dailyStartTime: e.target.value,
                      }))
                    }
                  />
                  <GlassInput
                    label="最晚结束"
                    type="time"
                    value={constraintsDraft.dailyEndTime}
                    onChange={(e) =>
                      setConstraintsDraft((prev) => ({
                        ...prev,
                        dailyEndTime: e.target.value,
                      }))
                    }
                  />
                  <GlassInput
                    label="白天/晚上分界"
                    type="time"
                    value={constraintsDraft.dayNightBoundary}
                    onChange={(e) =>
                      setConstraintsDraft((prev) => ({
                        ...prev,
                        dayNightBoundary: e.target.value,
                      }))
                    }
                  />
                </div>
              </div>

              {/* Daily Max Cap & Ratios */}
              <div className="lg-tile space-y-3 rounded-2xl p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold lg-text-primary">
                    每日最长可用时长
                  </span>
                  <GlassBadge variant="info">
                    {(constraintsDraft.maxDailyMinutes / 60).toFixed(1)} 小时 (
                    {constraintsDraft.maxDailyMinutes} 分钟)
                  </GlassBadge>
                </div>
                <input
                  type="range"
                  min={60}
                  max={720}
                  step={30}
                  value={constraintsDraft.maxDailyMinutes}
                  onChange={(e) =>
                    setConstraintsDraft((prev) => ({
                      ...prev,
                      maxDailyMinutes: Number(e.target.value),
                    }))
                  }
                  className="w-full accent-blue-600"
                />
                <div className="flex flex-wrap items-center gap-1.5">
                  {[180, 240, 360, 480].map((mins) => (
                    <GlassButton
                      key={mins}
                      size="xs"
                      variant={
                        constraintsDraft.maxDailyMinutes === mins
                          ? 'primary'
                          : 'secondary'
                      }
                      onClick={() =>
                        setConstraintsDraft((prev) => ({
                          ...prev,
                          maxDailyMinutes: mins,
                        }))
                      }
                    >
                      {mins / 60} 小时
                    </GlassButton>
                  ))}
                </div>
                <div className="grid grid-cols-1 gap-3 pt-1 sm:grid-cols-2">
                  <GlassInput
                    label={`缓冲比例 (${Math.round(constraintsDraft.bufferRatio * 100)}%)`}
                    hint={`每日有效上限：${(effectiveDailyMinutes / 60).toFixed(1)}h`}
                    type="number"
                    min={0}
                    max={60}
                    step={5}
                    value={Math.round(constraintsDraft.bufferRatio * 100)}
                    onChange={(e) => {
                      const pct = Math.max(
                        0,
                        Math.min(60, Number(e.target.value) || 0),
                      );
                      setConstraintsDraft((prev) => ({
                        ...prev,
                        bufferRatio: pct / 100,
                      }));
                    }}
                  />
                  <GlassInput
                    label={`估算可用比例 (${Math.round(constraintsDraft.availabilityRatio * 100)}%)`}
                    hint="用于宏观学习缺口估算"
                    type="number"
                    min={30}
                    max={100}
                    step={5}
                    value={Math.round(constraintsDraft.availabilityRatio * 100)}
                    onChange={(e) => {
                      const pct = Math.max(
                        30,
                        Math.min(100, Number(e.target.value) || 80),
                      );
                      setConstraintsDraft((prev) => ({
                        ...prev,
                        availabilityRatio: pct / 100,
                      }));
                    }}
                  />
                </div>
              </div>

              {/* Block Durations & Break */}
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <GlassInput
                  label="单块最短（分钟）"
                  type="number"
                  min={15}
                  max={240}
                  step={15}
                  value={constraintsDraft.minBlockMinutes}
                  onChange={(e) =>
                    setConstraintsDraft((prev) => ({
                      ...prev,
                      minBlockMinutes: Math.max(15, Number(e.target.value) || 30),
                    }))
                  }
                />
                <GlassInput
                  label="单块最长（分钟）"
                  type="number"
                  min={30}
                  max={360}
                  step={15}
                  value={constraintsDraft.maxBlockMinutes}
                  onChange={(e) =>
                    setConstraintsDraft((prev) => ({
                      ...prev,
                      maxBlockMinutes: Math.max(30, Number(e.target.value) || 120),
                    }))
                  }
                />
                <GlassInput
                  label="块间休息（分钟）"
                  type="number"
                  min={0}
                  max={60}
                  step={5}
                  value={constraintsDraft.breakMinutes}
                  onChange={(e) =>
                    setConstraintsDraft((prev) => ({
                      ...prev,
                      breakMinutes: Math.max(0, Number(e.target.value) || 0),
                    }))
                  }
                />
                <GlassSelect
                  label="时间片粒度"
                  value={String(constraintsDraft.slotGranularityMinutes)}
                  onChange={(e) =>
                    setConstraintsDraft((prev) => ({
                      ...prev,
                      slotGranularityMinutes: Number(e.target.value) || 15,
                    }))
                  }
                  options={[
                    { value: '15', label: '15 分钟' },
                    { value: '30', label: '30 分钟' },
                  ]}
                />
              </div>

              {/* Exam Boost */}
              <div className="lg-tile rounded-2xl px-4 py-3">
                <GlassSwitch
                  checked={constraintsDraft.enableExamBoost}
                  onChange={(checked) =>
                    setConstraintsDraft((prev) => ({
                      ...prev,
                      enableExamBoost: checked,
                    }))
                  }
                  label="考前 7 天学习块自动加权"
                  description="距考试 7 天内，该课程复习块在排程时自动按高优先级处理"
                />
              </div>

              {/* Unavailable Slots */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold lg-text-primary">
                    不可用时段 ({constraintsDraft.unavailableSlots.length})
                  </span>
                  <span className="text-[11px] lg-text-muted">
                    午休、社团例会、固定外出等
                  </span>
                </div>

                {constraintsDraft.unavailableSlots.length === 0 ? (
                  <div className="lg-tile rounded-2xl p-3 text-center text-xs lg-text-muted">
                    暂无不可用时段
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {constraintsDraft.unavailableSlots.map((slot) => (
                      <div
                        key={slot.id}
                        className="lg-tile flex items-center justify-between gap-2 rounded-2xl px-3.5 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium lg-text-primary">
                            {slot.label}
                          </span>
                          <GlassBadge variant="default">
                            {describeSlotScope(slot)}
                          </GlassBadge>
                          <span className="tabular-nums lg-text-muted">
                            {slot.startTime}–{slot.endTime}
                          </span>
                        </div>
                        <button
                          type="button"
                          aria-label={`删除 ${slot.label}`}
                          onClick={() =>
                            setConstraintsDraft((prev) => ({
                              ...prev,
                              unavailableSlots: prev.unavailableSlots.filter(
                                (u) => u.id !== slot.id,
                              ),
                            }))
                          }
                          className="lg-btn lg-btn-ghost h-7 w-7 p-0 text-rose-500"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="lg-tile space-y-2.5 rounded-2xl p-3.5">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <GlassInput
                      placeholder="名称，如：周三晚社团"
                      value={slotLabel}
                      onChange={(e) => setSlotLabel(e.target.value)}
                    />
                    <GlassSelect
                      value={slotKind}
                      onChange={(e) => setSlotKind(e.target.value as SlotKind)}
                      options={[
                        { value: 'weekly', label: '每周固定星期' },
                        { value: 'daily', label: '每天重复' },
                        { value: 'date', label: '仅指定日期' },
                      ]}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    {slotKind === 'weekly' && (
                      <GlassSelect
                        containerClassName="col-span-2 sm:col-span-1"
                        value={String(slotDayOfWeek)}
                        onChange={(e) =>
                          setSlotDayOfWeek(Number(e.target.value) as DayOfWeek)
                        }
                        options={([1, 2, 3, 4, 5, 6, 7] as DayOfWeek[]).map(
                          (d) => ({
                            value: String(d),
                            label: DAY_LABELS[d],
                          }),
                        )}
                      />
                    )}
                    {slotKind === 'date' && (
                      <GlassInput
                        containerClassName="col-span-2 sm:col-span-1"
                        type="date"
                        value={slotDate}
                        onChange={(e) => setSlotDate(e.target.value)}
                      />
                    )}
                    {slotKind === 'daily' && (
                      <div className="col-span-2 flex items-center px-2 text-xs lg-text-muted sm:col-span-1">
                        每天生效
                      </div>
                    )}
                    <GlassInput
                      type="time"
                      value={slotStart}
                      onChange={(e) => setSlotStart(e.target.value)}
                    />
                    <GlassInput
                      type="time"
                      value={slotEnd}
                      onChange={(e) => setSlotEnd(e.target.value)}
                    />
                  </div>
                  <GlassButton
                    size="xs"
                    variant="secondary"
                    icon={<Plus className="h-3.5 w-3.5" />}
                    onClick={handleAddUnavailable}
                  >
                    添加不可用时段
                  </GlassButton>
                </div>
              </div>

              <div className="flex justify-end">
                <GlassButton
                  variant="primary"
                  size="sm"
                  icon={<ShieldCheck className="h-4 w-4" />}
                  onClick={() =>
                    commitOrPromptConflicts(constraintsDraft, '排程约束设置')
                  }
                >
                  保存排程约束
                </GlassButton>
              </div>
            </div>
          </GlassCard>
        )}

        {/* Section 3: AI 与隐私 (FR-313, FR-605, FR-606, AC-10, AC-11) */}
        {activeSection === 'ai' && (
          <GlassCard
            padding="lg"
            title="AI 与隐私"
            subtitle="OpenAI 兼容接口；API Key 仅保存在本机，大模型仅做自然语言解析，绝不越权改写排程时间"
            headerAction={
              isDesktopApp ? (
                <GlassBadge variant="success" dot>
                  Rust 原生代理 · 免 CORS
                </GlassBadge>
              ) : (
                <GlassBadge variant="info" dot>
                  浏览器直连模式
                </GlassBadge>
              )
            }
          >
            <div className="space-y-5">
              {/* Replay Mode Control */}
              <div
                className={`flex flex-wrap items-center justify-between gap-3 rounded-2xl border px-4 py-3.5 ${
                  llmDraft.replayMode
                    ? 'border-amber-500/45 bg-amber-500/12'
                    : 'lg-tile'
                }`}
              >
                <div className="flex items-start gap-2.5">
                  <Radio
                    className={`mt-0.5 h-4 w-4 shrink-0 ${
                      llmDraft.replayMode
                        ? 'text-amber-600 dark:text-amber-400'
                        : 'lg-text-muted'
                    }`}
                  />
                  <div>
                    <div className="flex items-center gap-2 text-sm font-semibold lg-text-primary">
                      <span>演示回放模式</span>
                      {llmDraft.replayMode && (
                        <GlassBadge variant="warning" dot>
                          已开启 · 零网络请求
                        </GlassBadge>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs lg-text-muted">
                      开启后所有 AI 解析、拆解与日程调整均读取内置预录响应，离线也可流畅使用。
                    </p>
                  </div>
                </div>
                <GlassSwitch
                  checked={llmDraft.replayMode}
                  onChange={(checked) => void handleToggleReplayMode(checked)}
                />
              </div>

              {/* Provider Presets */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium lg-text-muted">
                  快速填充：
                </span>
                {PROVIDER_PRESETS.map((preset) => (
                  <GlassButton
                    key={preset.providerName}
                    size="xs"
                    variant="secondary"
                    onClick={() => {
                      setConnResult(null);
                      setLlmDraft((prev) => ({
                        ...prev,
                        providerName: preset.providerName,
                        baseUrl: preset.baseUrl,
                        model: preset.model,
                      }));
                    }}
                  >
                    {preset.providerName.split(' ')[0]}
                  </GlassButton>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <GlassInput
                  label="服务商名称"
                  value={llmDraft.providerName}
                  onChange={(e) =>
                    setLlmDraft((prev) => ({
                      ...prev,
                      providerName: e.target.value,
                    }))
                  }
                  containerClassName="sm:col-span-1"
                />
                <GlassInput
                  label="接口地址 (Base URL)"
                  placeholder="https://api.deepseek.com/v1"
                  value={llmDraft.baseUrl}
                  onChange={(e) =>
                    setLlmDraft((prev) => ({
                      ...prev,
                      baseUrl: e.target.value,
                    }))
                  }
                  containerClassName="sm:col-span-2"
                />
                <GlassInput
                  label="API Key（仅存本机，默认脱敏隐藏）"
                  type={showApiKey ? 'text' : 'password'}
                  placeholder="sk-..."
                  value={llmDraft.apiKey}
                  onChange={(e) =>
                    setLlmDraft((prev) => ({ ...prev, apiKey: e.target.value }))
                  }
                  leftIcon={<KeyRound className="h-3.5 w-3.5" />}
                  rightElement={
                    <button
                      type="button"
                      onClick={() => setShowApiKey((v) => !v)}
                      className="cursor-pointer p-1 lg-text-muted hover:lg-text-primary"
                      aria-label={showApiKey ? '隐藏 API Key' : '显示 API Key'}
                    >
                      {showApiKey ? (
                        <EyeOff className="h-3.5 w-3.5" />
                      ) : (
                        <Eye className="h-3.5 w-3.5" />
                      )}
                    </button>
                  }
                  containerClassName="sm:col-span-3"
                />

                {/* Model Name + Auto-Fetch / Searchable Picker */}
                <div className="flex flex-col gap-1.5 sm:col-span-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <label
                        htmlFor={modelInputId}
                        className="text-xs font-medium lg-text-secondary"
                      >
                        模型名称
                      </label>
                      {fetchingModels && (
                        <GlassBadge variant="info">
                          正在获取模型...
                        </GlassBadge>
                      )}
                      {!fetchingModels && availableModels.length > 0 && (
                        <GlassBadge variant="success" dot>
                          已获取 {availableModels.length} 个模型
                        </GlassBadge>
                      )}
                    </div>
                    {availableModels.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setModelPickerOpen((v) => !v)}
                        className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-blue-600 transition-colors hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                      >
                        <span>
                          {modelPickerOpen ? '收起模型列表' : '展开模型列表'}
                        </span>
                        {modelPickerOpen ? (
                          <ChevronUp className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronDown className="h-3.5 w-3.5" />
                        )}
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
                    <input
                      id={modelInputId}
                      type="text"
                      placeholder="例如：deepseek-chat / qwen-plus / gpt-4o-mini"
                      value={llmDraft.model}
                      onChange={(e) =>
                        setLlmDraft((prev) => ({
                          ...prev,
                          model: e.target.value,
                        }))
                      }
                      className="lg-input h-9 min-w-0 flex-1 px-3"
                    />
                    <GlassButton
                      size="sm"
                      variant="secondary"
                      loading={fetchingModels}
                      icon={<RefreshCw className="h-3.5 w-3.5" />}
                      onClick={() => void handleManualFetchModels()}
                      className="h-9 shrink-0 whitespace-nowrap"
                    >
                      {availableModels.length > 0 ? '刷新' : '获取模型'}
                    </GlassButton>
                  </div>

                  {availableModels.length > 0 && modelPickerOpen && (
                    <div className="lg-tile mt-0.5 space-y-2 rounded-2xl p-2.5 sm:p-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="relative min-w-0 flex-1">
                          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 lg-text-muted" />
                          <input
                            type="text"
                            value={modelSearchQuery}
                            onChange={(e) => setModelSearchQuery(e.target.value)}
                            placeholder="筛选模型 ID（如 deepseek / qwen / gpt-4o）..."
                            aria-label="搜索可用模型"
                            className="lg-input h-8 w-full pr-7 pl-8 text-xs"
                          />
                          {modelSearchQuery && (
                            <button
                              type="button"
                              onClick={() => setModelSearchQuery('')}
                              aria-label="清空搜索"
                              className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer p-0.5 lg-text-muted hover:lg-text-primary"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                        <span className="shrink-0 text-[11px] tabular-nums lg-text-muted">
                          {filteredAvailableModels.length} / {availableModels.length}
                        </span>
                      </div>

                      {filteredAvailableModels.length === 0 ? (
                        <div className="py-3 text-center text-xs lg-text-muted">
                          未找到匹配 “{modelSearchQuery}” 的模型，您仍可在上方直接手动输入
                        </div>
                      ) : (
                        <div className="lg-scroll max-h-48 space-y-1 overflow-y-auto pr-0.5">
                          {filteredAvailableModels.map((modelId) => {
                            const selected = llmDraft.model.trim() === modelId;
                            return (
                              <button
                                key={modelId}
                                type="button"
                                onClick={() =>
                                  setLlmDraft((prev) => ({
                                    ...prev,
                                    model: modelId,
                                  }))
                                }
                                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs transition-colors ${
                                  selected
                                    ? 'bg-[#007AFF]/14 font-semibold text-[#007AFF] dark:bg-[#0A84FF]/22 dark:text-[#64D2FF]'
                                    : 'lg-text-primary hover:bg-black/[0.045] dark:hover:bg-white/[0.06]'
                                }`}
                              >
                                <span className="min-w-0 truncate font-mono text-[11.5px]">
                                  {modelId}
                                </span>
                                {selected && (
                                  <Check className="h-3.5 w-3.5 shrink-0" />
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  )}

                  {modelsError && !fetchingModels && (
                    <div className="mt-0.5 flex items-start gap-2 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11.5px] leading-relaxed text-amber-800 dark:text-amber-200">
                      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span className="min-w-0 break-words">{modelsError}</span>
                    </div>
                  )}

                  {availableModels.length === 0 &&
                    !modelsError &&
                    !fetchingModels && (
                      <span className="text-[11px] lg-text-muted">
                        填写有效的 Base URL 与 API Key（或本地 localhost/127.0.0.1 地址）后将自动获取可用模型，也可直接手动输入任意模型 ID。
                      </span>
                    )}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <GlassSwitch
                  size="sm"
                  checked={llmDraft.sendTeacherName}
                  onChange={(checked) => {
                    setLlmDraft((prev) => ({
                      ...prev,
                      sendTeacherName: checked,
                    }));
                    void updateLlmConfig({ sendTeacherName: checked });
                  }}
                  label="允许外发教师姓名（默认关闭）"
                />

                <div className="flex flex-wrap items-center gap-2">
                  <GlassButton
                    size="sm"
                    variant="ghost"
                    icon={<Trash2 className="h-3.5 w-3.5 text-rose-500" />}
                    onClick={() => void handleClearApiKey()}
                    disabled={!llmDraft.apiKey && !llmConfig.apiKey}
                  >
                    立即清除 Key
                  </GlassButton>
                  <GlassButton
                    size="sm"
                    variant="secondary"
                    icon={<Wifi className="h-3.5 w-3.5" />}
                    loading={testingConn}
                    onClick={() => void handleTestConnection()}
                  >
                    测试连接
                  </GlassButton>
                  <GlassButton
                    size="sm"
                    variant="primary"
                    onClick={() => void handleSaveLlmConfig()}
                  >
                    保存配置
                  </GlassButton>
                </div>
              </div>

              {connResult && (
                <div
                  className={`flex items-center gap-2 rounded-2xl border px-3.5 py-2.5 text-xs ${
                    connResult.ok
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
                      : 'border-rose-500/40 bg-rose-500/10 text-rose-800 dark:text-rose-200'
                  }`}
                >
                  {connResult.ok ? (
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" />
                  ) : (
                    <XCircle className="h-4 w-4 shrink-0 text-rose-500" />
                  )}
                  <span>{connResult.message}</span>
                </div>
              )}

              <p className="text-[11px] leading-relaxed lg-text-muted">
                各模型名称与品牌图标版权归对应厂商所有，仅用于标识用户自行配置的兼容接口。
              </p>

              {/* Outbound Fields Preview Table (FR-606, AC-11) */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold lg-text-primary">
                  <Shield className="h-3.5 w-3.5 text-emerald-500" />
                  外发字段预览（与实际 LLM 请求体严格一致）
                </div>
                <div className="lg-tile lg-scroll max-h-56 overflow-x-auto overflow-y-auto rounded-2xl">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 z-10 border-b border-black/[0.06] bg-[#f5f5f7] text-[11px] font-semibold lg-text-secondary dark:border-white/[0.08] dark:bg-[#262629]">
                      <tr>
                        <th className="w-36 px-3.5 py-2">字段</th>
                        <th className="w-24 px-3 py-2">外发状态</th>
                        <th className="px-3.5 py-2">说明</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-black/[0.06] dark:divide-white/[0.08]">
                      {outboundPreview.map((item) => (
                        <tr key={item.field}>
                          <td className="px-3.5 py-2 font-mono text-[11px] lg-text-primary">
                            {item.field}
                          </td>
                          <td className="px-3 py-2">
                            <GlassBadge
                              variant={item.included ? 'info' : 'success'}
                            >
                              {item.included ? '会发送' : '不发送'}
                            </GlassBadge>
                          </td>
                          <td className="px-3.5 py-2 text-[11px] lg-text-muted">
                            {item.note}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </GlassCard>
        )}

        {/* Section 4: 备份与演示 (FR-601..604) */}
        {activeSection === 'backup' && (
          <div className="space-y-4">
            <GlassCard
              padding="lg"
              title="备份与演示"
              subtitle="纯本机持久化存储；支持完整 JSON 导入导出、快照恢复与示例课表一键体验"
            >
              <div className="space-y-5">
                {/* Storage Stats */}
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <div className="lg-tile rounded-2xl px-3.5 py-3">
                    <div className="text-[11px] lg-text-muted">课程</div>
                    <div className="mt-0.5 text-lg font-bold tabular-nums lg-text-primary">
                      {courses.length}
                    </div>
                  </div>
                  <div className="lg-tile rounded-2xl px-3.5 py-3">
                    <div className="text-[11px] lg-text-muted">任务</div>
                    <div className="mt-0.5 text-lg font-bold tabular-nums lg-text-primary">
                      {tasks.length}
                    </div>
                  </div>
                  <div className="lg-tile rounded-2xl px-3.5 py-3">
                    <div className="text-[11px] lg-text-muted">排程块</div>
                    <div className="mt-0.5 text-lg font-bold tabular-nums lg-text-primary">
                      {blocks.length}
                    </div>
                  </div>
                  <div className="lg-tile rounded-2xl px-3.5 py-3">
                    <div className="text-[11px] lg-text-muted">历史快照</div>
                    <div className="mt-0.5 text-lg font-bold tabular-nums text-indigo-600 dark:text-indigo-400">
                      {snapshots.length} / 10
                    </div>
                  </div>
                </div>

                {/* Backup & Restore Actions */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <GlassButton
                    variant="secondary"
                    icon={<Download className="h-4 w-4" />}
                    onClick={handleExportBackup}
                  >
                    导出 JSON 备份
                  </GlassButton>
                  <GlassButton
                    variant="secondary"
                    icon={<Upload className="h-4 w-4" />}
                    onClick={() => importFileRef.current?.click()}
                  >
                    导入 JSON 恢复
                  </GlassButton>
                  <GlassButton
                    variant="secondary"
                    icon={<History className="h-4 w-4" />}
                    disabled={snapshots.length === 0}
                    onClick={() => setRestoreInitOpen(true)}
                  >
                    恢复最早快照
                  </GlassButton>
                  <GlassButton
                    variant="primary"
                    icon={<Sparkles className="h-4 w-4" />}
                    onClick={() => setDemoConfirmOpen(true)}
                  >
                    一键加载演示数据
                  </GlassButton>
                </div>

                <input
                  ref={importFileRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={handlePickBackupFile}
                />

                {/* Quick Replay Toggle */}
                <div className="lg-tile flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3">
                  <GlassSwitch
                    checked={llmConfig.replayMode}
                    onChange={(checked) => void handleToggleReplayMode(checked)}
                    label="离线演示回放模式"
                    description="答辩或离线演示时使用内置预录 AI 响应，零外部请求"
                  />
                </div>

                {/* Danger Zone */}
                <div className="lg-divider flex flex-wrap items-center justify-between gap-3 border-t pt-4">
                  <div>
                    <div className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                      重置本机全部数据
                    </div>
                    <div className="mt-0.5 text-xs lg-text-muted">
                      清空课程、任务、日程块、学习档案、历史快照及本地 API Key。
                    </div>
                  </div>
                  <GlassButton
                    variant="danger"
                    size="sm"
                    icon={<Trash2 className="h-3.5 w-3.5" />}
                    onClick={() => {
                      setClearAllChecked(false);
                      setClearAllOpen(true);
                    }}
                  >
                    一键清空全部数据
                  </GlassButton>
                </div>
              </div>
            </GlassCard>

            {/* Desktop Native Runtime & Local Storage Capabilities */}
            <GlassCard
              padding="lg"
              title="运行环境与桌面原生能力"
              subtitle={
                isDesktopApp
                  ? 'Tauri v2 原生运行时：支持本地应用目录原子持久化与免 CORS 大模型代理'
                  : '当前运行于 Web 浏览器环境，数据存储于本机 localStorage'
              }
              headerAction={
                isDesktopApp ? (
                  <GlassBadge variant="success" dot>
                    原生客户端
                  </GlassBadge>
                ) : (
                  <GlassBadge variant="info" dot>
                    Web 浏览器模式
                  </GlassBadge>
                )
              }
            >
              {isDesktopApp ? (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div className="lg-tile rounded-2xl px-3.5 py-3">
                      <div className="flex items-center gap-1.5 text-[11px] lg-text-muted">
                        <Monitor className="h-3.5 w-3.5 text-blue-500" />
                        系统平台与架构
                      </div>
                      <div className="mt-1 text-sm font-semibold lg-text-primary">
                        {desktopInfo
                          ? `${getPlatformDisplayName(desktopInfo.platform)} · ${desktopInfo.arch}`
                          : '正在读取运行环境...'}
                      </div>
                    </div>

                    <div className="lg-tile rounded-2xl px-3.5 py-3">
                      <div className="text-[11px] lg-text-muted">客户端版本</div>
                      <div className="mt-1 text-sm font-semibold tabular-nums lg-text-primary">
                        {desktopInfo ? `v${desktopInfo.appVersion}` : '—'}
                      </div>
                    </div>

                    <div className="lg-tile rounded-2xl px-3.5 py-3">
                      <div className="text-[11px] lg-text-muted">大模型代理</div>
                      <div className="mt-1 text-sm font-semibold text-emerald-600 dark:text-emerald-400">
                        {desktopInfo?.llmProxyEnabled !== false
                          ? 'Rust 原生代理已启用'
                          : '未启用'}
                      </div>
                    </div>
                  </div>

                  <div className="lg-tile space-y-1 rounded-2xl px-3.5 py-3">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium lg-text-muted">
                      <HardDrive className="h-3.5 w-3.5 text-indigo-500" />
                      本地数据目录路径
                    </div>
                    <div className="overflow-x-auto font-mono text-xs break-all lg-text-primary">
                      {desktopInfo?.dataDir ?? '正在获取本地数据目录...'}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2.5">
                    <GlassButton
                      variant="secondary"
                      size="sm"
                      icon={<RefreshCw className="h-4 w-4" />}
                      loading={checkingUpdate}
                      onClick={() => void handleCheckUpdates()}
                    >
                      检查更新
                    </GlassButton>
                    <GlassButton
                      variant="secondary"
                      size="sm"
                      icon={<FolderOpen className="h-4 w-4" />}
                      loading={openingDataDir}
                      onClick={() => void handleOpenDataDir()}
                    >
                      打开本地数据目录
                    </GlassButton>
                    <GlassButton
                      variant="primary"
                      size="sm"
                      icon={<Save className="h-4 w-4" />}
                      loading={savingSnapshot}
                      onClick={() => void handleSaveDesktopSnapshot()}
                    >
                      保存本地备份快照
                    </GlassButton>
                  </div>

                  <div className="lg-tile flex flex-wrap items-center justify-between gap-3 rounded-2xl px-3.5 py-2.5">
                    <div className="space-y-0.5">
                      <div className="text-xs font-semibold lg-text-primary">
                        启动时静默检查更新
                      </div>
                      <div className="text-[11px] lg-text-muted">
                        {updateStatusMessage
                          ? updateStatusMessage
                          : desktopInfo?.platform === 'android'
                            ? '发现新版时提示下载固定签名 APK 覆盖升级'
                            : '桌面端支持 Ed25519 验签后一键下载并自动安装重启'}
                      </div>
                    </div>
                    <div className="flex items-center gap-2.5">
                      {uiPreferences.skippedUpdateVersion && (
                        <button
                          type="button"
                          onClick={() => {
                            setUiPreferences({ skippedUpdateVersion: null });
                            toast.info('已恢复所有版本的更新提醒');
                          }}
                          className="cursor-pointer rounded-full border border-black/10 px-2.5 py-1 text-[11px] lg-text-secondary hover:bg-black/[0.04] dark:border-white/15 dark:hover:bg-white/[0.08]"
                        >
                          已跳过 v{uiPreferences.skippedUpdateVersion} · 重置
                        </button>
                      )}
                      <GlassSwitch
                        checked={uiPreferences.autoCheckUpdates !== false}
                        onChange={(checked) => {
                          setUiPreferences({ autoCheckUpdates: checked });
                          toast.info(
                            checked
                              ? '已开启启动时自动检查更新'
                              : '已关闭启动时自动检查更新（仍可随时手动检查）',
                          );
                        }}
                        aria-label="启动时静默检查更新"
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="lg-tile flex flex-col gap-2 rounded-2xl px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-xs font-semibold lg-text-primary">
                      <Monitor className="h-4 w-4 text-blue-500" />
                      <span>当前为浏览器 localStorage 模式</span>
                    </div>
                    <p className="text-xs leading-relaxed lg-text-muted">
                      安装 Windows / macOS / Linux 桌面客户端（或 Android 原生客户端）可获得原生本地文件原子存储、本地备份快照目录与免 CORS 大模型代理；iOS / iPadOS 可通过 Safari「添加到主屏幕」离线独立运行。
                    </p>
                  </div>
                </div>
              )}
            </GlassCard>
          </div>
        )}

        {/* Section 5: 外观 */}
        {activeSection === 'appearance' && (
          <GlassCard
            padding="lg"
            title="外观与投影偏好"
            subtitle="日常使用推荐 Liquid Glass 液态玻璃；教室投影仪发白时可一键切换高对比模式"
          >
            <div className="space-y-5">
              <div className="space-y-2.5">
                <div className="text-xs font-semibold lg-text-secondary">
                  视觉材质
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() =>
                      setUiPreferences({ visualStyle: 'liquid-glass' })
                    }
                    className={`cursor-pointer rounded-2xl border p-4 text-left transition-all ${
                      uiPreferences.visualStyle === 'liquid-glass'
                        ? 'border-blue-500/80 bg-blue-500/12 ring-2 ring-blue-500/25'
                        : 'lg-tile hover:border-blue-400/50'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold lg-text-primary">
                        Liquid Glass 液态玻璃
                      </span>
                      {uiPreferences.visualStyle === 'liquid-glass' && (
                        <GlassBadge variant="info">当前使用</GlassBadge>
                      )}
                    </div>
                    <div className="mt-1.5 text-xs leading-relaxed lg-text-muted">
                      纯净高可读内容画布，悬浮导航胶囊采用真实 Snell 定律光学折射玻璃与高光倒角。
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setUiPreferences({ visualStyle: 'high-contrast' })
                    }
                    className={`cursor-pointer rounded-2xl border p-4 text-left transition-all ${
                      uiPreferences.visualStyle === 'high-contrast'
                        ? 'border-blue-500/80 bg-blue-500/12 ring-2 ring-blue-500/25'
                        : 'lg-tile hover:border-blue-400/50'
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-sm font-semibold lg-text-primary">
                        清晰高对比（减少透明度）
                      </span>
                      {uiPreferences.visualStyle === 'high-contrast' && (
                        <GlassBadge variant="info">当前使用</GlassBadge>
                      )}
                    </div>
                    <div className="mt-1.5 text-xs leading-relaxed lg-text-muted">
                      关闭光学折射与半透明层，强化文字与网格边界对比，适配教室投影仪场景。
                    </div>
                  </button>
                </div>
              </div>

              <div className="space-y-2.5">
                <div className="text-xs font-semibold lg-text-secondary">
                  明暗主题
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <GlassButton
                    variant={
                      uiPreferences.theme === 'light' ? 'primary' : 'secondary'
                    }
                    icon={<Sun className="h-4 w-4" />}
                    onClick={() => setUiPreferences({ theme: 'light' })}
                  >
                    浅色外观
                  </GlassButton>
                  <GlassButton
                    variant={
                      uiPreferences.theme === 'dark' ? 'primary' : 'secondary'
                    }
                    icon={<Moon className="h-4 w-4" />}
                    onClick={() => setUiPreferences({ theme: 'dark' })}
                  >
                    深色外观
                  </GlassButton>
                </div>
              </div>

              {/* Background Wallpaper Customization */}
              <div className="lg-divider space-y-3.5 border-t pt-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold lg-text-secondary">
                      背景壁纸
                    </div>
                    <div className="mt-0.5 text-[11px] lg-text-muted">
                      默认使用纯净极简底色；也可上传自己的图片或粘贴图片链接，实时透过液态玻璃折射
                    </div>
                  </div>
                </div>

                {/* 3-Way Preset Selector */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  {(
                    [
                      {
                        mode: 'clean' as const,
                        title: '纯净极简（默认）',
                        desc: '纯色中性画布，零视觉干扰',
                        icon: (
                          <span className="h-4 w-4 rounded-full border border-black/15 bg-[#f2f2f7] dark:border-white/20 dark:bg-[#0a0a0c]" />
                        ),
                      },
                      {
                        mode: 'custom' as const,
                        title: '自定义壁纸',
                        desc: '本地上传或图片 URL，自由调模糊与遮罩',
                        icon: (
                          <ImageIcon className="h-4 w-4 text-[#007AFF] dark:text-[#0A84FF]" />
                        ),
                      },
                      {
                        mode: 'tahoe' as const,
                        title: '内置山脊',
                        desc: '可选 macOS Tahoe 极简海岸山脊预设',
                        icon: (
                          <Mountain className="h-4 w-4 text-[#5856D6] dark:text-[#7D7AFF]" />
                        ),
                      },
                    ] as const
                  ).map((item) => {
                    const selected = wallpaperMode === item.mode;
                    return (
                      <button
                        key={item.mode}
                        type="button"
                        onClick={() =>
                          setUiPreferences({ wallpaperMode: item.mode })
                        }
                        className={`cursor-pointer rounded-2xl border p-3.5 text-left transition-all ${
                          selected
                            ? 'border-blue-500/80 bg-blue-500/12 ring-2 ring-blue-500/25'
                            : 'lg-tile hover:border-blue-400/50'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex items-center gap-2 text-xs font-semibold lg-text-primary">
                            {item.icon}
                            <span>{item.title}</span>
                          </span>
                          {selected && (
                            <GlassBadge variant="info">已选</GlassBadge>
                          )}
                        </div>
                        <div className="mt-1.5 text-[11px] leading-relaxed lg-text-muted">
                          {item.desc}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {/* Custom Wallpaper Controls */}
                {wallpaperMode === 'custom' && (
                  <div className="lg-tile space-y-4 rounded-2xl p-4">
                    {uiPreferences.visualStyle === 'high-contrast' && (
                      <div className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                        <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span>
                          当前处于「清晰高对比」模式，壁纸已自动隐藏；切换回「Liquid Glass 液态玻璃」即可实时呈现。
                        </span>
                      </div>
                    )}

                    {/* Live Preview Thumbnail & Size Readout */}
                    <div className="relative h-40 overflow-hidden rounded-2xl border border-black/[0.08] bg-[#f2f2f7] sm:h-44 dark:border-white/[0.1] dark:bg-[#0a0a0c]">
                      {activeCustomWallpaper ? (
                        <>
                          <div
                            className="absolute bg-cover bg-center bg-no-repeat transition-[filter] duration-150"
                            style={{
                              inset:
                                wallpaperBlur > 0
                                  ? `-${wallpaperBlur + 8}px`
                                  : '0px',
                              backgroundImage: `url("${activeCustomWallpaper.replace(/["\\]/g, '\\$&')}")`,
                              filter:
                                wallpaperBlur > 0
                                  ? `blur(${wallpaperBlur}px)`
                                  : undefined,
                            }}
                          />
                          {wallpaperDim > 0 && (
                            <div
                              className="absolute inset-0 transition-colors duration-150"
                              style={{
                                backgroundColor: `rgba(0, 0, 0, ${(wallpaperDim / 100).toFixed(2)})`,
                              }}
                            />
                          )}
                          <div className="relative z-10 flex h-full flex-col justify-between p-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="inline-flex items-center gap-1.5 rounded-full border border-white/40 bg-white/25 px-3 py-1 text-[11px] font-semibold text-white shadow-sm backdrop-blur-md">
                                <ImageIcon className="h-3 w-3" />
                                实时壁纸预览
                              </span>
                              <span className="rounded-full bg-black/45 px-2.5 py-0.5 text-[11px] font-medium text-white/95 tabular-nums backdrop-blur-md">
                                {customWallpaperSizeKb != null
                                  ? `本地上传${
                                      uploadedDimensions
                                        ? ` · ${uploadedDimensions.width}×${uploadedDimensions.height}`
                                        : ''
                                    } · 约 ${customWallpaperSizeKb} KB`
                                  : '网络图片 URL'}
                              </span>
                            </div>
                            <div className="flex justify-center">
                              <span className="rounded-full border border-white/45 bg-white/20 px-4 py-1.5 text-[11px] font-medium text-white shadow-md backdrop-blur-md">
                                悬浮液态玻璃岛将实时折射此背景
                              </span>
                            </div>
                          </div>
                        </>
                      ) : (
                        <div className="flex h-full flex-col items-center justify-center gap-2 px-4 text-center">
                          <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-[#007AFF]/10 text-[#007AFF] dark:bg-[#0A84FF]/20 dark:text-[#66B2FF]">
                            <ImageIcon className="h-5 w-5" />
                          </div>
                          <div className="text-xs font-medium lg-text-primary">
                            尚未设置自定义壁纸
                          </div>
                          <div className="text-[11px] lg-text-muted">
                            点击下方「本地上传图片」或粘贴任意图片链接即可立即生效
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Local Upload + Clear Buttons */}
                    <div className="flex flex-wrap items-center gap-2">
                      <GlassButton
                        size="sm"
                        variant="primary"
                        icon={<Upload className="h-3.5 w-3.5" />}
                        loading={uploadingWallpaper}
                        onClick={() => wallpaperFileRef.current?.click()}
                      >
                        本地上传图片
                      </GlassButton>
                      <GlassButton
                        size="sm"
                        variant="ghost"
                        icon={<Trash2 className="h-3.5 w-3.5 text-rose-500" />}
                        disabled={!activeCustomWallpaper}
                        onClick={handleClearCustomWallpaper}
                      >
                        清除自定义壁纸
                      </GlassButton>
                      <span className="ml-auto text-[11px] lg-text-muted">
                        自动缩放至 ≤1920px · JPEG 压缩，安心存于本地
                      </span>
                    </div>

                    <input
                      ref={wallpaperFileRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => void handlePickWallpaperFile(e)}
                    />

                    {/* External Image URL Input + Apply */}
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                      <GlassInput
                        label="或使用图片 URL"
                        placeholder="https://example.com/wallpaper.jpg"
                        value={wallpaperUrlInput}
                        onChange={(e) => setWallpaperUrlInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleApplyWallpaperUrl();
                          }
                        }}
                        leftIcon={<Link2 className="h-3.5 w-3.5" />}
                        containerClassName="flex-1"
                      />
                      <GlassButton
                        size="sm"
                        variant="secondary"
                        onClick={handleApplyWallpaperUrl}
                        className="shrink-0 sm:mb-[1px]"
                      >
                        应用
                      </GlassButton>
                    </div>

                    {/* Blur & Dim Sliders */}
                    <div className="grid grid-cols-1 gap-4 pt-1 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium lg-text-primary">
                            背景模糊度
                          </span>
                          <GlassBadge variant="default">
                            {wallpaperBlur} px
                          </GlassBadge>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={20}
                          step={1}
                          value={wallpaperBlur}
                          onChange={(e) =>
                            setUiPreferences({
                              wallpaperBlur: Number(e.target.value),
                            })
                          }
                          className="w-full accent-blue-600"
                        />
                        <div className="flex justify-between text-[10px] lg-text-muted">
                          <span>0 px（锐利原图）</span>
                          <span>20 px（柔和虚化）</span>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium lg-text-primary">
                            背景压暗遮罩
                          </span>
                          <GlassBadge variant="default">
                            {wallpaperDim}%
                          </GlassBadge>
                        </div>
                        <input
                          type="range"
                          min={0}
                          max={60}
                          step={2}
                          value={wallpaperDim}
                          onChange={(e) =>
                            setUiPreferences({
                              wallpaperDim: Number(e.target.value),
                            })
                          }
                          className="w-full accent-blue-600"
                        />
                        <div className="flex justify-between text-[10px] lg-text-muted">
                          <span>0%（无遮罩）</span>
                          <span>60%（高对比护眼）</span>
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </GlassCard>
        )}
      </div>

      {/* FR-503 Constraints Conflict Modal */}
      <GlassModal
        open={conflictPrompt !== null}
        onClose={() => setConflictPrompt(null)}
        size="sm"
        title="新约束与已排日程存在冲突"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => setConflictPrompt(null)}
            >
              取消修改
            </GlassButton>
            <GlassButton
              size="sm"
              variant="secondary"
              onClick={() => {
                if (!conflictPrompt) return;
                updateConstraints(conflictPrompt.nextConstraints);
                markBlocksNeedsReview([
                  ...conflictPrompt.conflictingBlockIds,
                  ...conflictPrompt.lockedConflictingBlockIds,
                ]);
                toast.warning('约束已保存，冲突块已标为“需复核”');
                setConflictPrompt(null);
              }}
            >
              标为需复核
            </GlassButton>
            <GlassButton
              size="sm"
              variant="primary"
              onClick={() => {
                if (!conflictPrompt) return;
                previewLocalReschedule(
                  conflictPrompt.actionLabel,
                  { constraints: conflictPrompt.nextConstraints },
                  new Date(),
                  [`更新排程约束：${conflictPrompt.actionLabel}`],
                );
                setConflictPrompt(null);
              }}
            >
              立即局部重排
            </GlassButton>
          </div>
        }
      >
        {conflictPrompt && (
          <div className="flex items-start gap-3 text-sm lg-text-secondary">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-amber-500/15 text-amber-600 dark:text-amber-400">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div className="space-y-1.5 text-xs leading-relaxed">
              <p>
                新约束将影响{' '}
                <strong>
                  {conflictPrompt.conflictingBlockIds.length +
                    conflictPrompt.lockedConflictingBlockIds.length}
                </strong>{' '}
                个已有排程块
                {conflictPrompt.lockedConflictingBlockIds.length > 0
                  ? `（含 ${conflictPrompt.lockedConflictingBlockIds.length} 个已锁定块）`
                  : ''}
                。
              </p>
              <p className="lg-text-muted">
                推荐使用“立即局部重排”，系统仅调整受冲突块并展示前后对比。
              </p>
            </div>
          </div>
        )}
      </GlassModal>

      {/* Confirmations (NFR-9) */}
      <ConfirmDialog
        open={demoConfirmOpen}
        onClose={() => setDemoConfirmOpen(false)}
        onConfirm={() => {
          loadDemoData();
          setDemoConfirmOpen(false);
          toast.success('已加载内置演示数据（含《数据结构》学习档案与示例排程）');
        }}
        title="加载内置演示数据？"
        description="将使用相对今日动态生成的 6 门课、5 项任务、已确认日程块及《数据结构》学习档案覆盖当前数据。"
        confirmText="确认加载演示数据"
        variant="warning"
      />

      <ConfirmDialog
        open={pendingImportJson !== null}
        onClose={() => setPendingImportJson(null)}
        onConfirm={() => {
          if (pendingImportJson) {
            const res = importBackupJson(pendingImportJson);
            if (res.ok) {
              toast.success('JSON 备份已恢复（已自动保留导入前撤销快照）');
            } else {
              toast.error(res.error ?? '备份文件格式无效');
            }
          }
          setPendingImportJson(null);
        }}
        title="确认恢复 JSON 备份？"
        description="导入将覆盖当前课表、任务、排程与设置；系统会自动保留一份覆盖前快照供撤销。"
        confirmText="确认覆盖导入"
        variant="warning"
      />

      <ConfirmDialog
        open={restoreInitOpen}
        onClose={() => setRestoreInitOpen(false)}
        onConfirm={() => {
          const res = restoreInitialSnapshot();
          if (res.ok) {
            toast.success('已恢复到最早一份初始快照状态');
          } else {
            toast.warning(res.error ?? '无可恢复快照');
          }
          setRestoreInitOpen(false);
        }}
        title="恢复到初始状态？"
        description="将回滚至当前历史队列中最早保存的方案快照，并清空中间快照记录。"
        confirmText="确认恢复"
        variant="warning"
      />

      <ConfirmDialog
        open={clearAllOpen}
        onClose={() => setClearAllOpen(false)}
        onConfirm={() => {
          if (!clearAllChecked) {
            toast.warning('请先勾选下方二次确认框');
            return;
          }
          void resetAllData().then(() => {
            setClearAllOpen(false);
            toast.success('本应用全部本地数据与 API Key 已清空');
          });
        }}
        title="一键清空全部本地数据？"
        description="将永久清除本系统在本地保存的所有课程、任务、日程块、学习档案、历史快照及大模型 API Key（不影响其他网站数据）。"
        confirmText="确认彻底清空"
        variant="danger"
      >
        <label className="mt-2 inline-flex cursor-pointer items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          <input
            type="checkbox"
            checked={clearAllChecked}
            onChange={(e) => setClearAllChecked(e.target.checked)}
          />
          <span>我已知晓此操作不可撤销，确认清空全部数据</span>
        </label>
      </ConfirmDialog>
    </div>
  );
}
