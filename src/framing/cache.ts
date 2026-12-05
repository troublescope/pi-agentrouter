import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { firstUserAnchor, isRecord } from "./helpers.ts";

export const AGENTROUTER_DIR = join(homedir(), ".pi", "agent");
const CACHE_CONFIG_FILE = join(AGENTROUTER_DIR, ".agentrouter-cache.json");

export type CacheMode = "simple" | "medium" | "hard";

export interface CacheConfig {
  enabled: boolean;
  mode: CacheMode;
}

export interface ModelCacheStats {
  requests: number;
  hits: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface SessionCacheStats {
  requests: number;
  hits: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  byModel: Record<string, ModelCacheStats>;
}

const DEFAULT_CACHE_CONFIG: CacheConfig = { enabled: true, mode: "hard" };
let currentCacheConfig: CacheConfig | null = null;
let cacheEpoch = 0;

function emptyStats(): SessionCacheStats {
  return {
    requests: 0,
    hits: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    byModel: {},
  };
}

let sessionStats: SessionCacheStats = emptyStats();

export function isCacheMode(value: unknown): value is CacheMode {
  return value === "simple" || value === "medium" || value === "hard";
}

export function getCacheEpoch(): number {
  return cacheEpoch;
}

export function bumpCacheEpoch(): number {
  cacheEpoch += 1;
  return cacheEpoch;
}

export function resetCacheEpoch(): void {
  cacheEpoch = 0;
}

export function cacheDiscountFor(model: string): number {
  const id = model.toLowerCase();
  if (id.startsWith("gpt-") || id.startsWith("claude-") || id.startsWith("deepseek-")) {
    return 0.9;
  }
  return 0.75;
}

export function readCacheConfig(): CacheConfig {
  try {
    const parsed = JSON.parse(readFileSync(CACHE_CONFIG_FILE, "utf8")) as Partial<CacheConfig>;
    return {
      enabled: typeof parsed?.enabled === "boolean" ? parsed.enabled : DEFAULT_CACHE_CONFIG.enabled,
      mode: isCacheMode(parsed?.mode) ? parsed.mode : DEFAULT_CACHE_CONFIG.mode,
    };
  } catch {
    return { ...DEFAULT_CACHE_CONFIG };
  }
}

function writeCacheConfig(config: CacheConfig): void {
  try {
    mkdirSync(AGENTROUTER_DIR, { recursive: true });
    writeFileSync(CACHE_CONFIG_FILE, JSON.stringify(config, null, 2));
  } catch {
    // Best-effort persistence; in-memory state still applies for the session.
  }
}

export function getCacheConfig(): CacheConfig {
  if (!currentCacheConfig) currentCacheConfig = readCacheConfig();
  return { ...currentCacheConfig };
}

export function setCacheConfig(
  patch: Partial<CacheConfig>,
  options: { persist?: boolean } = {},
): CacheConfig {
  const prev = getCacheConfig();
  const next: CacheConfig = {
    enabled: typeof patch.enabled === "boolean" ? patch.enabled : prev.enabled,
    mode: isCacheMode(patch.mode) ? patch.mode : prev.mode,
  };
  currentCacheConfig = next;
  if (options.persist !== false) writeCacheConfig(next);
  return { ...next };
}

export function formatCacheSummary(config: CacheConfig = getCacheConfig()): string {
  return `${config.enabled ? "ON" : "OFF"} (${config.mode})`;
}

/**
 * Records token cache usage from a completed AgentRouter assistant message.
 */
export function recordCacheUsage(
  model: string,
  usage: {
    input?: unknown;
    cacheRead?: unknown;
    cacheWrite?: unknown;
    cache_read_input_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
  },
): void {
  const input = typeof usage.input === "number" && Number.isFinite(usage.input) ? usage.input : 0;
  const cacheRead =
    typeof usage.cacheRead === "number" && Number.isFinite(usage.cacheRead)
      ? usage.cacheRead
      : typeof usage.cache_read_input_tokens === "number" && Number.isFinite(usage.cache_read_input_tokens)
        ? usage.cache_read_input_tokens
        : 0;
  const cacheWrite =
    typeof usage.cacheWrite === "number" && Number.isFinite(usage.cacheWrite)
      ? usage.cacheWrite
      : typeof usage.cache_creation_input_tokens === "number" && Number.isFinite(usage.cache_creation_input_tokens)
        ? usage.cache_creation_input_tokens
        : 0;

  sessionStats.requests += 1;
  if (cacheRead > 0) sessionStats.hits += 1;
  sessionStats.inputTokens += input;
  sessionStats.cacheReadTokens += cacheRead;
  sessionStats.cacheWriteTokens += cacheWrite;

  const key = model || "unknown";
  const prev = sessionStats.byModel[key] ?? {
    requests: 0,
    hits: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  prev.requests += 1;
  if (cacheRead > 0) prev.hits += 1;
  prev.inputTokens += input;
  prev.cacheReadTokens += cacheRead;
  prev.cacheWriteTokens += cacheWrite;
  sessionStats.byModel[key] = prev;
}

export function getSessionCacheStats(): SessionCacheStats {
  const byModel: Record<string, ModelCacheStats> = {};
  for (const [k, v] of Object.entries(sessionStats.byModel)) {
    byModel[k] = { ...v };
  }
  return {
    ...sessionStats,
    byModel,
  };
}

export function resetSessionCacheStats(): void {
  sessionStats = emptyStats();
}

export function computeCacheHitRate(cacheReadTokens: number, inputTokens: number): number {
  const total = cacheReadTokens + inputTokens;
  return total > 0 ? (cacheReadTokens / total) * 100 : 0;
}

function systemPrefixOf(payload: Record<string, unknown>): string {
  const raw = payload.instructions ?? payload.system;
  if (typeof raw === "string") return raw.slice(0, 120);
  if (Array.isArray(raw) && isRecord(raw[0]) && typeof raw[0].text === "string") {
    return raw[0].text.slice(0, 120);
  }
  return "";
}

function deriveCacheKey(payload: Record<string, unknown>): string {
  const model = typeof payload.model === "string" ? payload.model : "agentrouter";
  const list = Array.isArray(payload.messages)
    ? payload.messages
    : Array.isArray(payload.input)
      ? payload.input
      : [];
  const seed = `${systemPrefixOf(payload)}|${firstUserAnchor(list)}`;
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = cacheEpoch > 0 ? `-e${cacheEpoch}` : "";
  return `ar-${model}-${(hash >>> 0).toString(36)}${suffix}`;
}

function stripAnthropicMessageCacheControl(payload: Record<string, unknown>): void {
  if (!Array.isArray(payload.messages)) return;
  for (const msg of payload.messages) {
    if (!isRecord(msg) || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (isRecord(block)) delete block.cache_control;
    }
  }
}

function stripAnthropicCacheControl(payload: Record<string, unknown>): void {
  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (isRecord(block)) delete block.cache_control;
    }
  }
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (isRecord(tool)) delete tool.cache_control;
    }
  }
  stripAnthropicMessageCacheControl(payload);
}

