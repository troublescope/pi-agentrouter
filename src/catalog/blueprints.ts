import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export const AGENTROUTER_ORIGIN = "https://agentrouter.org";

/**
 * AgentRouter's WAF rejects unknown clients (HTTP 401 unauthorized_client_error)
 * on /v1/* paths, so probes and billing calls must present the same impersonated
 * client identity the provider itself uses at runtime.
 */
export const PROBE_USER_AGENT = "codex_cli_rs/0.101.0";

/**
 * pi reads `compat` from the MODEL entry only — provider-level compat is ignored
 * for extension-registered providers (it is merged only for models.json).
 * Single source of truth, spread into every model below.
 *
 * Declared in full so this provider works without pi-auto-compat:
 * - sendSessionAffinityHeaders defaults to false — on openai-completions it is the
 *   only reason prompt-cache affinity headers get sent at all.
 * - supportsLongCacheRetention is detection-based on openai-completions; pinning it
 *   matches what pi-auto-compat would otherwise inject via modelOverrides.
 */
export const AGENTROUTER_COMPAT = {
  supportsDeveloperRole: false,
  sendSessionAffinityHeaders: true,
  supportsLongCacheRetention: true,
} as const;

/**
 * AgentRouter's edge rejects unknown clients ("unauthorized client detected"), so the
 * discovery probe must present the same codex_cli_rs identity the chat calls use.
 */
export const AGENTROUTER_CLIENT_HEADERS = {
  "Originator": "codex_cli_rs",
  "User-Agent": "codex_cli_rs/0.101.0 (Mac OS 26.0.1; arm64) Apple_Terminal/464",
  "Version": "0.101.0",
} as const;

/**
 * Verified wire configs keyed by model id. VISIBILITY comes from the live /v1/models
 * catalog on refresh; these blueprints only decide how each visible model talks.
 * Ids the service delists disappear from /model; ids that return keep their quirks.
 */
export const MODEL_BLUEPRINTS: Record<string, ProviderModelConfig> = {
  "gpt-6-astra": {
    id: "gpt-6-astra",
    name: "GPT-6 Astra (AgentRouter)",
    // Chat Completions rejects function tools with reasoning for this model.
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    // Provisional limits based on GPT-5.6 Sol; update when AgentRouter confirms Astra's limits.
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "gpt-5.6-sol": {
    id: "gpt-5.6-sol",
    name: "GPT-5.6 Sol (AgentRouter)",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "gpt-6.1-sol": {
    id: "gpt-6.1-sol",
    name: "GPT-6.1 Sol (AgentRouter)",
    // Like Astra, the 6.1 Sol rejects /v1/chat/completions ("please use /v1/responses instead").
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "gpt-6.2-sol": {
    id: "gpt-6.2-sol",
    name: "GPT-6.2 Sol (AgentRouter)",
    // Rejects /v1/chat/completions ("please use /v1/responses instead").
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "deepseek-v4-flash": {
    id: "deepseek-v4-flash",
    name: "DeepSeek V4 Flash (AgentRouter)",
    reasoning: true,
    // AgentRouter backend rejects images for this model ("This model does not support image")
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 8192,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: {
      ...AGENTROUTER_COMPAT,
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
    },
  },
  "deepseek-v4.1-flash": {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash (AgentRouter)",
    reasoning: true,
    // Unlike v4-flash, v4.1-flash accepts image_url blocks on /v1/chat/completions.
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 8192,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: {
      ...AGENTROUTER_COMPAT,
      requiresReasoningContentOnAssistantMessages: true,
      thinkingFormat: "deepseek",
    },
  },
  "gemini-4-carbon": {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon (AgentRouter)",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 65536,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "gemini-4-neon": {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon (AgentRouter)",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 65536,
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  "glm-5.3": {
    id: "glm-5.3",
    name: "GLM 5.3 (AgentRouter)",
    reasoning: true,
    // AgentRouter backend is text-only here: image_url blocks get
    // "***.***.type 参数非法，取值范围 ['text']" 400 errors
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 131072,
    maxTokens: 8192,
    // Backend only accepts low/high/max (always-on thinking)
    thinkingLevelMap: {
      low: "low",
      medium: "high",
      high: "high",
      xhigh: "max",
    },
    compat: { ...AGENTROUTER_COMPAT },
  },
  // Claude models ride the Anthropic Messages API via per-model overrides
  "claude-opus-4-8": {
    id: "claude-opus-4-8",
    name: "Claude Opus 4.8 (AgentRouter)",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
    api: "anthropic-messages",
    baseUrl: "https://agentrouter.org",
    headers: {
      "User-Agent": "claude-cli/2.1.158 (external, sdk-cli)",
      "anthropic-version": "2023-06-01",
      "anthropic-beta":
        "claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24,redact-thinking-2026-02-12",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-app": "cli",
    },
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: {
      ...AGENTROUTER_COMPAT,
      cacheControlFormat: "anthropic",
      // pi ships adaptive thinking in the metadata of real Claude models; on a
      // proxy model it must be declared or pi falls back to budget thinking.
      forceAdaptiveThinking: true,
    },
  },
  "claude-opus-5": {
    id: "claude-opus-5",
    name: "Claude Opus 5 (AgentRouter)",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200000,
    maxTokens: 8192,
    api: "anthropic-messages",
    baseUrl: "https://agentrouter.org",
    headers: {
      "User-Agent": "claude-cli/2.1.158 (external, sdk-cli)",
      "anthropic-version": "2023-06-01",
      "anthropic-beta":
        "claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24,redact-thinking-2026-02-12",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-app": "cli",
    },
    thinkingLevelMap: {
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
    compat: {
      ...AGENTROUTER_COMPAT,
      cacheControlFormat: "anthropic",
      forceAdaptiveThinking: true,
    },
  },
};

/** Catalog snapshot confirmed live on 2026-12-05; served until the first successful probe. */
export const STATIC_MODEL_IDS = ["deepseek-v4.1-flash", "gpt-6.2-sol"] as const;

/**
 * Probe targets mirror the provider's live catalog snapshot (the /agentrouter handler
 * overrides this with the model registry when live models are available).
 */
export const AGENTROUTER_PROBE_TARGETS = [
  { id: "deepseek-v4.1-flash", api: "openai-completions", baseUrl: `${AGENTROUTER_ORIGIN}/v1` },
  { id: "gpt-6.2-sol", api: "openai-responses", baseUrl: `${AGENTROUTER_ORIGIN}/v1` },
] as const;

/** Delisted or group-gated models still recognized in pricing/historical session files. */
export const RETIRED_MODEL_IDS = [
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-6.1-sol",
  "deepseek-v4-flash",
  "glm-5.3",
  "claude-opus-4-8",
  "claude-opus-5",
  "gemini-4-carbon",
  "gemini-4-neon",
] as const;

export const AGENTROUTER_MODEL_IDS = new Set<string>([
  ...AGENTROUTER_PROBE_TARGETS.map((t) => t.id),
  ...RETIRED_MODEL_IDS,
]);

export function blueprintFor(id: string): ProviderModelConfig {
  const known = MODEL_BLUEPRINTS[id];
  if (known) return { ...known };
  return {
    id,
    name: `${id} (AgentRouter)`,
    reasoning: true,
    // Unverified catalog entries stay text-only: a wrong image claim fails the
    // first request, a missing one only narrows input.
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 272000,
    maxTokens: 16384,
    compat: { ...AGENTROUTER_COMPAT },
  };
}
