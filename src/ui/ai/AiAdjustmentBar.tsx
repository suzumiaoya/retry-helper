import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  Camera,
  CornerDownLeft,
  HelpCircle,
  Image as ImageIcon,
  RotateCcw,
  Send,
  Sparkles,
  X,
} from 'lucide-react';
import { COPILOT_STARTER_CAPSULES } from '@/core/demo/replayLibrary';
import type { AiConversationTurn, UnifiedAiAction } from '@/core/types';
import { useAppStore } from '@/store/useAppStore';
import {
  GlassBadge,
  GlassButton,
  toast,
} from '@/ui/components/GlassPrimitives';
import { LiquidGlassSurface } from '@/ui/components/LiquidGlassLens';

const MAX_IMAGE_EDGE = 1280;
const JPEG_QUALITY = 0.82;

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

/**
 * Compress an uploaded/pasted image file via HTML Canvas to max edge <= 1280px JPEG.
 */
async function compressImageToJpegDataUrl(file: File): Promise<AttachedImage> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法读取该图片文件，请尝试 PNG/JPG 格式'));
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
}: {
  onApplied?: () => void;
}): React.JSX.Element {
  const replayMode = useAppStore((s) => s.llmConfig.replayMode);
  const updateLlmConfig = useAppStore((s) => s.updateLlmConfig);
  const requestAiAdjustment = useAppStore((s) => s.requestAiAdjustment);
  const setPendingAiPlan = useAppStore((s) => s.setPendingAiPlan);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [inputText, setInputText] = useState('');
  const [loading, setLoading] = useState(false);
  const [attachedImage, setAttachedImage] = useState<AttachedImage | null>(null);
  const [imageCompressing, setImageCompressing] = useState(false);
  const [conversation, setConversation] = useState<AiConversationTurn[]>([]);
  const [clarification, setClarification] =
    useState<ClarificationState | null>(null);
  const [errorInfo, setErrorInfo] = useState<{
    stepLabel: string;
    message: string;
    isConfigError?: boolean;
  } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const threadEndRef = useRef<HTMLDivElement | null>(null);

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
        setPaletteOpen(false);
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
  }, [paletteOpen]);

  // Autofocus input whenever palette opens or clarification arrives
  useEffect(() => {
    if (paletteOpen) {
      const id = window.setTimeout(() => textareaRef.current?.focus(), 25);
      return () => window.clearTimeout(id);
    }
  }, [paletteOpen, clarification]);

  // Auto-scroll conversation thread when turns update
  useEffect(() => {
    if (conversation.length > 0 && threadEndRef.current) {
      threadEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [conversation, clarification]);

  const handleResetConversation = useCallback(() => {
    setConversation([]);
    setClarification(null);
    setErrorInfo(null);
    setAttachedImage(null);
    setInputText('');
    window.setTimeout(() => textareaRef.current?.focus(), 20);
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
          err instanceof Error ? err.message : '图片压缩失败，请重试或直接粘贴文字。',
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
    const query = (overrideText ?? inputText).trim();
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

    setLoading(true);
    setErrorInfo(null);

    try {
      const res = await requestAiAdjustment(effectiveInput, {
        history: conversation.length > 0 ? conversation : undefined,
        imageDataUrl: attachedImage?.dataUrl,
      });

      if (!res.ok) {
        setErrorInfo({
          stepLabel: translateErrorStep(res.step, res.reason),
          message: res.message,
          isConfigError:
            res.step === 'config_check' || res.reason === 'missing_api_key',
        });
        return;
      }

      const plan = res.data;

      // Multi-turn clarification flow: display AI questions & partial draft, keep focus!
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
        setInputText('');
        setAttachedImage(null);
        window.setTimeout(() => textareaRef.current?.focus(), 30);
        return;
      }

      if (!plan.understood || plan.actions.length === 0) {
        setErrorInfo({
          stepLabel: '未能识别明确变更',
          message:
            plan.explanation ||
            '未能识别出明确的结构化变更，当前日程保持不变。',
        });
        return;
      }

      // Ready plan: hand off to PendingPlanModal for grouped checkable atomic confirmation
      setPendingAiPlan({ plan, fromReplay: res.fromReplay });
      setPaletteOpen(false);
      setInputText('');
      setAttachedImage(null);
      setConversation([]);
      setClarification(null);
      setErrorInfo(null);
      onApplied?.();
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
    if (inputText.trim() || attachedImage) {
      void handleSubmit(inputText);
    } else {
      setErrorInfo(null);
    }
  };

  const hasActiveSession =
    conversation.length > 0 || clarification !== null || attachedImage !== null;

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
          aria-label="打开统一 AI Copilot 指令面板"
          className="pointer-events-auto h-[46px] w-[404px] max-w-[calc(100vw-32px)] cursor-pointer"
          contentClassName="justify-between gap-3 px-4"
        >
          <span className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#007AFF] text-white shadow-[0_2px_6px_rgba(0,122,255,0.35)] dark:bg-[#0A84FF]">
              <Sparkles className="h-3.5 w-3.5" />
            </span>
            <span className="truncate text-[13px] font-medium lg-text-primary">
              {clarification
                ? 'AI 等待你的补充回答…'
                : '一句话调课、建任务、贴通知或传截图…'}
            </span>
          </span>

          <span className="flex shrink-0 items-center gap-1.5">
            {clarification && (
              <span className="h-2 w-2 rounded-full bg-amber-500" />
            )}
            <kbd className="rounded-md border border-black/10 bg-black/[0.06] px-1.5 py-0.5 font-sans text-[10px] font-semibold lg-text-secondary dark:border-white/15 dark:bg-white/[0.10]">
              ⌘K
            </kbd>
          </span>
        </LiquidGlassSurface>
      </div>

      {/* iOS 26 Mobile Floating Liquid Glass AI Pill Button */}
      <div className="lg-mobile-ai-fab pointer-events-none fixed z-40 md:hidden">
        <LiquidGlassSurface
          as="button"
          type="button"
          variant="spotlight"
          radius="pill"
          onClick={() => {
            setErrorInfo(null);
            setPaletteOpen(true);
          }}
          aria-label="打开统一 AI Copilot"
          className="pointer-events-auto h-[44px] cursor-pointer"
          contentClassName="gap-2 px-3.5"
        >
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#007AFF] text-white shadow-[0_2px_8px_rgba(0,122,255,0.4)] dark:bg-[#0A84FF]">
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <span className="text-[13px] font-semibold tracking-tight lg-text-primary">
            AI
          </span>
          {clarification && (
            <span className="h-2 w-2 rounded-full bg-amber-500" />
          )}
        </LiquidGlassSurface>
      </div>

      {/* Unified AI Copilot Floating Glass Command Palette */}
      {paletteOpen &&
        typeof document !== 'undefined' &&
        createPortal(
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
              className="lg-modal lg-animate-sheet-up sm:lg-animate-spotlight flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-[26px] rounded-b-none p-4 pb-[max(18px,env(safe-area-inset-bottom))] sm:rounded-[22px] sm:pb-4"
            >
              <div
                aria-hidden="true"
                className="mx-auto mb-2.5 h-1 w-9 rounded-full bg-black/15 sm:hidden dark:bg-white/20"
              />

              {/* Unified Header (No mode switch!) */}
              <div className="mb-3 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#007AFF] text-white shadow-[0_2px_8px_rgba(0,122,255,0.35)] dark:bg-[#0A84FF]">
                    <Sparkles className="h-3.5 w-3.5" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold tracking-tight lg-text-primary">
                        AI Copilot
                      </span>
                      <GlassBadge variant="info" size="sm">
                        一框多意图
                      </GlassBadge>
                      {replayMode && (
                        <GlassBadge variant="purple" size="sm" dot>
                          离线回放
                        </GlassBadge>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {hasActiveSession && (
                    <GlassButton
                      variant="ghost"
                      size="xs"
                      icon={<RotateCcw className="h-3.5 w-3.5" />}
                      onClick={handleResetConversation}
                    >
                      清空对话重新开始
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

              {/* Multi-turn Clarification Thread */}
              {conversation.length > 0 && (
                <div className="lg-scroll mb-3 max-h-[34vh] space-y-2.5 overflow-y-auto pr-1">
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

                  {/* Partial draft actions preview if AI already understood part of the request */}
                  {clarification && clarification.draftActions.length > 0 && (
                    <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-xs">
                      <div className="mb-1 font-semibold text-sky-700 dark:text-sky-300">
                        已暂存的明确变更草稿（{clarification.draftActions.length}{' '}
                        项）
                      </div>
                      <ul className="space-y-0.5 text-[11px] lg-text-secondary">
                        {clarification.draftActions.map((act, idx) => (
                          <li key={idx}>• {act.summary}</li>
                        ))}
                      </ul>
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
                        已自动压缩：{attachedImage.width}×{attachedImage.height} ·
                        约 {attachedImage.approxKb} KB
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

              {/* Unified Multi-line Input Box + Camera Upload + Submit */}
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
                  placeholder={
                    clarification
                      ? '直接一句补充回答以上问题，回车继续解析…'
                      : '直接输入任意需求、粘贴整段班群/教务通知，或按 Ctrl+V 粘贴截图…\n（Enter 解析 · Shift+Enter 换行）'
                  }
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
                    <span className="hidden items-center gap-1 text-[11px] lg-text-muted sm:inline-flex">
                      <CornerDownLeft className="h-3 w-3" />
                      <span>回车解析</span>
                    </span>
                    <GlassButton
                      variant="primary"
                      size="sm"
                      loading={loading}
                      icon={<Send className="h-3.5 w-3.5" />}
                      onClick={() => void handleSubmit()}
                    >
                      {clarification ? '补充并继续' : '智能解析'}
                    </GlassButton>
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
              {!clarification && (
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
                        className="lg-tile cursor-pointer rounded-full px-3 py-1 text-[11px] font-medium opacity-90 transition-opacity hover:opacity-100 lg-text-secondary"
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
        )}
    </>
  );
}
