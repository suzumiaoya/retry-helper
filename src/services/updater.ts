/**
 * Cross-platform application update service.
 * - Desktop (Windows / macOS / Linux): prefers Tauri v2 `tauri-plugin-updater`
 *   in-app signed download & install, with graceful fallback to GitHub Releases API.
 * - Android / Mobile: checks GitHub Releases API natively via Rust and opens
 *   the matched APK / release page in the system browser.
 * - Web browser: degrades safely without throwing.
 */

import { invoke } from '@tauri-apps/api/core';
import { getDesktopInfo } from './desktop';
import { isTauriRuntime } from './storage';

export const GITHUB_RELEASES_LATEST_URL =
  'https://github.com/suzumiaoya/retry-helper/releases/latest';

export interface UpdateDownloadProgress {
  phase: 'started' | 'downloading' | 'finished';
  downloadedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

export interface AppUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  channel: 'tauri-updater' | 'github-release';
  canAutoInstall: boolean;
  releaseNotes: string;
  publishedAt?: string | null;
  releaseUrl: string;
  downloadUrl?: string | null;
  assetName?: string | null;
  assetSize?: number | null;
  platform?: string;
  /** Opaque handle for desktop tauri-plugin-updater */
  nativeHandle?: {
    downloadAndInstall: (cb?: (event: unknown) => void) => Promise<void>;
    close?: () => Promise<void>;
  };
}

export type UpdateCheckOutcome =
  | { ok: true; info: AppUpdateInfo }
  | { ok: false; unsupported?: boolean; error: string };

interface NativeGitHubReleaseResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  releaseNotes: string;
  publishedAt?: string | null;
  downloadUrl?: string | null;
  assetName?: string | null;
  assetSize?: number | null;
  platform?: string;
  arch?: string;
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

function stripVersionPrefix(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/^[vV]/, '');
  const withoutBuild = stripped.split('+')[0] ?? stripped;
  return withoutBuild.trim();
}

function parseSemver(raw: string): {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
} {
  const normalized = stripVersionPrefix(raw);
  const dashIndex = normalized.indexOf('-');
  const corePart = dashIndex >= 0 ? normalized.slice(0, dashIndex) : normalized;
  const prePart = dashIndex >= 0 ? normalized.slice(dashIndex + 1).trim() : '';

  const nums = corePart.split('.').map((segment) => {
    const match = /^\d+/.exec(segment.trim());
    return match ? Number.parseInt(match[0], 10) : 0;
  });

  return {
    major: nums[0] ?? 0,
    minor: nums[1] ?? 0,
    patch: nums[2] ?? 0,
    prerelease: prePart.length > 0 ? prePart.split('.') : null,
  };
}

/**
 * Compares two SemVer version strings (`current` vs `latest`).
 * Returns `-1` if `current < latest`, `0` if equal, or `1` if `current > latest`.
 */
export function compareSemver(current: string, latest: string): number {
  const a = parseSemver(current);
  const b = parseSemver(latest);

  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;

  if (a.prerelease === null && b.prerelease === null) return 0;
  if (a.prerelease === null) return 1;
  if (b.prerelease === null) return -1;

  const len = Math.min(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i];
    const bi = b.prerelease[i];
    if (ai === bi) continue;

    const aNumeric = /^\d+$/.test(ai);
    const bNumeric = /^\d+$/.test(bi);

    if (aNumeric && bNumeric) {
      const an = Number.parseInt(ai, 10);
      const bn = Number.parseInt(bi, 10);
      if (an !== bn) return an < bn ? -1 : 1;
    } else if (aNumeric !== bNumeric) {
      return aNumeric ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }

  if (a.prerelease.length !== b.prerelease.length) {
    return a.prerelease.length < b.prerelease.length ? -1 : 1;
  }
  return 0;
}

/**
 * Formats a byte size into a compact human-readable string (e.g. `12.4 MB`).
 * Returns an empty string for `null`, `undefined`, `NaN`, or negative inputs.
 */
