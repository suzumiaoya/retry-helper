import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import {
  formatBytes,
  installDesktopUpdate,
  openExternalUrl,
  type AppUpdateInfo,
  type UpdateDownloadProgress,
} from '@/services/updater';
import { useAppStore } from '@/store/useAppStore';
import {
  GlassBadge,
  GlassButton,
  GlassModal,
  toast,
} from '@/ui/components/GlassPrimitives';

export interface UpdatePromptModalProps {
  update: AppUpdateInfo | null;
  onClose: () => void;
}

export function UpdatePromptModal({
  update,
  onClose,
}: UpdatePromptModalProps): React.JSX.Element | null {
  const uiPreferences = useAppStore((s) => s.uiPreferences);
  const setUiPreferences = useAppStore((s) => s.setUiPreferences);

  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<UpdateDownloadProgress | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);

  if (!update) return null;

  const autoCheckDisabled = uiPreferences.autoCheckUpdates === false;
  const isAndroid = update.platform?.toLowerCase() === 'android';

  const handleToggleDisableAutoCheck = (disable: boolean) => {
    setUiPreferences({ autoCheckUpdates: !disable });
  };

  const handleSkipVersion = () => {
    setUiPreferences({ skippedUpdateVersion: update.latestVersion });
    toast.info(`已跳过 v${update.latestVersion} 提醒，后续版本仍会提示`);
    onClose();
  };

  const handleAutoInstall = async () => {
    if (!update.canAutoInstall) return;
    setInstalling(true);
    setInstallError(null);
    setProgress({
      phase: 'started',
      downloadedBytes: 0,
      totalBytes: null,
      percent: 0,
    });

    const result = await installDesktopUpdate(update, (p) => {
      setProgress(p);
    });

    if (!result.ok) {
      setInstalling(false);
      setInstallError(result.error);
      toast.error(result.error, '自动更新失败', 5000);
    }
  };

  const handleExternalDownload = async () => {
    const targetUrl = update.downloadUrl || update.releaseUrl;
    await openExternalUrl(targetUrl);
    toast.info(
      isAndroid
        ? '已打开新版 APK 下载链接，下载完成后直接覆盖安装即可保留本地数据'
        : '已在浏览器中打开新版安装包下载链接',
    );
  };

  const publishedDateLabel = update.publishedAt
    ? update.publishedAt.slice(0, 10)
    : null;

  return (
    <GlassModal
      open={Boolean(update)}
      onClose={installing ? () => {} : onClose}
      size="md"
      title={`发现新版本 v${update.latestVersion}`}
      subtitle={`当前版本 v${update.currentVersion}${
        publishedDateLabel ? ` · 发布于 ${publishedDateLabel}` : ''
      }`}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <GlassButton
              variant="ghost"
              size="sm"
              disabled={installing}
              onClick={handleSkipVersion}
            >
              跳过此版本
            </GlassButton>
            <GlassButton
              variant="secondary"
              size="sm"
              disabled={installing}
              onClick={onClose}
            >
              稍后提醒
            </GlassButton>
          </div>
          <div className="flex items-center gap-2">
            {update.canAutoInstall ? (
              <>
                <GlassButton
                  variant="ghost"
                  size="sm"
                  disabled={installing}
                  icon={<ExternalLink className="h-3.5 w-3.5" />}
                  onClick={() => void openExternalUrl(update.releaseUrl)}
                >
                  发布页
                </GlassButton>
                <GlassButton
                  variant="primary"
                  size="sm"
                  loading={installing}
                  icon={<Download className="h-4 w-4" />}
                  onClick={() => void handleAutoInstall()}
                >
                  {installing ? '正在更新…' : '立即下载并更新'}
                </GlassButton>
              </>
            ) : (
              <>
                <GlassButton
                  variant="ghost"
                  size="sm"
                  icon={<ExternalLink className="h-3.5 w-3.5" />}
                  onClick={() => void openExternalUrl(update.releaseUrl)}
                >
                  查看发布页
                </GlassButton>
                <GlassButton
                  variant="primary"
                  size="sm"
                  icon={<Download className="h-4 w-4" />}
                  onClick={() => void handleExternalDownload()}
                >
                  {isAndroid ? '下载新版 APK' : '下载新版安装包'}
                </GlassButton>
              </>
            )}
          </div>
        </div>
      }
    >
      <div className="space-y-3.5">
        {/* Version delta & security verification badge */}
        <div className="lg-tile flex flex-wrap items-center justify-between gap-2 rounded-2xl px-3.5 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 text-[#007AFF] dark:text-[#0A84FF]" />
            <span className="font-semibold tabular-nums lg-text-primary">
              v{update.currentVersion} → v{update.latestVersion}
            </span>
          </div>
          {update.canAutoInstall ? (
            <GlassBadge variant="success">
              <span className="inline-flex items-center gap-1">
                <ShieldCheck className="h-3 w-3" />
                Ed25519 签名校验 · 自动安装
              </span>
            </GlassBadge>
          ) : (
            <GlassBadge variant="info">
              {update.assetName
                ? `${update.assetName}${
                    update.assetSize ? ` (${formatBytes(update.assetSize)})` : ''
                  }`
                : 'GitHub Releases 官方包'}
            </GlassBadge>
          )}
        </div>

        {/* Release Notes */}
        <div className="space-y-1.5">
          <div className="text-[11.5px] font-semibold lg-text-secondary">
            更新内容
          </div>
          <div className="lg-tile lg-scroll max-h-48 overflow-y-auto whitespace-pre-wrap rounded-2xl px-3.5 py-3 text-xs leading-relaxed lg-text-primary">
            {update.releaseNotes?.trim() ||
              '包含最新功能升级、交互细节改进与性能优化。'}
          </div>
        </div>

        {/* Live Download Progress (Desktop Auto-Install) */}
        {installing && progress && (
          <div className="lg-tile space-y-2 rounded-2xl border border-[#007AFF]/25 px-3.5 py-3 text-xs dark:border-[#0A84FF]/30">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium lg-text-primary">
                {progress.phase === 'finished' ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin text-[#007AFF] dark:text-[#0A84FF]" />
                )}
                <span>
                  {progress.phase === 'finished'
                    ? '校验签名并安装完成，即将自动重启…'
                    : progress.phase === 'downloading'
                      ? '正在下载更新包…'
                      : '正在连接更新服务器…'}
                </span>
              </span>
              <span className="font-mono text-[11px] tabular-nums lg-text-secondary">
                {progress.percent != null ? `${progress.percent}%` : ''}
                {progress.downloadedBytes > 0
                  ? ` · ${formatBytes(progress.downloadedBytes)}${
                      progress.totalBytes
                        ? ` / ${formatBytes(progress.totalBytes)}`
                        : ''
                    }`
                  : ''}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-black/[0.07] dark:bg-white/[0.12]">
              <div
                className="h-full rounded-full bg-[#007AFF] transition-all duration-200 dark:bg-[#0A84FF]"
                style={{
                  width: `${
                    progress.phase === 'finished'
                      ? 100
                      : Math.max(6, progress.percent ?? 12)
                  }%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Error fallback notice */}
        {installError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-2xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300"
          >
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1 space-y-1">
              <div className="font-semibold">自动安装未能完成</div>
              <div className="leading-relaxed opacity-90">{installError}</div>
              <div>可点击「发布页」手动下载对应安装包直接覆盖升级。</div>
            </div>
          </div>
        )}

        {/* Opt-out checkbox for startup silent update checks */}
        <label className="flex cursor-pointer items-center gap-2 rounded-xl px-1 py-0.5 text-xs lg-text-secondary">
          <input
            type="checkbox"
            disabled={installing}
            checked={autoCheckDisabled}
            onChange={(e) => handleToggleDisableAutoCheck(e.target.checked)}
          />
          <span>关闭启动时自动检查更新（之后仍可在「设置」中手动检查）</span>
        </label>
      </div>
    </GlassModal>
  );
}
