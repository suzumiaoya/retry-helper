import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  fetchLlmModels,
  normalizeModelsUrl,
  parseModelsResponse,
} from '../src/services/llm';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

const mockedInvoke = vi.mocked(invoke);

describe('LLM model discovery (src/services/llm.ts)', () => {
  beforeEach(() => {
    mockedInvoke.mockReset();
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('normalizeModelsUrl', () => {
    it('appends /models and trims extra trailing slashes', () => {
      expect(normalizeModelsUrl('https://api.deepseek.com/v1')).toBe(
        'https://api.deepseek.com/v1/models',
      );
      expect(normalizeModelsUrl('  https://api.deepseek.com/v1///  ')).toBe(
        'https://api.deepseek.com/v1/models',
      );
      expect(
        normalizeModelsUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
      ).toBe('https://dashscope.aliyuncs.com/compatible-mode/v1/models');
      expect(normalizeModelsUrl('http://localhost:11434/v1')).toBe(
        'http://localhost:11434/v1/models',
      );
    });

    it('strips /chat/completions suffix before appending /models', () => {
      expect(
        normalizeModelsUrl('https://api.openai.com/v1/chat/completions'),
      ).toBe('https://api.openai.com/v1/models');
      expect(
        normalizeModelsUrl('https://api.openai.com/v1/chat/completions///'),
      ).toBe('https://api.openai.com/v1/models');
    });

    it('preserves URLs that already end with /models', () => {
      expect(normalizeModelsUrl('https://api.deepseek.com/v1/models')).toBe(
        'https://api.deepseek.com/v1/models',
      );
      expect(normalizeModelsUrl('https://api.deepseek.com/v1/models/')).toBe(
        'https://api.deepseek.com/v1/models',
      );
    });

    it('returns empty string for blank inputs', () => {
      expect(normalizeModelsUrl('')).toBe('');
      expect(normalizeModelsUrl('   ')).toBe('');
    });
  });

  describe('parseModelsResponse', () => {
    it('parses OpenAI standard { data: [{ id }] }, deduplicates, strips blanks, and sorts stably', () => {
      const raw = JSON.stringify({
        object: 'list',
        data: [
          { id: 'gpt-4o-mini', object: 'model' },
          { id: 'deepseek-chat', object: 'model' },
          { id: '  deepseek-chat  ', object: 'model' },
          { id: '' },
          { id: '   ' },
          { id: 'deepseek-reasoner', object: 'model' },
          { id: 'gpt-4o', object: 'model' },
        ],
      });

      expect(parseModelsResponse(raw)).toEqual([
        'deepseek-chat',
        'deepseek-reasoner',
        'gpt-4o',
        'gpt-4o-mini',
      ]);
    });

    it('parses Ollama / proxy { models: [{ id | name | model }] } responses', () => {
      const raw = JSON.stringify({
        models: [
          { name: 'qwen2.5:7b' },
          { id: 'llama3.1:8b' },
          { model: 'mistral:7b' },
          { name: 'qwen2.5:7b' },
        ],
      });

      expect(parseModelsResponse(raw)).toEqual([
        'llama3.1:8b',
        'mistral:7b',
        'qwen2.5:7b',
      ]);
    });

    it('parses top-level array formats of strings and objects', () => {
      const raw = JSON.stringify([
        'glm-4-plus',
        { id: 'glm-4-flash' },
        { name: 'glm-4-air' },
        'glm-4-flash',
        '',
      ]);

      expect(parseModelsResponse(raw)).toEqual([
        'glm-4-air',
        'glm-4-flash',
        'glm-4-plus',
      ]);
    });

    it('returns an empty array for invalid or empty JSON', () => {
      expect(parseModelsResponse('')).toEqual([]);
      expect(parseModelsResponse('not-json')).toEqual([]);
      expect(parseModelsResponse('{}')).toEqual([]);
    });
  });

  describe('fetchLlmModels', () => {
    it('fetches and parses models via Web fetch when running in browser mode', async () => {
      vi.stubGlobal('window', {});
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: [{ id: 'deepseek-reasoner' }, { id: 'deepseek-chat' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const res = await fetchLlmModels({
        baseUrl: 'https://api.deepseek.com/v1/chat/completions',
        apiKey: 'sk-test-12345678',
        timeoutMs: 12000,
      });

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.models).toEqual(['deepseek-chat', 'deepseek-reasoner']);
        expect(res.url).toBe('https://api.deepseek.com/v1/models');
        expect(res.viaNativeProxy).toBe(false);
      }
      expect(mockedInvoke).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toBe('https://api.deepseek.com/v1/models');
      expect(calledInit.method).toBe('GET');
      expect(calledInit.headers).toEqual({
        Accept: 'application/json',
        Authorization: 'Bearer sk-test-12345678',
      });
    });

    it('returns a clear CORS fallback message when browser fetch rejects with TypeError', async () => {
      vi.stubGlobal('window', {});
      vi.stubGlobal(
        'fetch',
        vi.fn().mockRejectedValue(new TypeError('Failed to fetch')),
      );

      const res = await fetchLlmModels({
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-test-12345678',
        timeoutMs: 10000,
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('cors');
        expect(res.message).toContain('CORS');
        expect(res.message).toContain('手动输入');
        expect(res.viaNativeProxy).toBe(false);
      }
    });

    it('allows localhost endpoints (e.g. Ollama) without an API key', async () => {
      vi.stubGlobal('window', {});
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            models: [{ name: 'qwen2.5:7b' }, { name: 'llama3.2:3b' }],
          }),
          { status: 200 },
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const res = await fetchLlmModels({
        baseUrl: 'http://localhost:11434/v1',
        apiKey: '',
        timeoutMs: 8000,
      });

      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.models).toEqual(['llama3.2:3b', 'qwen2.5:7b']);
      }
      const [, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(calledInit.headers).toEqual({
        Accept: 'application/json',
      });
    });

    it('proxies via Tauri invoke("llm_fetch_models") in desktop/Android runtime', async () => {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      mockedInvoke.mockResolvedValueOnce(
        JSON.stringify({
          data: [{ id: 'qwen-turbo' }, { id: 'qwen-plus' }],
        }),
      );

      const res = await fetchLlmModels({
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/',
        apiKey: 'sk-dashscope-key',
        timeoutMs: 15000,
      });

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(mockedInvoke).toHaveBeenCalledWith('llm_fetch_models', {
        url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
        apiKey: 'sk-dashscope-key',
        timeoutMs: 15000,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.models).toEqual(['qwen-plus', 'qwen-turbo']);
        expect(res.viaNativeProxy).toBe(true);
      }
    });

    it('surfaces Tauri native proxy HTTP errors cleanly', async () => {
      vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
      mockedInvoke.mockRejectedValueOnce(
        '获取模型列表失败：HTTP 401 Unauthorized：invalid api key',
      );

      const res = await fetchLlmModels({
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-invalid-key',
        timeoutMs: 10000,
      });

      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe('http_error');
        expect(res.message).toContain('401');
        expect(res.viaNativeProxy).toBe(true);
      }
    });
  });
});
