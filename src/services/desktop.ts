/**
 * Native desktop/mobile Tauri v2 runtime service with safe Web browser degradation.
 */

import { invoke } from '@tauri-apps/api/core';
import { isTauriRuntime } from './storage';

export interface DesktopRuntimeInfo {
  platform: string;
  arch: string;
  appVersion: string;
  dataDir: string;
  storageDir: string;
  backupsDir: string;
  llmProxyEnabled: boolean;
}

export type DesktopActionResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

/**
 * Returns a human-readable OS display label for the Rust `std::env::consts::OS` identifier.
 */
export function getPlatformDisplayName(platform: string): string {
  const normalized = platform.trim().toLowerCase();
  switch (normalized) {
    case 'windows':
      return 'Windows';
    case 'macos':
      return 'macOS';
    case 'linux':
      return 'Linux';
    case 'android':
      return 'Android';
    case 'ios':
      return 'iOS';
    default:
      return platform.trim() || 'Web 浏览器';
  }
}

/**
 * Queries native runtime metadata from Tauri. Returns `null` safely in Web browser mode.
 */
export async function getDesktopInfo(): Promise<DesktopRuntimeInfo | null> {
  if (!isTauriRuntime()) {
    return null;
  }
  try {
    return await invoke<DesktopRuntimeInfo>('get_desktop_info');
  } catch {
    return null;
  }
}

/**
 * Opens the local application data directory in the OS file manager (or returns the path on mobile).
 * Never throws in Web browser mode.
 */
export async function openDesktopDataDir(): Promise<DesktopActionResult> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      error: '当前为浏览器模式，仅桌面客户端支持打开本地数据目录',
    };
  }
  try {
    const path = await invoke<string>('open_data_dir');
    return { ok: true, path };
  } catch (err) {
    return {
      ok: false,
      error: `打开本地数据目录失败：${formatErrorMessage(err)}`,
    };
  }
}

/**
 * Atomically saves a JSON backup snapshot under `app_data_dir/backups/<filename>`.
 * Never throws in Web browser mode.
 */
export async function saveDesktopBackupSnapshot(
  filename: string,
  content: string,
): Promise<DesktopActionResult> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      error: '当前为浏览器模式，请使用“导出 JSON 备份”下载到本地',
    };
  }
  try {
    const path = await invoke<string>('save_backup_snapshot', {
      filename,
      content,
    });
    return { ok: true, path };
  } catch (err) {
    return {
      ok: false,
      error: `保存本地备份快照失败：${formatErrorMessage(err)}`,
    };
  }
}
