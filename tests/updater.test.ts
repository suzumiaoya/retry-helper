import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { check } from '@tauri-apps/plugin-updater';
import { relaunch } from '@tauri-apps/plugin-process';
import {
  checkForAppUpdate,
  compareSemver,
  formatBytes,
  GITHUB_RELEASES_LATEST_URL,
  installDesktopUpdate,
  openExternalUrl,
  type AppUpdateInfo,
  type UpdateDownloadProgress,
} from '../src/services/updater';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-updater', () => ({
  check: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-process', () => ({
  relaunch: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedCheck = vi.mocked(check);
const mockedRelaunch = vi.mocked(relaunch);

describe('Updater service (src/services/updater.ts)', () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    mockedCheck.mockReset();
    mockedRelaunch.mockReset();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('compareSemver', () => {
    it('compares major, minor, and patch numerically', () => {
      expect(compareSemver('1.1.1', '1.2.0')).toBe(-1);
      expect(compareSemver('1.2.0', '1.1.1')).toBe(1);
      expect(compareSemver('1.2.0', '1.2.0')).toBe(0);
      expect(compareSemver('1.2.0', '1.10.0')).toBe(-1);
      expect(compareSemver('1.9.9', '2.0.0')).toBe(-1);
      expect(compareSemver('1.2', '1.2.0')).toBe(0);
    });

    it('strips leading v/V prefixes and build metadata', () => {
      expect(compareSemver('v1.2.0', '1.2.0')).toBe(0);
      expect(compareSemver('V1.2.1', 'v1.2.0')).toBe(1);
      expect(compareSemver('1.2.0+build.1', '1.2.0+build.99')).toBe(0);
    });

    it('orders prerelease suffixes per SemVer 2.0.0', () => {
      expect(compareSemver('1.2.0-beta.1', '1.2.0')).toBe(-1);
      expect(compareSemver('1.2.0', '1.2.0-rc.1')).toBe(1);
      expect(compareSemver('1.2.0-alpha.1', '1.2.0-beta.1')).toBe(-1);
      expect(compareSemver('1.2.0-beta.2', '1.2.0-beta.10')).toBe(-1);
      expect(compareSemver('1.2.0-alpha', '1.2.0-alpha.1')).toBe(-1);
      expect(compareSemver('1.2.0-1', '1.2.0-alpha')).toBe(-1);
    });
  });

  describe('formatBytes', () => {
    it('formats byte values cleanly and handles empty/invalid inputs', () => {
      expect(formatBytes(null)).toBe('');
      expect(formatBytes(undefined)).toBe('');
      expect(formatBytes(-1)).toBe('');
      expect(formatBytes(Number.NaN)).toBe('');
      expect(formatBytes(0)).toBe('0 B');
      expect(formatBytes(512)).toBe('512 B');
      expect(formatBytes(1024)).toBe('1.0 KB');
      expect(formatBytes(1536)).toBe('1.5 KB');
      expect(formatBytes(12.5 * 1024 * 1024)).toBe('12.5 MB');
      expect(formatBytes(1.25 * 1024 * 1024 * 1024)).toBe('1.25 GB');
    });
  });

  describe('checkForAppUpdate', () => {
    it('degrades safely in Web browser mode without calling native APIs', async () => {
      vi.stubGlobal('window', {});

      const outcome = await checkForAppUpdate();
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.unsupported).toBe(true);
        expect(outcome.error).toContain('网页版');
      }
      expect(mockedInvoke).not.toHaveBeenCalled();
      expect(mockedCheck).not.toHaveBeenCalled();
    });

    it('uses tauri-plugin-updater on desktop when an update is available', async () => {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

      mockedInvoke.mockResolvedValueOnce({
        platform: 'windows',
        arch: 'x86_64',
        appVersion: '1.1.1',
        dataDir: 'C:\\data',
        storageDir: 'C:\\data\\storage',
        backupsDir: 'C:\\data\\backups',
        llmProxyEnabled: true,
      });

      const downloadAndInstall = vi.fn().mockResolvedValue(undefined);
      mockedCheck.mockResolvedValueOnce({
        available: true,
        currentVersion: '1.1.1',
        version: 'v1.2.0',
        body: '新增应用内自动更新与 AI 体验升级',
        date: '2026-12-30T18:00:00Z',
        rawJson: {},
        downloadAndInstall,
      } as unknown as Awaited<ReturnType<typeof check>>);

      const outcome = await checkForAppUpdate();
      expect(mockedCheck).toHaveBeenCalledWith({ timeout: 12_000 });
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.info.channel).toBe('tauri-updater');
        expect(outcome.info.canAutoInstall).toBe(true);
        expect(outcome.info.hasUpdate).toBe(true);
        expect(outcome.info.currentVersion).toBe('1.1.1');
        expect(outcome.info.latestVersion).toBe('1.2.0');
        expect(outcome.info.releaseUrl).toBe(GITHUB_RELEASES_LATEST_URL);
        expect(outcome.info.nativeHandle).toBeDefined();
      }
    });

    it('returns up-to-date result on desktop when tauri-plugin-updater returns null', async () => {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

      mockedInvoke.mockResolvedValueOnce({
        platform: 'macos',
        arch: 'aarch64',
        appVersion: '1.2.0',
        dataDir: '/data',
        storageDir: '/data/storage',
        backupsDir: '/data/backups',
        llmProxyEnabled: true,
      });
      mockedCheck.mockResolvedValueOnce(null);

      const outcome = await checkForAppUpdate();
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.info.hasUpdate).toBe(false);
        expect(outcome.info.canAutoInstall).toBe(false);
        expect(outcome.info.channel).toBe('tauri-updater');
        expect(outcome.info.currentVersion).toBe('1.2.0');
        expect(outcome.info.latestVersion).toBe('1.2.0');
      }
    });

    it('falls back to check_github_release on desktop when tauri-plugin-updater throws', async () => {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

      mockedInvoke
        .mockResolvedValueOnce({
          platform: 'linux',
          arch: 'x86_64',
          appVersion: '1.1.1',
          dataDir: '/data',
          storageDir: '/data/storage',
          backupsDir: '/data/backups',
          llmProxyEnabled: true,
        })
        .mockResolvedValueOnce({
          currentVersion: '1.1.1',
          latestVersion: '1.2.0',
          hasUpdate: true,
          releaseUrl: 'https://github.com/suzumiaoya/retry-helper/releases/tag/v1.2.0',
          releaseNotes: 'Linux fallback notes',
          publishedAt: '2026-12-30T18:00:00Z',
          downloadUrl:
            'https://github.com/suzumiaoya/retry-helper/releases/download/v1.2.0/SmartSchedule_1.2.0_amd64.AppImage',
          assetName: 'SmartSchedule_1.2.0_amd64.AppImage',
          assetSize: 42_000_000,
          platform: 'linux',
          arch: 'x86_64',
        });

      mockedCheck.mockRejectedValueOnce(new Error('404 latest.json not found'));

      const outcome = await checkForAppUpdate();
      expect(mockedCheck).toHaveBeenCalledTimes(1);
      expect(mockedInvoke).toHaveBeenCalledWith('check_github_release');
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.info.channel).toBe('github-release');
        expect(outcome.info.canAutoInstall).toBe(false);
        expect(outcome.info.hasUpdate).toBe(true);
        expect(outcome.info.assetName).toBe('SmartSchedule_1.2.0_amd64.AppImage');
        expect(outcome.info.assetSize).toBe(42_000_000);
      }
    });

    it('uses check_github_release directly on Android without calling plugin-updater', async () => {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

      mockedInvoke
        .mockResolvedValueOnce({
          platform: 'android',
          arch: 'aarch64',
          appVersion: '1.1.1',
          dataDir: '/data/user/0/com.smartschedule.app/files',
          storageDir: '/data/user/0/com.smartschedule.app/files/storage',
          backupsDir: '/data/user/0/com.smartschedule.app/files/backups',
          llmProxyEnabled: true,
        })
        .mockResolvedValueOnce({
          currentVersion: '1.1.1',
          latestVersion: '1.2.0',
          hasUpdate: true,
          releaseUrl: 'https://github.com/suzumiaoya/retry-helper/releases/tag/v1.2.0',
          releaseNotes: 'Android APK update',
          publishedAt: '2026-12-30T18:00:00Z',
          downloadUrl:
            'https://github.com/suzumiaoya/retry-helper/releases/download/v1.2.0/SmartSchedule-android-arm64-v1.2.0.apk',
          assetName: 'SmartSchedule-android-arm64-v1.2.0.apk',
          assetSize: 18_500_000,
          platform: 'android',
          arch: 'aarch64',
        });

      const outcome = await checkForAppUpdate();
      expect(mockedCheck).not.toHaveBeenCalled();
      expect(mockedInvoke).toHaveBeenCalledWith('check_github_release');
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.info.channel).toBe('github-release');
        expect(outcome.info.canAutoInstall).toBe(false);
        expect(outcome.info.hasUpdate).toBe(true);
        expect(outcome.info.assetName).toBe('SmartSchedule-android-arm64-v1.2.0.apk');
      }
    });

    it('returns an error outcome when GitHub Release check fails', async () => {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

      mockedInvoke
        .mockResolvedValueOnce({
          platform: 'android',
          arch: 'aarch64',
          appVersion: '1.1.1',
          dataDir: '/data',
          storageDir: '/data/storage',
          backupsDir: '/data/backups',
          llmProxyEnabled: true,
        })
        .mockRejectedValueOnce('network timeout');

      const outcome = await checkForAppUpdate();
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toContain('network timeout');
      }
    });
  });

  describe('installDesktopUpdate', () => {
    it('fails cleanly when update cannot be auto-installed', async () => {
      const info: AppUpdateInfo = {
        currentVersion: '1.1.1',
        latestVersion: '1.2.0',
        hasUpdate: true,
        channel: 'github-release',
        canAutoInstall: false,
        releaseNotes: '',
        releaseUrl: GITHUB_RELEASES_LATEST_URL,
      };

      const res = await installDesktopUpdate(info);
      expect(res.ok).toBe(false);
      expect(mockedRelaunch).not.toHaveBeenCalled();
    });

    it('tracks download progress events and relaunches on completion', async () => {
      mockedRelaunch.mockResolvedValueOnce(undefined);
      const events: UpdateDownloadProgress[] = [];

      const info: AppUpdateInfo = {
        currentVersion: '1.1.1',
        latestVersion: '1.2.0',
        hasUpdate: true,
        channel: 'tauri-updater',
        canAutoInstall: true,
        releaseNotes: '',
        releaseUrl: GITHUB_RELEASES_LATEST_URL,
        nativeHandle: {
          downloadAndInstall: vi.fn(async (cb?: (ev: unknown) => void) => {
            cb?.({ event: 'Started', data: { contentLength: 1000 } });
            cb?.({ event: 'Progress', data: { chunkLength: 400 } });
            cb?.({ event: 'Progress', data: { chunkLength: 600 } });
            cb?.({ event: 'Finished' });
          }),
        },
      };

      const res = await installDesktopUpdate(info, (p) => events.push({ ...p }));
      expect(res).toEqual({ ok: true });
      expect(mockedRelaunch).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        { phase: 'started', downloadedBytes: 0, totalBytes: null, percent: 0 },
        { phase: 'downloading', downloadedBytes: 0, totalBytes: 1000, percent: 0 },
        { phase: 'downloading', downloadedBytes: 400, totalBytes: 1000, percent: 40 },
        { phase: 'downloading', downloadedBytes: 1000, totalBytes: 1000, percent: 100 },
        { phase: 'finished', downloadedBytes: 1000, totalBytes: 1000, percent: 100 },
      ]);
    });

    it('returns an error when downloadAndInstall rejects', async () => {
      const info: AppUpdateInfo = {
        currentVersion: '1.1.1',
        latestVersion: '1.2.0',
        hasUpdate: true,
        channel: 'tauri-updater',
        canAutoInstall: true,
        releaseNotes: '',
        releaseUrl: GITHUB_RELEASES_LATEST_URL,
        nativeHandle: {
          downloadAndInstall: vi.fn().mockRejectedValue(new Error('signature mismatch')),
        },
      };

      const res = await installDesktopUpdate(info);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error).toContain('signature mismatch');
      }
      expect(mockedRelaunch).not.toHaveBeenCalled();
    });
  });

  describe('openExternalUrl', () => {
    it('uses native invoke on Tauri desktop', async () => {
      const openSpy = vi.fn();
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, open: openSpy });
      mockedInvoke.mockResolvedValueOnce(undefined);

      await openExternalUrl('https://github.com/suzumiaoya/retry-helper/releases');
      expect(mockedInvoke).toHaveBeenCalledWith('open_external_url', {
        url: 'https://github.com/suzumiaoya/retry-helper/releases',
      });
      expect(openSpy).not.toHaveBeenCalled();
    });

    it('falls back to window.open when native open_external_url fails (e.g. Android)', async () => {
      const openSpy = vi.fn();
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {}, open: openSpy });
      mockedInvoke.mockRejectedValueOnce('mobile unsupported');

      await openExternalUrl('https://github.com/suzumiaoya/retry-helper/releases');
      expect(mockedInvoke).toHaveBeenCalledWith('open_external_url', {
        url: 'https://github.com/suzumiaoya/retry-helper/releases',
      });
      expect(openSpy).toHaveBeenCalledWith(
        'https://github.com/suzumiaoya/retry-helper/releases',
        '_blank',
        'noopener,noreferrer',
      );
    });

    it('uses window.open directly in Web mode and ignores non-HTTP URLs', async () => {
      const openSpy = vi.fn();
      vi.stubGlobal('window', { open: openSpy });

      await openExternalUrl('javascript:alert(1)');
      await openExternalUrl('file:///etc/passwd');
      expect(openSpy).not.toHaveBeenCalled();
      expect(mockedInvoke).not.toHaveBeenCalled();

      await openExternalUrl('https://github.com/suzumiaoya/retry-helper');
      expect(openSpy).toHaveBeenCalledWith(
        'https://github.com/suzumiaoya/retry-helper',
        '_blank',
        'noopener,noreferrer',
      );
    });
  });
});
