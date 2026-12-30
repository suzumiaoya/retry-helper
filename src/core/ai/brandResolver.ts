/**
 * Pure AI provider & model brand resolver (zero DOM, zero network).
 * Resolves a visual brand identity from LlmConfig using a 4-tier cascade:
 *   Tier 0: Replay mode
 *   Tier 1: Model-first matching (works accurately through any API relay)
 *   Tier 2: Official / aggregator / local baseUrl host fallback
 *   Tier 3: Generic API relay fallback
 */

import type { LlmConfig } from '../types';

export type AiBrandId =
  | 'replay'
  | 'gemini'
  | 'deepseek'
  | 'openai'
  | 'claude'
  | 'qwen'
  | 'zhipu'
  | 'kimi'
  | 'doubao'
  | 'ollama'
  | 'openrouter'
  | 'siliconflow'
  | 'meta'
  | 'mistral'
  | 'grok'
  | 'relay';

export interface AiBrandDescriptor {
  id: AiBrandId;
  label: string;
  accentColor: string;
  glowGradient: string;
  viaRelay: boolean;
  relayHost?: string;
}

interface BrandMeta {
  id: AiBrandId;
  label: string;
  accentColor: string;
  glowGradient: string;
  officialHosts?: readonly string[];
}

const BRAND_META: Record<AiBrandId, BrandMeta> = {
  replay: {
    id: 'replay',
    label: '离线回放',
    accentColor: '#F59E0B',
    glowGradient: 'linear-gradient(135deg, #F59E0B, #3B82F6)',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini',
    accentColor: '#4285F4',
    glowGradient: 'linear-gradient(135deg, #4285F4, #9B72CB, #06B6D4)',
    officialHosts: [
      'generativelanguage.googleapis.com',
      'aiplatform.googleapis.com',
    ],
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    accentColor: '#4D6BFE',
    glowGradient: 'linear-gradient(135deg, #4D6BFE, #0EA5E9)',
    officialHosts: ['api.deepseek.com', 'deepseek.com'],
  },
  openai: {
    id: 'openai',
    label: 'OpenAI',
    accentColor: '#10A37F',
    glowGradient: 'linear-gradient(135deg, #10A37F, #06B6D4)',
    officialHosts: ['api.openai.com', 'openai.com'],
  },
  claude: {
    id: 'claude',
    label: 'Claude',
    accentColor: '#D97757',
    glowGradient: 'linear-gradient(135deg, #D97757, #F59E0B)',
    officialHosts: ['api.anthropic.com', 'anthropic.com'],
  },
  qwen: {
    id: 'qwen',
    label: '通义千问',
    accentColor: '#615CED',
    glowGradient: 'linear-gradient(135deg, #615CED, #A855F7)',
    officialHosts: ['dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com'],
  },
  zhipu: {
    id: 'zhipu',
    label: '智谱 GLM',
    accentColor: '#3859FF',
    glowGradient: 'linear-gradient(135deg, #3859FF, #06B6D4)',
    officialHosts: ['open.bigmodel.cn', 'bigmodel.cn'],
  },
  kimi: {
    id: 'kimi',
    label: 'Kimi',
    accentColor: '#1A73E8',
    glowGradient: 'linear-gradient(135deg, #3B82F6, #94A3B8)',
    officialHosts: ['api.moonshot.cn', 'api.moonshot.ai', 'moonshot.cn', 'moonshot.ai'],
  },
  doubao: {
    id: 'doubao',
    label: '豆包',
    accentColor: '#3B82F6',
    glowGradient: 'linear-gradient(135deg, #3B82F6, #06B6D4)',
    officialHosts: ['volces.com', 'volcengine.com', 'volcengineapi.com'],
  },
  meta: {
    id: 'meta',
    label: 'Meta Llama',
    accentColor: '#0668E1',
    glowGradient: 'linear-gradient(135deg, #0668E1, #38BDF8)',
    officialHosts: ['api.llama.com', 'llama.com', 'meta.ai'],
  },
  mistral: {
    id: 'mistral',
    label: 'Mistral',
    accentColor: '#F97316',
    glowGradient: 'linear-gradient(135deg, #F97316, #FACC15)',
    officialHosts: ['api.mistral.ai', 'mistral.ai'],
  },
  grok: {
    id: 'grok',
    label: 'Grok',
    accentColor: '#64748B',
    glowGradient: 'linear-gradient(135deg, #64748B, #94A3B8)',
    officialHosts: ['api.x.ai', 'x.ai'],
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    accentColor: '#6366F1',
    glowGradient: 'linear-gradient(135deg, #6366F1, #8B5CF6)',
    officialHosts: ['openrouter.ai'],
  },
  siliconflow: {
    id: 'siliconflow',
    label: '硅基流动',
    accentColor: '#6D28D9',
    glowGradient: 'linear-gradient(135deg, #6D28D9, #A855F7)',
    officialHosts: ['siliconflow.cn', 'siliconflow.com'],
  },
  ollama: {
    id: 'ollama',
    label: '本地模型',
    accentColor: '#0EA5E9',
    glowGradient: 'linear-gradient(135deg, #0EA5E9, #38BDF8)',
  },
  relay: {
    id: 'relay',
    label: 'API 中转',
    accentColor: '#007AFF',
    glowGradient: 'linear-gradient(135deg, #007AFF, #8B5CF6, #06B6D4)',
  },
};

