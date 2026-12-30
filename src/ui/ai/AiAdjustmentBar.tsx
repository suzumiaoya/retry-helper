import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Camera,
  Check,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  HelpCircle,
  History,
  Image as ImageIcon,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import {
  resolveAiBrand,
  type AiBrandId,
} from '@/core/ai/brandResolver';
import { COPILOT_STARTER_CAPSULES } from '@/core/demo/copilotCapsules';
import {
  STORAGE_KEYS,
  type AiConversationTurn,
  type LlmStreamEvent,
  type UnifiedAiAction,
} from '@/core/types';
import { useAppStore } from '@/store/useAppStore';
import { ProviderBrandIcon } from '@/ui/ai/ProviderBrandIcon';
import {
  GlassBadge,
  GlassButton,
  toast,
} from '@/ui/components/GlassPrimitives';

const MAX_IMAGE_EDGE = 1280;
const JPEG_QUALITY = 0.82;
const MAX_AI_HISTORY_ITEMS = 25;
const AI_DRAFT_SESSION_KEY = 'smart-schedule:v1:ai-draft';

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

interface AttachedImage {
  dataUrl: string;
  name: string;
  width: number;
  height: number;
  approxKb: number;
}

interface ClarificationState {
  explanation: string;
  questions: string[];
  draftActions: UnifiedAiAction[];
  fromReplay: boolean;
}

type AiHistoryStatus = 'applied' | 'clarifying' | 'cancelled' | 'error';

interface AiHistoryEntry {
  id: string;
  text: string;
  hadImage: boolean;
  timestamp: string;
  status: AiHistoryStatus;
  summary: string;
  brandId: AiBrandId;
  model: string;
}

interface AiSessionDraft {
  inputText: string;
  conversation: AiConversationTurn[];
  clarification: ClarificationState | null;
}

type StreamStage =
  | 'context'
  | 'requesting'
  | 'reasoning'
  | 'validating'
  | 'retrying';

interface ThinkingTraceSummary {
  durationSec: string;
  brandId: AiBrandId;
  brandLabel: string;
  contextLabel: string;
  reasoningText: string;
  hadRetry: boolean;
}

const VALID_HISTORY_STATUS = new Set<AiHistoryStatus>([
  'applied',
  'clarifying',
  'cancelled',
  'error',
]);

function readAiHistory(): AiHistoryEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.AI_HISTORY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is AiHistoryEntry =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as AiHistoryEntry).id === 'string' &&
          typeof (item as AiHistoryEntry).text === 'string' &&
          VALID_HISTORY_STATUS.has((item as AiHistoryEntry).status)
      )
      .slice(0, MAX_AI_HISTORY_ITEMS)
      .map((item) => ({
        id: item.id,
        text: item.text,
        hadImage: Boolean(item.hadImage),
        timestamp:
          typeof item.timestamp === 'string'
            ? item.timestamp
            : new Date().toISOString(),
        status: item.status,
        summary: typeof item.summary === 'string' ? item.summary : '',
        brandId: (item.brandId || 'relay') as AiBrandId,
        model: typeof item.model === 'string' ? item.model : '',
      }));
  } catch {
    return [];
  }
}

function writeAiHistory(entries: AiHistoryEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    // Whitelist strictly lightweight metadata — NEVER store base64 image payloads
    const sanitized: AiHistoryEntry[] = entries
      .slice(0, MAX_AI_HISTORY_ITEMS)
      .map((item) => ({
        id: item.id,
        text: item.text.slice(0, 1200),
        hadImage: Boolean(item.hadImage),
        timestamp: item.timestamp,
        status: item.status,
        summary: item.summary.slice(0, 200),
        brandId: item.brandId,
        model: item.model.slice(0, 120),
      }));
    window.localStorage.setItem(
      STORAGE_KEYS.AI_HISTORY,
      JSON.stringify(sanitized)
    );
  } catch {
    // Ignore storage quota / private mode failures
  }
}

function readSessionDraft(): AiSessionDraft | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(AI_DRAFT_SESSION_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const draft = parsed as Partial<AiSessionDraft>;
    const inputText = typeof draft.inputText === 'string' ? draft.inputText : '';
    const conversation = Array.isArray(draft.conversation)
      ? draft.conversation.filter(
          (t): t is AiConversationTurn =>
            typeof t === 'object' &&
            t !== null &&
            (t.role === 'user' || t.role === 'assistant') &&
            typeof t.text === 'string'
        )
      : [];
    const clarification =
      draft.clarification &&
      typeof draft.clarification === 'object' &&
      typeof draft.clarification.explanation === 'string' &&
      Array.isArray(draft.clarification.questions)
        ? (draft.clarification as ClarificationState)
        : null;
    if (!inputText && conversation.length === 0 && !clarification) {
      return null;
    }
    return { inputText, conversation, clarification };
  } catch {
    return null;
  }
}

function writeSessionDraft(draft: AiSessionDraft | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (
      !draft ||
      (!draft.inputText.trim() &&
        draft.conversation.length === 0 &&
        !draft.clarification)
    ) {
      window.sessionStorage.removeItem(AI_DRAFT_SESSION_KEY);
      return;
    }
    window.sessionStorage.setItem(
      AI_DRAFT_SESSION_KEY,
      JSON.stringify({
        inputText: draft.inputText,
        conversation: draft.conversation,
        clarification: draft.clarification,
      })
    );
  } catch {
    // Ignore sessionStorage restrictions
  }
}

function formatHistoryTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (sameDay) return `${hh}:${mm}`;
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${mo}-${dd} ${hh}:${mm}`;
  } catch {
    return '';
  }
}

function formatElapsedSec(ms: number): string {
  const sec = Math.max(0.1, ms / 1000);
  return `${sec.toFixed(1)}s`;
}

function getHistoryStatusMeta(entry: AiHistoryEntry): {
  label: string;
  variant: 'success' | 'warning' | 'default' | 'danger';
} {
  switch (entry.status) {
    case 'applied':
      return { label: '已生效', variant: 'success' };
    case 'clarifying':
      return { label: '待确认', variant: 'warning' };
    case 'cancelled':
      return { label: '已停止', variant: 'default' };
    case 'error':
      return { label: '未成功', variant: 'danger' };
  }
}

/**
 * Compress an uploaded/pasted image file via HTML Canvas to max edge <= 1280px JPEG.
 */
async function compressImageToJpegDataUrl(file: File): Promise<AttachedImage> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(new Error('无法读取该图片文件，请尝试 PNG/JPG 格式'));
      el.src = objectUrl;
    });

    const srcW = img.naturalWidth || img.width;
    const srcH = img.naturalHeight || img.height;
    if (!srcW || !srcH) {
      throw new Error('图片尺寸无效');
    }

    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(srcW, srcH));
    const targetW = Math.max(1, Math.round(srcW * scale));
    const targetH = Math.max(1, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('浏览器不支持 Canvas 压缩');
    }

    // Fill white background to avoid black artifacts on transparent PNGs
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    const approxKb = Math.max(1, Math.round((dataUrl.length * 0.75) / 1024));

    return {
      dataUrl,
      name: file.name || '截图.jpg',
      width: targetW,
      height: targetH,
      approxKb,
    };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function AiAdjustmentBar({
  onApplied,
  hideMobileFab: _hideMobileFab = false,
}: {
  onApplied?: () => void;
  hideMobileFab?: boolean;
}): React.JSX.Element {
  const llmConfig = useAppStore((s) => s.llmConfig);
  const replayMode = llmConfig.replayMode;
  const updateLlmConfig = useAppStore((s) => s.updateLlmConfig);
  const requestAiAdjustment = useAppStore((s) => s.requestAiAdjustment);
  const setPendingAiPlan = useAppStore((s) => s.setPendingAiPlan);

  const brand = useMemo(() => resolveAiBrand(llmConfig), [llmConfig]);

  const initialDraft = useMemo(() => readSessionDraft(), []);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [inputText, setInputText] = useState(initialDraft?.inputText ?? '');
  const [loading, setLoading] = useState(false);
  const [attachedImage, setAttachedImage] = useState<AttachedImage | null>(null);
  const [imageCompressing, setImageCompressing] = useState(false);
  const [conversation, setConversation] = useState<AiConversationTurn[]>(
    initialDraft?.conversation ?? []
  );
  const [clarification, setClarification] =
    useState<ClarificationState | null>(initialDraft?.clarification ?? null);
  const [errorInfo, setErrorInfo] = useState<{
    stepLabel: string;
    message: string;
    isConfigError?: boolean;
  } | null>(null);

  // Collapsible instruction history (max 25, strictly zero base64)
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyEntries, setHistoryEntries] = useState<AiHistoryEntry[]>(() =>
    readAiHistory()
  );

  // Real-time thinking / pipeline progress state
  const [elapsedMs, setElapsedMs] = useState(0);
  const [activeStage, setActiveStage] = useState<StreamStage | null>(null);
  const [contextLabel, setContextLabel] = useState('');
  const [reasoningStream, setReasoningStream] = useState('');
  const [contentLength, setContentLength] = useState(0);
  const [hadRetry, setHadRetry] = useState(false);
  const [thinkingExpanded, setThinkingExpanded] = useState(true);
  const [lastThinkingTrace, setLastThinkingTrace] =
    useState<ThinkingTraceSummary | null>(null);
  const [traceExpanded, setTraceExpanded] = useState(false);

  // Touch / narrow mobile viewport detection for placeholder copy
  const [isMobileTouch, setIsMobileTouch] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return false;
    return window.matchMedia('(max-width: 639px), (pointer: coarse)').matches;
  });

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);
  const reasoningBoxRef = useRef<HTMLDivElement | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeHistoryIdRef = useRef<string | null>(null);
  const loadingStartRef = useRef<number>(0);

  // Watch mobile/touch media query changes
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 639px), (pointer: coarse)');
    const update = () => setIsMobileTouch(mq.matches);
    update();
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', update);
      return () => mq.removeEventListener('change', update);
    }
    return undefined;
  }, []);

  // Persist mid-clarification draft (excluding image base64) & notify AppShell
  useEffect(() => {
    writeSessionDraft({ inputText, conversation, clarification });
  }, [inputText, conversation, clarification]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(
      new CustomEvent('smart-schedule:ai-draft-status', {
        detail: { hasDraft: clarification !== null },
      })
    );
  }, [clarification]);

  // Listen for PendingPlanModal confirm event to mark history entry as applied
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleApplied = (event: Event) => {
      const detail = (
        event as CustomEvent<{ rawInput?: string; appliedCount?: number }>
      ).detail;
      const appliedCount = detail?.appliedCount ?? 0;
      const rawInput = (detail?.rawInput ?? '').trim();

      setHistoryEntries((prev) => {
        if (prev.length === 0) return prev;
        let updated = false;
        const targetId = activeHistoryIdRef.current;
        const next = prev.map((entry, idx) => {
          if (updated) return entry;
          const matchById = targetId && entry.id === targetId;
          const matchByText =
            !targetId && idx === 0 && rawInput && entry.text === rawInput;
          const fallbackMatch =
            !matchById &&
            !matchByText &&
            rawInput &&
            entry.text === rawInput &&
            entry.status === 'clarifying';
          if (matchById || matchByText || fallbackMatch) {
            updated = true;
            return {
              ...entry,
              status: 'applied' as const,
              summary:
                appliedCount > 0 ? `已生效 ${appliedCount} 项` : '已应用变更',
            };
          }
          return entry;
        });
        if (updated) {
          writeAiHistory(next);
          activeHistoryIdRef.current = null;
        }
        return next;
      });
    };

    window.addEventListener('smart-schedule:ai-history-applied', handleApplied);
    return () => {
      window.removeEventListener(
        'smart-schedule:ai-history-applied',
        handleApplied
      );
    };
  }, []);

  // Elapsed timer while loading
  useEffect(() => {
    if (!loading) return;
    const id = window.setInterval(() => {
      setElapsedMs(Date.now() - loadingStartRef.current);
    }, 100);
    return () => window.clearInterval(id);
  }, [loading]);

  // Auto-scroll live reasoning preview
  useEffect(() => {
    if (reasoningBoxRef.current) {
      reasoningBoxRef.current.scrollTop = reasoningBoxRef.current.scrollHeight;
    }
  }, [reasoningStream]);

  // Clean up any in-flight request on unmount
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
    };
  }, []);

  const recordHistory = useCallback(
    (entry: Omit<AiHistoryEntry, 'id' | 'timestamp'>): string => {
      const id = `ai_hist_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const full: AiHistoryEntry = {
        ...entry,
        id,
        timestamp: new Date().toISOString(),
      };
      setHistoryEntries((prev) => {
        const next = [full, ...prev].slice(0, MAX_AI_HISTORY_ITEMS);
        writeAiHistory(next);
        return next;
      });
      return id;
    },
    []
  );

  // Global Cmd+K / Ctrl+K shortcut & custom event hook to open/focus Unified AI Copilot
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => {
          if (open) {
            window.setTimeout(() => textareaRef.current?.focus(), 20);
            return true;
          }
          return true;
        });
      } else if (e.key === 'Escape' && paletteOpen) {
        e.stopPropagation();
        if (historyOpen) {
          setHistoryOpen(false);
        } else {
          setPaletteOpen(false);
        }
      }
    };
    const handleCustomOpen = () => {
      setErrorInfo(null);
      setPaletteOpen(true);
      window.setTimeout(() => textareaRef.current?.focus(), 20);
    };
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener(
      'smart-schedule:open-ai-copilot',
      handleCustomOpen
    );
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener(
        'smart-schedule:open-ai-copilot',
        handleCustomOpen
      );
    };
  }, [paletteOpen, historyOpen]);

  // Autofocus input whenever palette opens or clarification arrives
  useEffect(() => {
    if (paletteOpen && !historyOpen) {
      const id = window.setTimeout(() => textareaRef.current?.focus(), 25);
      return () => window.clearTimeout(id);
    }
  }, [paletteOpen, clarification, historyOpen]);

  // Auto-scroll conversation thread when turns or thinking state update
  useEffect(() => {
    if ((conversation.length > 0 || loading) && threadEndRef.current) {
      threadEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [conversation, clarification, loading, activeStage]);

  const handleResetConversation = useCallback(() => {
    abortControllerRef.current?.abort();
    setConversation([]);
    setClarification(null);
    setErrorInfo(null);
    setAttachedImage(null);
    setInputText('');
    setLastThinkingTrace(null);
    setTraceExpanded(false);
    writeSessionDraft(null);
    window.setTimeout(() => textareaRef.current?.focus(), 20);
  }, []);

  const handleStopGeneration = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
  }, []);

  const handleImageFile = useCallback(async (file: File) => {
    if (!file.type.startsWith('image/')) {
      setErrorInfo({
        stepLabel: '图片格式提示',
        message: '请选择或粘贴图片文件（支持 PNG / JPG / WebP 等常见截图格式）。',
      });
      return;
    }
    setImageCompressing(true);
    setErrorInfo(null);
    try {
      const compressed = await compressImageToJpegDataUrl(file);
      setAttachedImage(compressed);
      window.setTimeout(() => textareaRef.current?.focus(), 20);
    } catch (err) {
      setErrorInfo({
        stepLabel: '图片处理失败',
        message:
          err instanceof Error
            ? err.message
            : '图片压缩失败，请重试或直接粘贴文字。',
      });
    } finally {
      setImageCompressing(false);
    }
  }, []);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      void handleImageFile(file);
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          void handleImageFile(file);
          break;
        }
      }
    }
  };

  const handleSubmit = async (overrideText?: string) => {
    const rawSubmitted = overrideText ?? inputText;
    const query = rawSubmitted.trim();
    const hasImage = Boolean(attachedImage?.dataUrl);

    if (!query && !hasImage) {
      setErrorInfo({
        stepLabel: '输入提示',
        message:
          '请输入任意指令、粘贴班群通知，或上传一张教务/考试截图开始解析。',
      });
      return;
    }

    const effectiveInput =
      query || '请识别这张截图中的课表、调课、考试或任务信息并整理为结构化变更。';

    const controller = new AbortController();
    abortControllerRef.current = controller;

    loadingStartRef.current = Date.now();
    setElapsedMs(0);
    setActiveStage('context');
    setContextLabel('');
    setReasoningStream('');
    setContentLength(0);
    setHadRetry(false);
    setThinkingExpanded(true);
    setHistoryOpen(false);
    setLoading(true);
    setErrorInfo(null);

    let capturedContextLabel = '';
    let capturedReasoning = '';
    let capturedRetry = false;

    const handleStreamEvent = (event: LlmStreamEvent) => {
      if (controller.signal.aborted) return;
      if (event.type === 'stage') {
        setActiveStage(event.stage);
        if (event.stage === 'context') {
          capturedContextLabel = event.label;
          setContextLabel(event.label);
        } else if (event.stage === 'retrying') {
          capturedRetry = true;
          setHadRetry(true);
        }
      } else if (event.type === 'reasoning_delta') {
        capturedReasoning += event.text;
        setReasoningStream((prev) => prev + event.text);
      } else if (event.type === 'content_delta') {
        setContentLength(event.length);
      }
    };

    try {
      const res = await requestAiAdjustment(effectiveInput, {
        history: conversation.length > 0 ? conversation : undefined,
        imageDataUrl: attachedImage?.dataUrl,
        signal: controller.signal,
        onStreamEvent: handleStreamEvent,
      });

      const finalElapsedMs = Math.max(100, Date.now() - loadingStartRef.current);

      if (!res.ok) {
        if (res.reason === 'aborted' || controller.signal.aborted) {
          setInputText(rawSubmitted);
          recordHistory({
            text: effectiveInput,
            hadImage: hasImage,
            status: 'cancelled',
            summary: '已手动停止生成',
            brandId: brand.id,
            model: replayMode ? '离线回放' : llmConfig.model,
          });
          toast.info('已停止生成，已保留你的输入内容');
          window.setTimeout(() => textareaRef.current?.focus(), 20);
          return;
        }

        recordHistory({
          text: effectiveInput,
          hadImage: hasImage,
          status: 'error',
          summary: translateErrorStep(res.step, res.reason),
          brandId: brand.id,
          model: replayMode ? '离线回放' : llmConfig.model,
        });
        setErrorInfo({
          stepLabel: translateErrorStep(res.step, res.reason),
          message: res.message,
          isConfigError:
            res.step === 'config_check' || res.reason === 'missing_api_key',
        });
        return;
      }

      const plan = res.data;
      const finalReasoning = res.reasoningText ?? capturedReasoning;

      // Multi-turn clarification flow: display AI questions & collapsed thinking summary
      if (
        plan.status === 'need_clarification' ||
        (plan.questions && plan.questions.length > 0 && plan.actions.length === 0)
      ) {
        const questions = plan.questions ?? [];
        const assistantSummary = [
          plan.explanation,
          ...questions.map((q, idx) => `${idx + 1}. ${q}`),
        ].join('\n');

        setConversation((prev) => [
          ...prev,
          { role: 'user', text: effectiveInput, hasImage },
          { role: 'assistant', text: assistantSummary },
        ]);
        setClarification({
          explanation: plan.explanation,
          questions,
          draftActions: plan.actions,
          fromReplay: res.fromReplay,
        });
        setLastThinkingTrace({
          durationSec: formatElapsedSec(finalElapsedMs),
          brandId: brand.id,
          brandLabel: brand.label,
          contextLabel: capturedContextLabel || '已读取课表与约束上下文',
          reasoningText: finalReasoning,
          hadRetry: capturedRetry,
        });
        setTraceExpanded(false);
        setInputText('');
        setAttachedImage(null);
        recordHistory({
          text: effectiveInput,
          hadImage: hasImage,
          status: 'clarifying',
          summary: `需要补充 ${questions.length || 1} 项细节`,
          brandId: brand.id,
          model: replayMode ? '离线回放' : llmConfig.model,
        });
        window.setTimeout(() => textareaRef.current?.focus(), 30);
        return;
      }

      if (!plan.understood || plan.actions.length === 0) {
        recordHistory({
          text: effectiveInput,
          hadImage: hasImage,
          status: 'error',
          summary: '未能识别明确变更',
          brandId: brand.id,
          model: replayMode ? '离线回放' : llmConfig.model,
        });
        setErrorInfo({
          stepLabel: '未能识别明确变更',
          message:
            plan.explanation ||
            '未能识别出明确的结构化变更，当前日程保持不变。',
        });
        return;
      }

      // Ready plan: record lightweight history and hand off to PendingPlanModal
      const histId = recordHistory({
        text: plan.rawInput || effectiveInput,
        hadImage: hasImage,
        status: 'clarifying',
        summary: `已解析 ${plan.actions.length} 项变更（待确认）`,
        brandId: brand.id,
        model: replayMode ? '离线回放' : llmConfig.model,
      });
      activeHistoryIdRef.current = histId;

      setPendingAiPlan({ plan, fromReplay: res.fromReplay });
      setPaletteOpen(false);
      setInputText('');
      setAttachedImage(null);
      setConversation([]);
      setClarification(null);
      setLastThinkingTrace(null);
      setTraceExpanded(false);
      setErrorInfo(null);
      writeSessionDraft(null);
      onApplied?.();
    } catch (err) {
      if (controller.signal.aborted) {
        setInputText(rawSubmitted);
        toast.info('已停止生成，已保留你的输入内容');
        window.setTimeout(() => textareaRef.current?.focus(), 20);
        return;
      }
      recordHistory({
        text: effectiveInput,
        hadImage: hasImage,
        status: 'error',
        summary: '解析异常',
        brandId: brand.id,
        model: replayMode ? '离线回放' : llmConfig.model,
      });
      setErrorInfo({
        stepLabel: '解析异常',
        message:
          err instanceof Error
            ? err.message
            : '解析出现未知错误，原日程数据未受影响。',
      });
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      setLoading(false);
    }
  };

  const handleEnableReplayAndRetry = async () => {
    await updateLlmConfig({ replayMode: true });
    toast.success('已开启回放模式（离线零网络请求）');
    if (inputText.trim() || attachedImage) {
      void handleSubmit(inputText);
    } else {
      setErrorInfo(null);
    }
  };

  const handleSelectHistoryEntry = (entry: AiHistoryEntry) => {
    setInputText(entry.text);
    setErrorInfo(null);
    setHistoryOpen(false);
    if (entry.hadImage) {
      toast.info('该条历史曾附带截图，如需识图请重新粘贴或上传截图');
    }
    window.setTimeout(() => textareaRef.current?.focus(), 25);
  };

  const handleClearHistory = () => {
    setHistoryEntries([]);
    writeAiHistory([]);
    toast.info('已清空 AI 指令历史');
  };

  const hasActiveSession =
    conversation.length > 0 || clarification !== null || attachedImage !== null;

  // Compute deterministic pipeline step states while loading
  const stepContextDone =
    activeStage === 'requesting' ||
    activeStage === 'reasoning' ||
    activeStage === 'validating' ||
    activeStage === 'retrying';
  const stepModelDone = activeStage === 'validating';
  const stepModelActive =
    activeStage === 'requesting' ||
    activeStage === 'reasoning' ||
    activeStage === 'retrying';
  const stepValidateActive = activeStage === 'validating';

  const thinkingHeadline =
    activeStage === 'reasoning' || reasoningStream.length > 0
      ? `${brand.label} 正在深度思考…`
      : activeStage === 'validating'
        ? '正在执行本地规则校验…'
        : activeStage === 'retrying'
          ? '正在自动修正并重试…'
          : '正在解析你的日程意图…';

  const inputPlaceholder = clarification
    ? isMobileTouch
      ? '直接一句补充回答以上问题…'
      : '直接一句补充回答以上问题，回车继续解析…'
    : isMobileTouch
      ? '直接输入需求、粘贴班群通知，或点击下方传图…'
      : '直接输入任意需求、粘贴整段班群/教务通知，或按 Ctrl+V 粘贴截图…\n（Enter 解析 · Shift+Enter 换行）';

  if (!paletteOpen || typeof document === 'undefined') {
    return <></>;
  }

  return createPortal(
    <div
      className="lg-animate-fade fixed inset-0 z-50 flex items-end justify-center p-0 sm:items-start sm:px-4 sm:pt-[10vh]"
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
        aria-label="统一 AI Copilot 指令面板"
        className="lg-modal lg-animate-sheet-up sm:lg-animate-spotlight relative flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-[26px] rounded-b-none p-4 pb-[max(18px,env(safe-area-inset-bottom))] sm:rounded-[22px] sm:pb-4"
        style={
          loading
            ? {
                boxShadow: `0 0 0 1px ${brand.accentColor}40, 0 22px 54px -14px ${brand.accentColor}38`,
              }
            : undefined
        }
      >
        {/* Ambient Brand Rim Glow Bar while Loading */}
        {loading && (
          <div
            aria-hidden="true"
            className="lg-ai-rim-glow pointer-events-none absolute inset-x-0 top-0 h-[3px]"
            style={
              {
                backgroundImage: brand.glowGradient,
                '--lg-ai-accent': brand.accentColor,
              } as React.CSSProperties
            }
          />
        )}

        <div
          aria-hidden="true"
          className="mx-auto mb-2.5 h-1 w-9 rounded-full bg-black/15 sm:hidden dark:bg-white/20"
        />

        {/* Dynamic Brand Header */}
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-black/[0.08] dark:border-white/[0.12]"
              style={{
                backgroundColor: `${brand.accentColor}18`,
                color: brand.accentColor,
              }}
            >
              <ProviderBrandIcon
                brand={brand.id}
                size={18}
                animated={loading}
              />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="whitespace-nowrap text-sm font-semibold tracking-tight lg-text-primary">
                  AI Copilot
                </span>
                <span
                  className="inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-[10px] font-semibold"
                  style={{
                    backgroundColor: `${brand.accentColor}1A`,
                    color: brand.accentColor,
                  }}
                >
                  {brand.label}
                </span>
                {!replayMode && llmConfig.model.trim() && (
                  <span
                    className="hidden max-w-[160px] truncate rounded-full bg-black/[0.05] px-2 py-0.5 text-[10px] font-medium lg-text-secondary sm:inline-block dark:bg-white/[0.08]"
                    title={llmConfig.model}
                  >
                    {llmConfig.model}
                  </span>
                )}
                {brand.viaRelay && (
                  <span
                    className="inline-flex shrink-0 items-center rounded-full border border-black/[0.08] bg-black/[0.03] px-1.5 py-0.5 text-[10px] font-medium lg-text-muted dark:border-white/[0.12] dark:bg-white/[0.05]"
                    title={
                      brand.relayHost
                        ? `经由 ${brand.relayHost} 中转`
                        : '经由 API 中转'
                    }
                  >
                    中转
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <GlassButton
              variant={historyOpen ? 'secondary' : 'ghost'}
              size="xs"
              icon={<History className="h-3.5 w-3.5" />}
              onClick={() => setHistoryOpen((v) => !v)}
              aria-expanded={historyOpen}
            >
              <span>历史</span>
              {historyEntries.length > 0 && (
                <span className="tabular-nums opacity-75">
                  ({historyEntries.length})
                </span>
              )}
            </GlassButton>
            {hasActiveSession && (
              <GlassButton
                variant="ghost"
                size="xs"
                icon={<RotateCcw className="h-3.5 w-3.5" />}
                onClick={handleResetConversation}
              >
                <span className="hidden sm:inline">重新开始</span>
              </GlassButton>
            )}
            <button
              type="button"
              onClick={() => setPaletteOpen(false)}
              aria-label="关闭指令面板"
              className="lg-btn lg-btn-ghost h-7 w-7 rounded-full p-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Collapsible Lightweight Instruction History Drawer */}
        {historyOpen && (
          <div className="lg-tile mb-3 flex flex-col gap-2 rounded-2xl p-3">
            <div className="flex items-center justify-between gap-2 border-b border-black/[0.06] pb-2 dark:border-white/[0.08]">
              <div className="flex items-center gap-1.5 text-xs font-semibold lg-text-primary">
                <History className="h-3.5 w-3.5 opacity-75" />
                <span>最近指令历史（最多保留 25 条）</span>
              </div>
              {historyEntries.length > 0 && (
                <GlassButton
                  variant="ghost"
                  size="xs"
                  icon={<Trash2 className="h-3 w-3" />}
                  onClick={handleClearHistory}
                >
                  清空历史
                </GlassButton>
              )}
            </div>

            {historyEntries.length === 0 ? (
              <div className="py-5 text-center text-xs lg-text-muted">
                暂无历史指令记录，发起一次解析后将自动保存轻量元数据（不存原图）。
              </div>
            ) : (
              <div className="lg-scroll max-h-[30vh] space-y-1.5 overflow-y-auto pr-1">
                {historyEntries.map((entry) => {
                  const statusMeta = getHistoryStatusMeta(entry);
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => handleSelectHistoryEntry(entry)}
                      className="flex w-full cursor-pointer items-start gap-2.5 rounded-xl border border-transparent bg-black/[0.025] px-2.5 py-2 text-left transition-colors hover:border-[#007AFF]/25 hover:bg-[#007AFF]/[0.06] dark:bg-white/[0.03] dark:hover:bg-[#0A84FF]/[0.1]"
                    >
                      <span className="mt-0.5 shrink-0">
                        <ProviderBrandIcon brand={entry.brandId} size={15} />
                      </span>
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="line-clamp-2 text-xs font-medium leading-snug lg-text-primary">
                          {entry.text}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[10px] lg-text-muted">
                          <GlassBadge variant={statusMeta.variant} size="sm">
                            {statusMeta.label}
                          </GlassBadge>
                          {entry.summary && (
                            <span className="truncate">{entry.summary}</span>
                          )}
                          {entry.hadImage && (
                            <span className="inline-flex items-center gap-0.5 rounded-full bg-black/[0.06] px-1.5 py-0.5 dark:bg-white/[0.08]">
                              <ImageIcon className="h-2.5 w-2.5" />
                              含截图
                            </span>
                          )}
                          <span className="ml-auto shrink-0 tabular-nums opacity-75">
                            {formatHistoryTime(entry.timestamp)}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* Multi-turn Clarification Thread & Gemini-Style Thinking / Pipeline Card */}
        {(conversation.length > 0 || loading || lastThinkingTrace) && (
          <div className="lg-scroll mb-3 max-h-[36vh] space-y-2.5 overflow-y-auto pr-1">
            {conversation.map((turn, idx) =>
              turn.role === 'user' ? (
                <div key={idx} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-br-md bg-[#007AFF] px-3.5 py-2 text-xs leading-relaxed text-white shadow-xs dark:bg-[#0A84FF]">
                    {turn.hasImage && (
                      <div className="mb-1 inline-flex items-center gap-1 rounded-full bg-white/20 px-2 py-0.5 text-[10px] font-medium">
                        <ImageIcon className="h-3 w-3" />
                        <span>已附截图</span>
                      </div>
                    )}
                    <div className="whitespace-pre-wrap">{turn.text}</div>
                  </div>
                </div>
              ) : (
                <div key={idx} className="flex justify-start">
                  <div className="lg-tile max-w-[92%] space-y-2 rounded-2xl rounded-bl-md border border-amber-500/30 px-3.5 py-2.5 text-xs">
                    <div className="flex items-center gap-1.5 font-semibold text-amber-700 dark:text-amber-300">
                      <HelpCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>需要补充以下细节</span>
                    </div>
                    <div className="whitespace-pre-wrap leading-relaxed lg-text-primary">
                      {turn.text}
                    </div>
                  </div>
                </div>
              )
            )}

            {/* Collapsed Thinking Trace Summary (after clarification turn completes) */}
            {!loading && lastThinkingTrace && (
              <div className="lg-tile rounded-2xl px-3 py-2 text-xs">
                <button
                  type="button"
                  onClick={() => setTraceExpanded((v) => !v)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 text-[11px] font-medium lg-text-secondary"
                >
                  <span className="flex items-center gap-1.5">
                    <ProviderBrandIcon
                      brand={lastThinkingTrace.brandId}
                      size={14}
                    />
                    <span>
                      已思考 {lastThinkingTrace.durationSec} · 查看解析过程
                    </span>
                  </span>
                  {traceExpanded ? (
                    <ChevronUp className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  )}
                </button>
                {traceExpanded && (
                  <div className="mt-2 space-y-2 border-t border-black/[0.06] pt-2 text-[11px] dark:border-white/[0.08]">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 lg-text-muted">
                      <span>✓ {lastThinkingTrace.contextLabel}</span>
                      <span>✓ {lastThinkingTrace.brandLabel} 语义解析</span>
                      <span>✓ 本地规则校验</span>
                      {lastThinkingTrace.hadRetry && <span>• 已自动修正重试</span>}
                    </div>
                    {lastThinkingTrace.reasoningText && (
                      <div className="lg-scroll max-h-[120px] overflow-y-auto whitespace-pre-wrap rounded-xl bg-black/[0.03] px-2.5 py-2 text-[11px] leading-relaxed lg-text-secondary dark:bg-white/[0.04]">
                        {lastThinkingTrace.reasoningText}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Partial draft actions preview if AI already understood part of the request */}
            {clarification && clarification.draftActions.length > 0 && (
              <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs">
                <div className="mb-1 font-semibold text-sky-700 dark:text-sky-300">
                  已暂存的明确变更草稿（{clarification.draftActions.length} 项）
                </div>
                <ul className="space-y-0.5 text-[11px] lg-text-secondary">
                  {clarification.draftActions.map((act, idx) => (
                    <li key={idx}>• {act.summary}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* Active Gemini-Style Collapsible Thinking / Pipeline Card */}
            {loading && (
              <div
                className="lg-tile rounded-2xl border px-3.5 py-2.5 text-xs"
                style={{ borderColor: `${brand.accentColor}38` }}
                aria-live="polite"
              >
                <button
                  type="button"
                  onClick={() => setThinkingExpanded((v) => !v)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <ProviderBrandIcon
                      brand={brand.id}
                      size={16}
                      animated
                    />
                    <span className="lg-ai-shimmer truncate font-semibold lg-text-primary">
                      {thinkingHeadline}
                    </span>
                    {hadRetry && (
                      <GlassBadge variant="warning" size="sm">
                        自动重试
                      </GlassBadge>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5 text-[11px] tabular-nums lg-text-muted">
                    <span>{formatElapsedSec(elapsedMs)}</span>
                    {thinkingExpanded ? (
                      <ChevronUp className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronDown className="h-3.5 w-3.5" />
                    )}
                  </div>
                </button>

                {thinkingExpanded && (
                  <div className="mt-2.5 space-y-2 border-t border-black/[0.06] pt-2.5 dark:border-white/[0.08]">
                    {/* Live Streaming Reasoning Preview (if model emits reasoning_content) */}
                    {reasoningStream && (
                      <div
                        ref={reasoningBoxRef}
                        className="lg-scroll max-h-[120px] overflow-y-auto whitespace-pre-wrap rounded-xl bg-black/[0.03] px-2.5 py-2 text-[11px] leading-relaxed lg-text-secondary dark:bg-white/[0.04]"
                      >
                        {reasoningStream}
                      </div>
                    )}

                    {/* Real Deterministic Pipeline Checklist */}
                    <div className="space-y-1.5 text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2 lg-text-primary">
                          {stepContextDone ? (
                            <Check className="h-3.5 w-3.5 text-emerald-500" />
                          ) : (
                            <span
                              className="h-2 w-2 animate-pulse rounded-full motion-reduce:animate-none"
                              style={{ backgroundColor: brand.accentColor }}
                            />
                          )}
                          <span>读取课表与约束上下文</span>
                        </span>
                        {contextLabel && (
                          <span className="truncate text-[10px] lg-text-muted">
                            {contextLabel}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`flex items-center gap-2 ${
                            stepModelActive || stepModelDone
                              ? 'lg-text-primary'
                              : 'lg-text-muted'
                          }`}
                        >
                          {stepModelDone ? (
                            <Check className="h-3.5 w-3.5 text-emerald-500" />
                          ) : stepModelActive ? (
                            <span
                              className="h-2 w-2 animate-pulse rounded-full motion-reduce:animate-none"
                              style={{ backgroundColor: brand.accentColor }}
                            />
                          ) : (
                            <span className="h-1.5 w-1.5 rounded-full bg-current opacity-35" />
                          )}
                          <span>模型语义解析</span>
                        </span>
                        <span className="truncate text-[10px] tabular-nums lg-text-muted">
                          {contentLength > 0
                            ? `已接收 ${contentLength} 字符`
                            : reasoningStream.length > 0
                              ? `推理中 · ${reasoningStream.length} 字符`
                              : replayMode
                                ? '本地回放库'
                                : llmConfig.model || brand.label}
                        </span>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`flex items-center gap-2 ${
                            stepValidateActive
                              ? 'lg-text-primary'
                              : 'lg-text-muted'
                          }`}
                        >
                          {stepValidateActive ? (
                            <span
                              className="h-2 w-2 animate-pulse rounded-full motion-reduce:animate-none"
                              style={{ backgroundColor: brand.accentColor }}
                            />
                          ) : (
                            <span className="h-1.5 w-1.5 rounded-full bg-current opacity-35" />
                          )}
                          <span>本地规则校验</span>
                        </span>
                        <span className="text-[10px] lg-text-muted">
                          {stepValidateActive ? '校验字段与约束…' : '待执行'}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div ref={threadEndRef} />
          </div>
        )}

        {/* Image Attachment Thumbnail Preview */}
        {attachedImage && (
          <div className="lg-tile mb-2.5 flex items-center justify-between gap-3 rounded-2xl p-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <img
                src={attachedImage.dataUrl}
                alt="已上传截图预览"
                className="h-12 w-16 shrink-0 rounded-lg border border-black/10 object-cover dark:border-white/15"
              />
              <div className="min-w-0 text-xs">
                <div className="truncate font-medium lg-text-primary">
                  {attachedImage.name}
                </div>
                <div className="text-[11px] lg-text-muted">
                  已自动压缩：{attachedImage.width}×{attachedImage.height} · 约{' '}
                  {attachedImage.approxKb} KB
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAttachedImage(null)}
              aria-label="移除截图"
              className="lg-btn lg-btn-ghost h-7 w-7 shrink-0 rounded-full p-0 hover:text-rose-600"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Unified Multi-line Input Box + Camera Upload + Submit / Stop */}
        <div className="lg-tile flex flex-col gap-2 rounded-2xl p-2.5">
          <textarea
            ref={textareaRef}
            rows={clarification ? 2 : 3}
            value={inputText}
            onChange={(e) => {
              setInputText(e.target.value);
              if (errorInfo) setErrorInfo(null);
            }}
            onPaste={handlePaste}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing &&
                !loading
              ) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
            placeholder={inputPlaceholder}
            className="lg-scroll max-h-40 min-h-[58px] w-full resize-none bg-transparent px-1.5 py-0.5 text-sm leading-relaxed outline-none lg-text-primary placeholder:opacity-55"
            aria-label="统一 AI 指令输入框"
          />

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-black/[0.06] pt-2 dark:border-white/[0.08]">
            <div className="flex items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                onChange={handleFileChange}
                className="hidden"
                aria-hidden="true"
              />
              <GlassButton
                variant="secondary"
                size="xs"
                disabled={loading}
                loading={imageCompressing}
                icon={<Camera className="h-3.5 w-3.5" />}
                onClick={() => fileInputRef.current?.click()}
              >
                传图/截图
              </GlassButton>
              <span className="hidden text-[11px] lg-text-muted sm:inline">
                自动压缩 ≤1280px · 支持直接粘贴图片
              </span>
            </div>

            <div className="flex items-center gap-2">
              {!loading && !isMobileTouch && (
                <span className="hidden items-center gap-1 text-[11px] lg-text-muted sm:inline-flex">
                  <CornerDownLeft className="h-3 w-3" />
                  <span>回车解析</span>
                </span>
              )}
              {loading ? (
                <GlassButton
                  variant="secondary"
                  size="sm"
                  icon={<Square className="h-3 w-3 fill-current" />}
                  onClick={handleStopGeneration}
                >
                  停止生成
                </GlassButton>
              ) : (
                <GlassButton
                  variant="primary"
                  size="sm"
                  icon={<Send className="h-3.5 w-3.5" />}
                  onClick={() => void handleSubmit()}
                >
                  {clarification ? '补充并继续' : '智能解析'}
                </GlassButton>
              )}
            </div>
          </div>
        </div>

        {/* Error Feedback (Zero store mutation) */}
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
                <div className="leading-relaxed lg-text-secondary">
                  {errorInfo.message}
                </div>
                <div className="text-[11px] lg-text-muted">
                  当前日程数据未被修改，您也可以随时手动编辑或拖拽调整。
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
                  开启离线回放模式
                </GlassButton>
              </div>
            )}
          </div>
        )}

        {/* Starter Prompt Capsules (Fill example text without locking any mode) */}
        {!clarification && !historyOpen && (
          <div className="mt-3 space-y-1.5">
            <div className="text-[11px] lg-text-muted">参考话术：</div>
            <div className="flex flex-wrap items-center gap-1.5">
              {COPILOT_STARTER_CAPSULES.map((capsule) => (
                <button
                  key={capsule.label}
                  type="button"
                  disabled={loading}
                  onClick={() => {
                    setInputText(capsule.prompt);
                    setErrorInfo(null);
                    textareaRef.current?.focus();
                  }}
                  className="lg-tile cursor-pointer rounded-full px-3 py-1 text-[11px] font-medium opacity-90 transition-opacity hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-50 lg-text-secondary"
                >
                  {capsule.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}
