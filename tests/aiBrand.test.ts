import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveAiBrand } from '../src/core/ai/brandResolver';
import {
  DEFAULT_LLM_CONFIG,
  type AdjustmentPlan,
  type LlmStreamEvent,
} from '../src/core/types';
import { callLlm } from '../src/services/llm';

describe('resolveAiBrand (src/core/ai/brandResolver.ts)', () => {
  describe('Tier 0: Replay mode', () => {
    it('always resolves to replay when replayMode is true regardless of model or baseUrl', () => {
      const brand = resolveAiBrand({
        providerName: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'google/gemini-2.5-pro',
        replayMode: true,
      });

      expect(brand.id).toBe('replay');
      expect(brand.label).toBe('离线回放');
      expect(brand.viaRelay).toBe(false);
      expect(brand.relayHost).toBeUndefined();
      expect(brand.glowGradient).toContain('linear-gradient');
    });
  });

  describe('Tier 1: Model-first matching (direct & via relays)', () => {
    it('identifies Gemini/Gemma models through OpenRouter as gemini via relay', () => {
      const gemini = resolveAiBrand({
        providerName: 'OpenRouter',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'google/gemini-2.5-pro',
        replayMode: false,
      });
      expect(gemini.id).toBe('gemini');
      expect(gemini.label).toBe('Gemini');
      expect(gemini.accentColor).toBe('#4285F4');
      expect(gemini.viaRelay).toBe(true);
      expect(gemini.relayHost).toBe('openrouter.ai');

      const gemma = resolveAiBrand({
        providerName: 'Custom',
        baseUrl: 'https://relay.mycampus.cn/v1',
        model: 'gemma-3-27b-it',
        replayMode: false,
      });
      expect(gemma.id).toBe('gemini');
      expect(gemma.viaRelay).toBe(true);
      expect(gemma.relayHost).toBe('relay.mycampus.cn');

      const direct = resolveAiBrand({
        providerName: 'Google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        model: 'gemini-2.5-flash',
        replayMode: false,
      });
      expect(direct.id).toBe('gemini');
      expect(direct.viaRelay).toBe(false);
      expect(direct.relayHost).toBeUndefined();
    });

    it('identifies DeepSeek models direct and through SiliconFlow / relays', () => {
      const viaSf = resolveAiBrand({
        providerName: '硅基流动',
        baseUrl: 'https://api.siliconflow.cn/v1',
        model: 'deepseek-ai/DeepSeek-R1',
        replayMode: false,
      });
      expect(viaSf.id).toBe('deepseek');
      expect(viaSf.label).toBe('DeepSeek');
      expect(viaSf.viaRelay).toBe(true);
      expect(viaSf.relayHost).toBe('api.siliconflow.cn');

      const direct = resolveAiBrand({
        providerName: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-reasoner',
        replayMode: false,
      });
      expect(direct.id).toBe('deepseek');
      expect(direct.viaRelay).toBe(false);
      expect(direct.relayHost).toBeUndefined();
    });

    it('identifies OpenAI gpt-*, chatgpt*, o1/o3/o4 models without false positives', () => {
      for (const model of [
        'gpt-4o',
        'openai/gpt-4o-mini',
        'chatgpt-4o-latest',
        'o1',
        'o1-mini',
        'openai/o3-mini',
        'o4-mini',
        'openai/o3_high',
      ]) {
        const res = resolveAiBrand({
          providerName: 'Relay',
          baseUrl: 'https://api.relay-hub.org/v1',
          model,
          replayMode: false,
        });
        expect(res.id).toBe('openai');
        expect(res.label).toBe('OpenAI');
        expect(res.viaRelay).toBe(true);
        expect(res.relayHost).toBe('api.relay-hub.org');
      }

      const direct = resolveAiBrand({
        providerName: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o',
        replayMode: false,
      });
      expect(direct.id).toBe('openai');
      expect(direct.viaRelay).toBe(false);

      // Should NOT falsely match unrelated words containing o1/o3/o4
      const nonOpenAi = resolveAiBrand({
        providerName: 'Custom',
        baseUrl: 'https://api.custom-relay.dev/v1',
        model: 'pro3-internal-alias',
        replayMode: false,
      });
      expect(nonOpenAi.id).toBe('relay');
    });

    it('identifies Claude, Qwen/QwQ/QVQ, GLM, Kimi, Doubao, Meta Llama, Mistral, and Grok', () => {
      const cases: Array<{
        model: string;
        baseUrl: string;
        expectedId: string;
        expectedLabel: string;
        viaRelay: boolean;
      }> = [
        {
          model: 'anthropic/claude-3.7-sonnet',
          baseUrl: 'https://openrouter.ai/api/v1',
          expectedId: 'claude',
          expectedLabel: 'Claude',
          viaRelay: true,
        },
        {
          model: 'claude-3-5-sonnet-20241022',
          baseUrl: 'https://api.anthropic.com/v1',
          expectedId: 'claude',
          expectedLabel: 'Claude',
          viaRelay: false,
        },
        {
          model: 'Qwen/Qwen3-235B-A22B',
          baseUrl: 'https://api.siliconflow.cn/v1',
          expectedId: 'qwen',
          expectedLabel: '通义千问',
          viaRelay: true,
        },
        {
          model: 'qwq-32b',
          baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          expectedId: 'qwen',
          expectedLabel: '通义千问',
          viaRelay: false,
        },
        {
          model: 'glm-4-plus',
          baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
          expectedId: 'zhipu',
          expectedLabel: '智谱 GLM',
          viaRelay: false,
        },
        {
          model: 'moonshot-v1-32k',
          baseUrl: 'https://api.moonshot.cn/v1',
          expectedId: 'kimi',
          expectedLabel: 'Kimi',
          viaRelay: false,
        },
        {
          model: 'kimi-k2',
          baseUrl: 'https://oneapi.example.com/v1',
          expectedId: 'kimi',
          expectedLabel: 'Kimi',
          viaRelay: true,
        },
        {
          model: 'doubao-1-5-pro-32k',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
          expectedId: 'doubao',
          expectedLabel: '豆包',
          viaRelay: false,
        },
        {
          model: 'meta-llama/llama-3.3-70b-instruct',
          baseUrl: 'https://openrouter.ai/api/v1',
          expectedId: 'meta',
          expectedLabel: 'Meta Llama',
          viaRelay: true,
        },
        {
          model: 'codestral-latest',
          baseUrl: 'https://api.mistral.ai/v1',
          expectedId: 'mistral',
          expectedLabel: 'Mistral',
          viaRelay: false,
        },
        {
          model: 'grok-3-mini',
          baseUrl: 'https://proxy.example.org/v1',
          expectedId: 'grok',
          expectedLabel: 'Grok',
          viaRelay: true,
        },
      ];

      for (const tc of cases) {
        const res = resolveAiBrand({
          providerName: 'Test',
          baseUrl: tc.baseUrl,
          model: tc.model,
          replayMode: false,
        });
        expect(res.id).toBe(tc.expectedId);
        expect(res.label).toBe(tc.expectedLabel);
        expect(res.viaRelay).toBe(tc.viaRelay);
      }
    });

    it('marks local/LAN hosted known models as viaRelay: false', () => {
      const localQwen = resolveAiBrand({
        providerName: 'Ollama',
        baseUrl: 'http://localhost:11434/v1',
        model: 'qwen2.5:14b',
        replayMode: false,
      });
      expect(localQwen.id).toBe('qwen');
      expect(localQwen.viaRelay).toBe(false);
      expect(localQwen.relayHost).toBeUndefined();

      const lanLlama = resolveAiBrand({
        providerName: 'LAN Ollama',
        baseUrl: 'http://192.168.1.25:11434/v1',
        model: 'llama3.2:latest',
        replayMode: false,
      });
      expect(lanLlama.id).toBe('meta');
      expect(lanLlama.viaRelay).toBe(false);
    });
  });

  describe('Tier 2: baseUrl host fallback for custom aliases / endpoint IDs', () => {
    it('resolves Volcengine ep-xxxx aliases to doubao', () => {
      const res = resolveAiBrand({
        providerName: '火山方舟',
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
        model: 'ep-20260401123456-abcde',
        replayMode: false,
      });
      expect(res.id).toBe('doubao');
      expect(res.label).toBe('豆包');
      expect(res.viaRelay).toBe(false);
    });

    it('resolves official provider domains and aggregators when model alias is opaque', () => {
      const hosts: Array<[string, string]> = [
        ['https://generativelanguage.googleapis.com/v1beta/openai', 'gemini'],
        ['https://api.deepseek.com/v1', 'deepseek'],
        ['https://api.openai.com/v1', 'openai'],
        ['https://api.anthropic.com/v1', 'claude'],
        ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen'],
        ['https://open.bigmodel.cn/api/paas/v4', 'zhipu'],
        ['https://api.moonshot.cn/v1', 'kimi'],
        ['https://openrouter.ai/api/v1', 'openrouter'],
        ['https://api.siliconflow.cn/v1', 'siliconflow'],
      ];

      for (const [baseUrl, expectedId] of hosts) {
        const res = resolveAiBrand({
          providerName: '',
          baseUrl,
          model: 'custom-alias-v1',
          replayMode: false,
        });
        expect(res.id).toBe(expectedId);
      }
    });

    it('resolves localhost and LAN hosts with unknown models to ollama (本地模型)', () => {
      for (const baseUrl of [
        'http://localhost:11434/v1',
        'http://127.0.0.1:8000/v1',
        'http://0.0.0.0:11434/v1',
        'http://[::1]:11434/v1',
        'http://192.168.31.100:11434/v1',
        'http://10.0.0.12:8080/v1',
      ]) {
        const res = resolveAiBrand({
          providerName: 'Local',
          baseUrl,
          model: 'my-finetuned-model',
          replayMode: false,
        });
        expect(res.id).toBe('ollama');
        expect(res.label).toBe('本地模型');
        expect(res.viaRelay).toBe(false);
      }
    });
  });

  describe('Tier 3: Unknown relay fallback', () => {
    it('resolves unknown relay + custom model alias to relay with viaRelay and relayHost', () => {
      const res = resolveAiBrand({
        providerName: 'OneAPI',
        baseUrl: 'https://relay.example.dev/v1',
        model: 'campus-router-fast',
        replayMode: false,
      });

      expect(res.id).toBe('relay');
      expect(res.label).toBe('API 中转');
      expect(res.accentColor).toBe('#007AFF');
      expect(res.viaRelay).toBe(true);
      expect(res.relayHost).toBe('relay.example.dev');
    });

    it('handles blank baseUrl and model safely without throwing', () => {
      const res = resolveAiBrand({
        providerName: '',
        baseUrl: '',
        model: '',
        replayMode: false,
      });

      expect(res.id).toBe('relay');
      expect(res.viaRelay).toBe(false);
      expect(res.relayHost).toBeUndefined();
    });
  });
});