function pinLastBlockCacheControl(blocks: unknown[]): void {
  const lastBlock = blocks.findLast(isRecord);
  if (lastBlock) lastBlock.cache_control = { type: "ephemeral" };
}

function pinAnthropicContent(value: unknown, wrapString: boolean): unknown {
  if (Array.isArray(value)) {
    pinLastBlockCacheControl(value);
    return value;
  }
  if (wrapString && typeof value === "string" && value) {
    return [{ type: "text", text: value, cache_control: { type: "ephemeral" } }];
  }
  return value;
}

function applyAnthropicCachePolicy(payload: Record<string, unknown>, mode: CacheMode): void {
  const isHard = mode === "hard";
  // Strip stale message-level breakpoints first so total stays within Anthropic's 4-breakpoint cap.
  stripAnthropicMessageCacheControl(payload);

  if (payload.system !== undefined) {
    payload.system = pinAnthropicContent(payload.system, isHard);
  }
  if (Array.isArray(payload.tools) && payload.tools.length > 0) {
    pinLastBlockCacheControl(payload.tools);
  }
  if (!isHard || !Array.isArray(payload.messages) || payload.messages.length === 0) {
    return;
  }

  const targets = payload.messages.length >= 2
    ? [payload.messages.at(-2), payload.messages.at(-1)]
    : [payload.messages.at(-1)];
  for (const msg of targets) {
    if (isRecord(msg) && msg.content !== undefined) {
      msg.content = pinAnthropicContent(msg.content, true);
    }
  }
}

export function applyCachePolicy(
  payload: Record<string, unknown>,
  api: string | undefined,
  config: CacheConfig,
): void {
  if (!config.enabled) {
    delete payload.prompt_cache_key;
    delete payload.prompt_cache_retention;
    stripAnthropicCacheControl(payload);
    return;
  }

  if (config.mode === "simple") {
    // Simple mode: keep Responses API stateless to avoid Azure pool-failover mismatches,
    // while preserving completions/Anthropic caching as sent by pi.
    if (api === "openai-responses") {
      delete payload.prompt_cache_key;
      delete payload.prompt_cache_retention;
    }
    return;
  }

  if (api === "anthropic-messages") {
    applyAnthropicCachePolicy(payload, config.mode);
    return;
  }

  if (typeof payload.prompt_cache_key !== "string" || !payload.prompt_cache_key || cacheEpoch > 0) {
    payload.prompt_cache_key = deriveCacheKey(payload);
  }
  if (config.mode === "hard") {
    payload.prompt_cache_retention = "24h";
  } else {
    payload.prompt_cache_retention ??= "in_memory";
  }
}