const MODEL_PATTERNS: ReadonlyArray<{ pattern: RegExp; id: AiBrandId }> = [
  { pattern: /gemini|gemma/i, id: 'gemini' },
  { pattern: /deepseek/i, id: 'deepseek' },
  { pattern: /claude/i, id: 'claude' },
  { pattern: /gpt-|chatgpt|(?:^|\/)o[134](?:-|$|_)/i, id: 'openai' },
  { pattern: /qwen|qwq|qvq/i, id: 'qwen' },
  { pattern: /glm|chatglm/i, id: 'zhipu' },
  { pattern: /kimi|moonshot/i, id: 'kimi' },
  { pattern: /doubao/i, id: 'doubao' },
  { pattern: /llama/i, id: 'meta' },
  { pattern: /mistral|mixtral|codestral/i, id: 'mistral' },
  { pattern: /grok/i, id: 'grok' },
];

function extractHost(baseUrl: string | undefined): string | undefined {
  const trimmed = (baseUrl ?? '').trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const withProtocol = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    const parsed = new URL(withProtocol);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return hostname || undefined;
  } catch {
    return undefined;
  }
}

function isLocalOrLanHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.startsWith('192.168.') ||
    host.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host.endsWith('.local')
  );
}

function matchesOfficialHost(host: string, brandId: AiBrandId): boolean {
  const officialHosts = BRAND_META[brandId].officialHosts;
  if (!officialHosts || officialHosts.length === 0) {
    return false;
  }
  return officialHosts.some(
    (official) => host === official || host.endsWith(`.${official}`)
  );
}

function makeDescriptor(
  id: AiBrandId,
  viaRelay: boolean,
  relayHost?: string
): AiBrandDescriptor {
  const meta = BRAND_META[id];
  return {
    id: meta.id,
    label: meta.label,
    accentColor: meta.accentColor,
    glowGradient: meta.glowGradient,
    viaRelay,
    ...(viaRelay && relayHost ? { relayHost } : {}),
  };
}

/**
 * Resolve the AI provider/model brand descriptor from `LlmConfig`.
 */
export function resolveAiBrand(
  config: Pick<LlmConfig, 'baseUrl' | 'model' | 'providerName' | 'replayMode'>
): AiBrandDescriptor {
  // Tier 0: Offline replay mode
  if (config.replayMode === true) {
    return makeDescriptor('replay', false);
  }

  const host = extractHost(config.baseUrl);
  const model = (config.model ?? '').trim();

  // Tier 1: Model-first matching (works accurately through any API relay)
  if (model) {
    for (const rule of MODEL_PATTERNS) {
      if (rule.pattern.test(model)) {
        const isRelay = Boolean(
          host && !isLocalOrLanHost(host) && !matchesOfficialHost(host, rule.id)
        );
        return makeDescriptor(rule.id, isRelay, host);
      }
    }
  }

  // Tier 2: baseUrl host fallback for custom model aliases / endpoint IDs (e.g. ep-xxxx)
  if (host) {
    if (host === 'generativelanguage.googleapis.com' || host.endsWith('.generativelanguage.googleapis.com')) {
      return makeDescriptor('gemini', false);
    }
    if (host === 'api.deepseek.com' || host.endsWith('.deepseek.com')) {
      return makeDescriptor('deepseek', false);
    }
    if (host === 'api.openai.com' || host.endsWith('.openai.com')) {
      return makeDescriptor('openai', false);
    }
    if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) {
      return makeDescriptor('claude', false);
    }
    if (host === 'dashscope.aliyuncs.com' || host === 'dashscope-intl.aliyuncs.com') {
      return makeDescriptor('qwen', false);
    }
    if (host === 'open.bigmodel.cn' || host.endsWith('.bigmodel.cn')) {
      return makeDescriptor('zhipu', false);
    }
    if (host === 'api.moonshot.cn' || host === 'api.moonshot.ai' || host.endsWith('.moonshot.cn')) {
      return makeDescriptor('kimi', false);
    }
    if (host.includes('volces.com') || host.includes('volcengine')) {
      return makeDescriptor('doubao', false);
    }
    if (host === 'openrouter.ai' || host.endsWith('.openrouter.ai')) {
      return makeDescriptor('openrouter', false);
    }
    if (host.includes('siliconflow')) {
      return makeDescriptor('siliconflow', false);
    }
    if (isLocalOrLanHost(host)) {
      return makeDescriptor('ollama', false);
    }
  }

  // Tier 3: Unknown relay + custom model alias
  return makeDescriptor('relay', Boolean(host), host);
}