export function formatBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes === 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${Math.round(bytes)} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function checkViaGitHubRelease(
  fallbackPlatform?: string,
): Promise<UpdateCheckOutcome> {
  try {
    const result = await invoke<NativeGitHubReleaseResult>('check_github_release');
    const currentVersion = stripVersionPrefix(result.currentVersion);
    const latestVersion = stripVersionPrefix(result.latestVersion);
    const hasUpdate =
      typeof result.hasUpdate === 'boolean'
        ? result.hasUpdate
        : compareSemver(currentVersion, latestVersion) < 0;

    return {
      ok: true,
      info: {
        currentVersion,
        latestVersion,
        hasUpdate,
        channel: 'github-release',
        canAutoInstall: false,
        releaseNotes: result.releaseNotes?.trim() ?? '',
        publishedAt: result.publishedAt ?? null,
        releaseUrl: result.releaseUrl || GITHUB_RELEASES_LATEST_URL,
        downloadUrl: result.downloadUrl ?? null,
        assetName: result.assetName ?? null,
        assetSize: result.assetSize ?? null,
        platform: result.platform || fallbackPlatform,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: `检查更新失败：${formatErrorMessage(err)}`,
    };
  }
}

/**
 * Checks whether a newer version of SmartSchedule is available.
 */
export async function checkForAppUpdate(): Promise<UpdateCheckOutcome> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      unsupported: true,
      error: '当前为网页版，刷新页面即可获取最新版本',
    };
  }

  const desktopInfo = await getDesktopInfo();
  const platform = desktopInfo?.platform?.trim().toLowerCase() ?? '';
  const isDesktop =
    platform === 'windows' || platform === 'macos' || platform === 'linux';

  if (isDesktop) {
    try {
      const { check } = await import('@tauri-apps/plugin-updater');
      const update = await check({ timeout: 12_000 });

      if (update) {
        const currentVersion = stripVersionPrefix(
          update.currentVersion || desktopInfo?.appVersion || '0.0.0',
        );
        const latestVersion = stripVersionPrefix(update.version);

        return {
          ok: true,
          info: {
            currentVersion,
            latestVersion,
            hasUpdate: true,
            channel: 'tauri-updater',
            canAutoInstall: true,
            releaseNotes: update.body?.trim() ?? '',
            publishedAt: update.date ?? null,
            releaseUrl: GITHUB_RELEASES_LATEST_URL,
            downloadUrl: null,
            assetName: null,
            assetSize: null,
            platform,
            nativeHandle: update as unknown as AppUpdateInfo['nativeHandle'],
          },
        };
      }

      const currentVersion = stripVersionPrefix(desktopInfo?.appVersion || '0.0.0');
      return {
        ok: true,
        info: {
          currentVersion,
          latestVersion: currentVersion,
          hasUpdate: false,
          channel: 'tauri-updater',
          canAutoInstall: false,
          releaseNotes: '',
          publishedAt: null,
          releaseUrl: GITHUB_RELEASES_LATEST_URL,
          downloadUrl: null,
          assetName: null,
          assetSize: null,
          platform,
        },
      };
    } catch {
      // Fall back to GitHub Releases API (e.g., older release without latest.json,
      // unsupported packaging format like Linux .deb, or updater manifest mismatch).
      return checkViaGitHubRelease(platform);
    }
  }

  return checkViaGitHubRelease(platform || undefined);
}

/**
 * Downloads, verifies, installs a desktop Tauri update, and relaunches the app.
 */
export async function installDesktopUpdate(
  info: AppUpdateInfo,
  onProgress?: (progress: UpdateDownloadProgress) => void,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!info.canAutoInstall || !info.nativeHandle?.downloadAndInstall) {
    return {
      ok: false,
      error: '当前版本更新不支持应用内自动安装，请前往发布页手动下载安装包',
    };
  }

  let downloadedBytes = 0;
  let totalBytes: number | null = null;
  let finishedEmitted = false;

  onProgress?.({
    phase: 'started',
    downloadedBytes: 0,
    totalBytes: null,
    percent: 0,
  });

  try {
    await info.nativeHandle.downloadAndInstall((rawEvent: unknown) => {
      if (!rawEvent || typeof rawEvent !== 'object') {
        return;
      }

      const eventObj = rawEvent as {
        event?: string;
        data?: { contentLength?: number; chunkLength?: number };
      };

      if (eventObj.event === 'Started') {
        const contentLength = eventObj.data?.contentLength;
        totalBytes =
          typeof contentLength === 'number' &&
          Number.isFinite(contentLength) &&
          contentLength > 0
            ? contentLength
            : null;
        downloadedBytes = 0;
        onProgress?.({
          phase: 'downloading',
          downloadedBytes: 0,
          totalBytes,
          percent: totalBytes ? 0 : null,
        });
      } else if (eventObj.event === 'Progress') {
        const chunk = eventObj.data?.chunkLength;
        if (typeof chunk === 'number' && Number.isFinite(chunk) && chunk > 0) {
          downloadedBytes += chunk;
        }
        const percent =
          totalBytes && totalBytes > 0
            ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
            : null;
        onProgress?.({
          phase: 'downloading',
          downloadedBytes,
          totalBytes,
          percent,
        });
      } else if (eventObj.event === 'Finished') {
        finishedEmitted = true;
        onProgress?.({
          phase: 'finished',
          downloadedBytes,
          totalBytes,
          percent: 100,
        });
      }
    });

    if (!finishedEmitted) {
      onProgress?.({
        phase: 'finished',
        downloadedBytes,
        totalBytes,
        percent: 100,
      });
    }

    const { relaunch } = await import('@tauri-apps/plugin-process');
    await relaunch();
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: `下载或安装更新失败：${formatErrorMessage(err)}`,
    };
  }
}

/**
 * Opens an external HTTP(S) URL using the native OS launcher on Tauri desktop,
 * falling back cleanly to `window.open` on mobile and Web browsers.
 */
export async function openExternalUrl(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return;
  }

  if (isTauriRuntime()) {
    try {
      await invoke('open_external_url', { url: trimmed });
      return;
    } catch {
      // Mobile or restricted desktop environment: fall through to window.open
    }
  }

  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(trimmed, '_blank', 'noopener,noreferrer');
  }
}
