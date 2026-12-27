/**
 * Cross-platform local storage adapter (Web localStorage + Tauri v2 local files).
 * Implements FR-601, FR-602, FR-604, FR-605, NFR-3, NFR-6, Section 9.3, AC-11.
 */

import { invoke } from '@tauri-apps/api/core';
import {
  DEFAULT_CONSTRAINTS,
  DEFAULT_LLM_CONFIG,
  DEFAULT_SETTINGS,
  DEFAULT_UI_PREFERENCES,
  STORAGE_KEYS,
  type AppState,
  type LlmConfig,
} from '../core/types';

export type LoadStateResult =
  | { status: 'ok'; state: AppState }
  | { status: 'empty' }
  | { status: 'corrupt'; raw: string; error: string };

export type SaveResult =
  | { ok: true }
  | { ok: false; quotaExceeded: boolean; message: string };

export type ParseImportResult =
  | { ok: true; state: AppState }
  | { ok: false; error: string };

const STORAGE_KEY_PREFIX = 'smart-schedule:';

/**
 * Detect Tauri v2 desktop runtime.
 */
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function getWebStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis) {
      return (globalThis as unknown as { localStorage?: Storage }).localStorage ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

function isQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const candidate = err as {
    name?: string;
    code?: number;
    message?: string;
  };
  if (
    candidate.name === 'QuotaExceededError' ||
    candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    candidate.code === 22 ||
    candidate.code === 1014
  ) {
    return true;
  }
  const msg = String(candidate.message ?? '').toLowerCase();
  return (
    msg.includes('quota') ||
    msg.includes('no space left') ||
    msg.includes('exceeded')
  );
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}

async function readRaw(key: string): Promise<string | null> {
  if (isTauriRuntime()) {
    return invoke<string | null>('read_local_data', { key });
  }
  const storage = getWebStorage();
  if (!storage) {
    return null;
  }
  return storage.getItem(key);
}

async function writeRaw(key: string, content: string): Promise<SaveResult> {
  try {
    if (isTauriRuntime()) {
      await invoke<void>('write_local_data', { key, content });
      return { ok: true };
    }
    const storage = getWebStorage();
    if (!storage) {
      return {
        ok: false,
        quotaExceeded: false,
        message: '当前运行环境不支持本地存储（localStorage 不可用）',
      };
    }
    storage.setItem(key, content);
    return { ok: true };
  } catch (err) {
    const quotaExceeded = isQuotaExceededError(err);
    return {
      ok: false,
      quotaExceeded,
      message: quotaExceeded
        ? '本地存储空间已满（QuotaExceededError），请先导出 JSON 备份或清理旧快照后再试'
        : `写入本地存储失败：${formatErrorMessage(err)}`,
    };
  }
}