describe('callLlm streaming & lifecycle events (src/services/llm.ts)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('parses real SSE stream with reasoning_content and emits stage/delta events', async () => {
    vi.stubGlobal('window', {});
    const planJson = JSON.stringify({
      status: 'ready',
      understood: true,
      rawInput: '周五上午不开课',
      explanation: '已识别周五上午停课',
      actions: [
        {
          type: 'add_unavailable',
          label: '个人安排',
          dayOfWeek: 5,
          date: null,
          startTime: '08:00',
          endTime: '12:00',
          summary: '周五 08:00-12:00 不可用',
        },
      ],
    });

    const sseChunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '先检查课表约束，' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '再构造不可用时段。' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: planJson.slice(0, 40) } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: planJson.slice(40) } }] })}\n\n`,
      `data: [DONE]\n\n`,
    ];

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const events: LlmStreamEvent[] = [];
    const res = await callLlm<AdjustmentPlan>({
      feature: 'parse_adjustment',
      userInput: '周五上午不开课',
      config: {
        ...DEFAULT_LLM_CONFIG,
        apiKey: 'sk-test-stream-key',
        model: 'deepseek-reasoner',
        replayMode: false,
      },
      onStreamEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.reasoningText).toBe('先检查课表约束，再构造不可用时段。');
      expect(res.data.actions).toHaveLength(1);
    }

    // Verify request body opted into stream: true when onStreamEvent is provided
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const reqBody = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(reqBody.stream).toBe(true);

    const stages = events
      .filter((e): e is Extract<LlmStreamEvent, { type: 'stage' }> => e.type === 'stage')
      .map((e) => e.stage);
    expect(stages).toEqual(['context', 'requesting', 'reasoning', 'validating']);
    expect(events.some((e) => e.type === 'reasoning_delta')).toBe(true);
    expect(events.some((e) => e.type === 'content_delta')).toBe(true);
  });

  it('gracefully falls back to non-stream JSON response and extracts message.reasoning_content', async () => {
    vi.stubGlobal('window', {});
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                reasoning_content: '非流式推理过程',
                content: JSON.stringify({
                  status: 'ready',
                  understood: true,
                  rawInput: '新增 1 小时作业',
                  explanation: '已创建任务',
                  actions: [
                    {
                      type: 'create_task',
                      title: '完成线性代数习题',
                      estimatedMinutes: 60,
                      summary: '新建任务：完成线性代数习题',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const events: LlmStreamEvent[] = [];
    const res = await callLlm<AdjustmentPlan>({
      feature: 'parse_adjustment',
      userInput: '新增 1 小时作业',
      config: {
        ...DEFAULT_LLM_CONFIG,
        apiKey: 'sk-test-json-fallback',
        model: 'deepseek-reasoner',
        replayMode: false,
      },
      onStreamEvent: (ev) => events.push(ev),
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.reasoningText).toBe('非流式推理过程');
      expect(res.data.actions).toHaveLength(1);
    }
    expect(
      events.some(
        (e) => e.type === 'reasoning_delta' && e.text === '非流式推理过程'
      )
    ).toBe(true);
  });
});
