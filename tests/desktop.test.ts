import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  getDesktopInfo,
  getPlatformDisplayName,
  openDesktopDataDir,
  saveDesktopBackupSnapshot,
  type DesktopRuntimeInfo,
} from '../src/services/desktop';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

describe('Desktop native service (src/services/desktop.ts)', () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('formats platform display names across desktop and mobile OSes', () => {
    expect(getPlatformDisplayName('windows')).toBe('Windows');
    expect(getPlatformDisplayName('macos')).toBe('macOS');
    expect(getPlatformDisplayName('linux')).toBe('Linux');
    expect(getPlatformDisplayName('android')).toBe('Android');
    expect(getPlatformDisplayName('ios')).toBe('iOS');
    expect(getPlatformDisplayName('  MACOS ')).toBe('macOS');
    expect(getPlatformDisplayName('')).toBe('Web 浏览器');
    expect(getPlatformDisplayName('freebsd')).toBe('freebsd');
  });

  it('degrades safely in Web browser mode without throwing or calling invoke', async () => {
    vi.stubGlobal('window', {});

    const info = await getDesktopInfo();
    expect(info).toBeNull();

    const openRes = await openDesktopDataDir();
    expect(openRes.ok).toBe(false);
    if (!openRes.ok) {
      expect(openRes.error).toContain('浏览器模式');
    }

    const saveRes = await saveDesktopBackupSnapshot('backup.json', '{}');
    expect(saveRes.ok).toBe(false);
    if (!saveRes.ok) {
      expect(saveRes.error).toContain('浏览器模式');
    }

    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it('invokes native Tauri commands with expected argument mappings', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

    const sampleInfo: DesktopRuntimeInfo = {
      platform: 'windows',
      arch: 'x86_64',
      appVersion: '1.0.0',
      dataDir: 'C:\\Users\\demo\\AppData\\Roaming\\com.smartschedule.app',
      storageDir:
        'C:\\Users\\demo\\AppData\\Roaming\\com.smartschedule.app\\storage',
      backupsDir:
        'C:\\Users\\demo\\AppData\\Roaming\\com.smartschedule.app\\backups',
      llmProxyEnabled: true,
    };

    mockedInvoke.mockResolvedValueOnce(sampleInfo);
    const info = await getDesktopInfo();
    expect(info).toEqual(sampleInfo);
    expect(mockedInvoke).toHaveBeenCalledWith('get_desktop_info');

    mockedInvoke.mockResolvedValueOnce(sampleInfo.dataDir);
    const openRes = await openDesktopDataDir();
    expect(openRes).toEqual({ ok: true, path: sampleInfo.dataDir });
    expect(mockedInvoke).toHaveBeenCalledWith('open_data_dir');

    const snapshotPath = `${sampleInfo.backupsDir}\\snap-2026.json`;
    mockedInvoke.mockResolvedValueOnce(snapshotPath);
    const saveRes = await saveDesktopBackupSnapshot(
      'snap-2026.json',
      '{"courses":[]}',
    );
    expect(saveRes).toEqual({ ok: true, path: snapshotPath });
    expect(mockedInvoke).toHaveBeenCalledWith('save_backup_snapshot', {
      filename: 'snap-2026.json',
      content: '{"courses":[]}',
    });
  });

  it('catches native invoke rejections cleanly', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });

    mockedInvoke.mockRejectedValueOnce(new Error('runtime unavailable'));
    expect(await getDesktopInfo()).toBeNull();

    mockedInvoke.mockRejectedValueOnce('explorer failed');
    const openRes = await openDesktopDataDir();
    expect(openRes.ok).toBe(false);
    if (!openRes.ok) {
      expect(openRes.error).toContain('explorer failed');
    }

    mockedInvoke.mockRejectedValueOnce(new Error('disk full'));
    const saveRes = await saveDesktopBackupSnapshot('backup.json', '{}');
    expect(saveRes.ok).toBe(false);
    if (!saveRes.ok) {
      expect(saveRes.error).toContain('disk full');
    }
  });
});