async function deleteRaw(key: string): Promise<SaveResult> {
  try {
    if (isTauriRuntime()) {
      await invoke<void>('delete_local_data', { key });
      return { ok: true };
    }
    const storage = getWebStorage();
    if (storage) {
      storage.removeItem(key);
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      quotaExceeded: false,
      message: `删除本地存储失败：${formatErrorMessage(err)}`,
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate and normalize an imported or persisted JSON string into an AppState object.
 */
export function parseImportedStateJson(raw: string): ParseImportResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return {
      ok: false,
      error: `JSON 语法损坏：${formatErrorMessage(err)}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      error: '数据格式无效：根节点必须是 JSON 对象',
    };
  }

  // Must look like an AppState backup (contain at least one core domain field)
  const coreKeys = [
    'settings',
    'constraints',
    'courses',
    'courseSlots',
    'tasks',
    'blocks',
  ] as const;
  const hasCoreKey = coreKeys.some((key) => key in parsed);
  if (!hasCoreKey) {
    return {
      ok: false,
      error: '数据格式无效：缺少应用状态核心字段（settings / courses / tasks / blocks）',
    };
  }

  const arrayFields = [
    'courses',
    'courseSlots',
    'fixedEvents',
    'tasks',
    'blocks',
    'snapshots',
    'editLogs',
  ] as const;

  for (const field of arrayFields) {
    if (field in parsed && parsed[field] !== undefined && !Array.isArray(parsed[field])) {
      return {
        ok: false,
        error: `数据格式无效：字段 "${field}" 必须是数组`,
      };
    }
  }

  if (
    'settings' in parsed &&
    parsed.settings !== undefined &&
    !isPlainObject(parsed.settings)
  ) {
    return { ok: false, error: '数据格式无效：字段 "settings" 必须是对象' };
  }

  if (
    'constraints' in parsed &&
    parsed.constraints !== undefined &&
    !isPlainObject(parsed.constraints)
  ) {
    return { ok: false, error: '数据格式无效：字段 "constraints" 必须是对象' };
  }

  if (
    'studyProfiles' in parsed &&
    parsed.studyProfiles !== undefined &&
    !isPlainObject(parsed.studyProfiles)
  ) {
    return {
      ok: false,
      error: '数据格式无效：字段 "studyProfiles" 必须是对象',
    };
  }

  if (
    'uiPreferences' in parsed &&
    parsed.uiPreferences !== undefined &&
    !isPlainObject(parsed.uiPreferences)
  ) {
    return {
      ok: false,
      error: '数据格式无效：字段 "uiPreferences" 必须是对象',
    };
  }

  const rawSettings = isPlainObject(parsed.settings) ? parsed.settings : {};
  const rawConstraints = isPlainObject(parsed.constraints)
    ? parsed.constraints
    : {};
  const rawUiPrefs = isPlainObject(parsed.uiPreferences)
    ? parsed.uiPreferences
    : {};

  const state: AppState = {
    settings: {
      ...DEFAULT_SETTINGS,
      ...(rawSettings as Partial<AppState['settings']>),
      periods: Array.isArray(rawSettings.periods)
        ? (rawSettings.periods as AppState['settings']['periods'])
        : DEFAULT_SETTINGS.periods.map((p) => ({ ...p })),
    },
    constraints: {
      ...DEFAULT_CONSTRAINTS,
      ...(rawConstraints as Partial<AppState['constraints']>),
      unavailableSlots: Array.isArray(rawConstraints.unavailableSlots)
        ? (rawConstraints.unavailableSlots as AppState['constraints']['unavailableSlots'])
        : DEFAULT_CONSTRAINTS.unavailableSlots.map((u) => ({ ...u })),
    },
    courses: (parsed.courses as AppState['courses'] | undefined) ?? [],
    courseSlots:
      (parsed.courseSlots as AppState['courseSlots'] | undefined) ?? [],
    fixedEvents:
      (parsed.fixedEvents as AppState['fixedEvents'] | undefined) ?? [],
    tasks: (parsed.tasks as AppState['tasks'] | undefined) ?? [],
    blocks: (parsed.blocks as AppState['blocks'] | undefined) ?? [],
    studyProfiles:
      (parsed.studyProfiles as AppState['studyProfiles'] | undefined) ?? {},
    snapshots: (parsed.snapshots as AppState['snapshots'] | undefined) ?? [],
    editLogs: (parsed.editLogs as AppState['editLogs'] | undefined) ?? [],
    uiPreferences: {
      ...DEFAULT_UI_PREFERENCES,
      ...(rawUiPrefs as Partial<AppState['uiPreferences']>),
    },
  };

  return { ok: true, state };
}

/**
 * FR-601 & Section 9.3: Load application state from storage.
 * On corrupt JSON, preserves the raw string under STORAGE_KEYS.CORRUPT and returns `{ status: 'corrupt', raw, error }`.
 */
export async function loadAppState(): Promise<LoadStateResult> {
  let raw: string | null;
  try {
    raw = await readRaw(STORAGE_KEYS.STATE);
  } catch (err) {
    return {
      status: 'corrupt',
      raw: '',
      error: `读取本地数据失败：${formatErrorMessage(err)}`,
    };
  }

  if (raw == null || raw.trim() === '') {
    return { status: 'empty' };
  }

  const parsed = parseImportedStateJson(raw);
  if (!parsed.ok) {
    // Preserve raw corrupt payload for diagnostics (best-effort)
    try {
      await writeRaw(STORAGE_KEYS.CORRUPT, raw);
    } catch {
      // Never block error reporting if corrupt backup fails
    }
    return {
      status: 'corrupt',
      raw,
      error: parsed.error,
    };
  }

  return { status: 'ok', state: parsed.state };
}

/**
 * FR-601 & NFR-6: Persist application state immediately.
 */
export async function saveAppState(state: AppState): Promise<SaveResult> {
  try {
    const serialized = JSON.stringify(state);
    return await writeRaw(STORAGE_KEYS.STATE, serialized);
  } catch (err) {
    return {
      ok: false,
      quotaExceeded: isQuotaExceededError(err),
      message: `序列化应用状态失败：${formatErrorMessage(err)}`,
    };
  }
}

/**
 * FR-605: Load LLM configuration (stored separately from AppState).
 */
export async function loadLlmConfig(): Promise<LlmConfig> {
  try {
    const raw = await readRaw(STORAGE_KEYS.LLM);
    if (!raw || raw.trim() === '') {
      return { ...DEFAULT_LLM_CONFIG };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      return { ...DEFAULT_LLM_CONFIG };
    }
    return {
      providerName:
        typeof parsed.providerName === 'string'
          ? parsed.providerName
          : DEFAULT_LLM_CONFIG.providerName,
      baseUrl:
        typeof parsed.baseUrl === 'string'
          ? parsed.baseUrl
          : DEFAULT_LLM_CONFIG.baseUrl,
      model:
        typeof parsed.model === 'string'
          ? parsed.model
          : DEFAULT_LLM_CONFIG.model,
      apiKey:
        typeof parsed.apiKey === 'string'
          ? parsed.apiKey
          : DEFAULT_LLM_CONFIG.apiKey,
      replayMode:
        typeof parsed.replayMode === 'boolean'
          ? parsed.replayMode
          : DEFAULT_LLM_CONFIG.replayMode,
      sendTeacherName:
        typeof parsed.sendTeacherName === 'boolean'
          ? parsed.sendTeacherName
          : DEFAULT_LLM_CONFIG.sendTeacherName,
      timeoutMs:
        typeof parsed.timeoutMs === 'number' && Number.isFinite(parsed.timeoutMs)
          ? parsed.timeoutMs
          : DEFAULT_LLM_CONFIG.timeoutMs,
    };
  } catch {
    return { ...DEFAULT_LLM_CONFIG };
  }
}

/**
 * FR-605: Save LLM configuration to its dedicated local key.
 */
export async function saveLlmConfig(config: LlmConfig): Promise<SaveResult> {
  try {
    return await writeRaw(STORAGE_KEYS.LLM, JSON.stringify(config));
  } catch (err) {
    return {
      ok: false,
      quotaExceeded: isQuotaExceededError(err),
      message: `保存大模型配置失败：${formatErrorMessage(err)}`,
    };
  }
}

/**
 * FR-605 & AC-11: Immediately clear the stored API Key while preserving other LLM settings.
 */
export async function clearLlmApiKey(): Promise<SaveResult> {
  const current = await loadLlmConfig();
  return saveLlmConfig({
    ...current,
    apiKey: '',
  });
}

/**
 * FR-604 & AC-11: Clear all storage keys belonging to this application without touching other sites' data.
 */
export async function clearAllStorage(): Promise<SaveResult> {
  const keysToDelete: string[] = [
    STORAGE_KEYS.STATE,
    STORAGE_KEYS.LLM,
    STORAGE_KEYS.CORRUPT,
  ];

  if (!isTauriRuntime()) {
    const storage = getWebStorage();
    if (storage) {
      const extraKeys: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (
          key &&
          key.startsWith(STORAGE_KEY_PREFIX) &&
          !keysToDelete.includes(key)
        ) {
          extraKeys.push(key);
        }
      }
      keysToDelete.push(...extraKeys);
    }
  }

  for (const key of keysToDelete) {
    const res = await deleteRaw(key);
    if (!res.ok) {
      return res;
    }
  }
  return { ok: true };
}

/**
 * FR-602: Export the full application state as pretty-printed JSON (never includes LLM API key).
 */
export function exportStateJson(state: AppState): string {
  return JSON.stringify(state, null, 2);
}
