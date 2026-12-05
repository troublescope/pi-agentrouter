import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AGENTROUTER_MODEL_IDS,
  AGENTROUTER_ORIGIN,
  AGENTROUTER_PROBE_TARGETS,
  PROBE_USER_AGENT,
} from "../catalog/blueprints.ts";
import {
  AGENTROUTER_DIR,
  cacheDiscountFor,
  computeCacheHitRate,
  getCacheConfig,
  getSessionCacheStats,
  type CacheConfig,
  type SessionCacheStats,
} from "../framing/cache.ts";
import { isRecord } from "../framing/helpers.ts";

const PRICING_URL = `${AGENTROUTER_ORIGIN}/api/pricing`;
const USAGE_URL = `${AGENTROUTER_ORIGIN}/v1/dashboard/billing/usage`;
const REQUEST_TIMEOUT_MS = 20_000;

const PRICING_CACHE_FILE = join(AGENTROUTER_DIR, ".agentrouter-pricing.json");
const SESSIONS_DIR = join(AGENTROUTER_DIR, "sessions");

/**
 * Pricing is stable on a daily scale, so a 24h snapshot is enough. The snapshot
 * exists because registerProvider() runs synchronously and cannot await a
 * network call; /agentrouter status always fetches live.
 */
export const PRICING_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Input price = model_ratio x BASE_UNIT; output = model_ratio x completion_ratio x BASE_UNIT.
 * Cross-checked against the live endpoint: claude-opus-4-8 (ratio 4, completion 5)
 * resolves to $8.00 / $40.00 per million tokens.
 */
const BASE_UNIT_USD_PER_MILLION = 2;

export interface PricingEntry {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface PricingCache {
  fetchedAt: number;
  prices: Record<string, PricingEntry>;
}

export interface ProbeResult {
  id: string;
  api: string;
  state: "ready" | "quota" | "error";
  detail: string;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface StatusRow {
  id: string;
  api: string;
  state: ProbeResult["state"];
  detail: string;
  price: PricingEntry | null;
}

export interface StatusReport {
  /** No key configured: every other field is empty and the panel says so. */
  keyMissing: boolean;
  rows: StatusRow[];
  pricingNote: string;
  /** "live" = endpoint answered, "stale" = 24h snapshot reused, "missing" = neither. */
  pricingState: "live" | "stale" | "missing";
}

export interface UsageModelRow {
  model: string;
  usage: UsageTotals;
  cost: number | null;
}

export interface UsageReport {
  month: string;
  providerTotal: string;
  providerTotalState: "ok" | "unavailable";
  localFiles: number;
  localRecords: number;
  sinceDate: string;
  rows: UsageModelRow[];
  totalCost: number;
  fullyPriced: boolean;
}

export interface CacheStatsModelRow {
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  hitRate: number;
  savedUsd: number | null;
}

export interface CacheStatsReport {
  config: CacheConfig;
  session: SessionCacheStats;
  sessionHitRate: number;
  sessionReqHitRate: number;
  sessionSavedUsd: number;
  month: string;
  sinceDate: string;
  localFiles: number;
  localRecords: number;
  monthlyInput: number;
  monthlyCacheRead: number;
  monthlyCacheWrite: number;
  monthlyHitRate: number;
  monthlyUncachedUsd: number;
  monthlySavedUsd: number;
  monthlyRows: CacheStatsModelRow[];
}

export type ProbeTarget = { id: string; api: string; baseUrl: string };

function numOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/* ------------------------------------------------------------------ *
 * Pricing
 * ------------------------------------------------------------------ */

/**
 * Maps the public /api/pricing payload to USD per million tokens.
 * Entries without a usable ratio are skipped rather than guessed at.
 */
export function parsePricing(payload: unknown): Map<string, PricingEntry> {
  const list = isRecord(payload) ? payload.data : undefined;
  const out = new Map<string, PricingEntry>();
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const id = raw.model_name;
    const ratio = numOrNull(raw.model_ratio);
    if (typeof id !== "string" || ratio === null) continue;
    const completion = numOrNull(raw.completion_ratio) ?? 1;
    out.set(id, {
      inputPerMillion: ratio * BASE_UNIT_USD_PER_MILLION,
      outputPerMillion: ratio * completion * BASE_UNIT_USD_PER_MILLION,
    });
  }
  return out;
}

/** The billing endpoint reports cents, following the OpenAI billing convention. */
export function centsToUsd(cents: number): number {
  return cents / 100;
}

export function readPricingCache(): PricingCache | null {
  try {
    const parsed = JSON.parse(readFileSync(PRICING_CACHE_FILE, "utf8")) as PricingCache;
    if (typeof parsed?.fetchedAt !== "number" || !isRecord(parsed.prices)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePricingCache(prices: Map<string, PricingEntry>): void {
  try {
    mkdirSync(AGENTROUTER_DIR, { recursive: true });
    const cache: PricingCache = { fetchedAt: Date.now(), prices: Object.fromEntries(prices) };
    writeFileSync(PRICING_CACHE_FILE, JSON.stringify(cache, null, 2));
  } catch {
    // The snapshot is a convenience; a failed write must not break a command.
  }
}

async function fetchPricing(): Promise<Map<string, PricingEntry>> {
  const res = await fetch(PRICING_URL, {
    headers: { "User-Agent": "pi-code" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`pricing request failed (HTTP ${res.status})`);
  return parsePricing(await res.json());
}

/* ------------------------------------------------------------------ *
 * API key
 * ------------------------------------------------------------------ */

/**
 * Mirrors how pi resolves the provider key: environment first, then auth.json.
 * Only a length is ever reported back to the user, never the key itself.
 */
export function readApiKey(): string | null {
  const fromEnv = process.env.AGENTROUTER_API_KEY;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  try {
    const auth = JSON.parse(readFileSync(join(AGENTROUTER_DIR, "auth.json"), "utf8")) as Record<string, unknown>;
    const entry = auth.agentrouter;
    const key = typeof entry === "string" ? entry : isRecord(entry) ? entry.key ?? entry.apiKey : undefined;
    return typeof key === "string" && key.trim() ? key.trim() : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * Quota probing
 * ------------------------------------------------------------------ */

/**
 * Builds the probe request for a model using that model's own api and base URL,
 * so the probe exercises the same path pi uses at runtime. Probing every model
 * through chat/completions would report on an endpoint the model never uses.
 */
export function buildProbeRequest(
  target: { id: string; api: string; baseUrl: string },
  apiKey: string,
): { url: string; headers: Record<string, string>; body: string } {
  const base = target.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
    "User-Agent": PROBE_USER_AGENT,
  };

  if (target.api === "anthropic-messages") {
    headers["anthropic-version"] = "2023-06-01";
    return {
      url: `${base}/v1/messages`,
      headers,
      body: JSON.stringify({
        model: target.id,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      }),
    };
  }

  if (target.api === "openai-responses") {
    return {
      url: `${base}/responses`,
      headers,
      body: JSON.stringify({ model: target.id, input: "ping", max_output_tokens: 16 }),
    };
  }

  return {
    url: `${base}/chat/completions`,
    headers,
    body: JSON.stringify({
      model: target.id,
      max_tokens: 1,
      messages: [{ role: "user", content: "ping" }],
    }),
  };
}

function extractErrorMessage(text: string): string | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed)) {
      if (typeof parsed.message === "string") return parsed.message;
      const error = parsed.error;
      if (isRecord(error) && typeof error.message === "string") return error.message;
      if (typeof error === "string") return error;
    }
  } catch {
    // Non-JSON error bodies fall through to the raw snippet.
  }
  const snippet = text.trim().replace(/\s+/g, " ");
  return snippet ? snippet.slice(0, 120) : null;
}

async function probeModel(target: ProbeTarget, apiKey: string): Promise<ProbeResult> {
  const probe = buildProbeRequest(target, apiKey);
  try {
    const res = await fetch(probe.url, {
      method: "POST",
      headers: probe.headers,
      body: probe.body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.ok) return { id: target.id, api: target.api, state: "ready", detail: "ready" };
    const text = await res.text();
    if (res.status === 402) {
      return { id: target.id, api: target.api, state: "quota", detail: "quota exhausted (402)" };
    }
    const message = extractErrorMessage(text);
    return {
      id: target.id,
      api: target.api,
      state: "error",
      detail: message ? `HTTP ${res.status}: ${message}` : `HTTP ${res.status}`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { id: target.id, api: target.api, state: "error", detail: message };
  }
}

/* ------------------------------------------------------------------ *
 * Session usage
 * ------------------------------------------------------------------ */

/**
 * Walks the session tree, looking for usage-shaped objects. The reader is
 * deliberately schema-tolerant: it does not assume how pi nests messages, only
 * that a usage object carries numeric `input` and `output`, and that an
 * AgentRouter model id appears in the same entry.
 */
export function findUsage(node: unknown, depth = 0): UsageTotals | null {
  if (depth > 8) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findUsage(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (!isRecord(node)) return null;

  const input = numOrNull(node.input);
  const output = numOrNull(node.output);
  if (input !== null && output !== null) {
    return {
      input,
      output,
      cacheRead: numOrNull(node.cacheRead) ?? numOrNull(node.cache_read_input_tokens) ?? 0,
      cacheWrite: numOrNull(node.cacheWrite) ?? numOrNull(node.cache_creation_input_tokens) ?? 0,
    };
  }

  for (const value of Object.values(node)) {
    const hit = findUsage(value, depth + 1);
    if (hit) return hit;
  }
  return null;
}

export function findModel(node: unknown, depth = 0, ids: ReadonlySet<string> = AGENTROUTER_MODEL_IDS): string | null {
  if (depth > 8) return null;
  if (typeof node === "string") return ids.has(node) ? node : null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findModel(item, depth + 1, ids);
      if (hit) return hit;
    }
    return null;
  }
  if (!isRecord(node)) return null;
  for (const value of Object.values(node)) {
    const hit = findModel(value, depth + 1, ids);
    if (hit) return hit;
  }
  return null;
}

function listFiles(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 4) return out;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const full = join(dir, name);
    try {
      if (statSync(full).isDirectory()) listFiles(full, out, depth + 1);
      else out.push(full);
    } catch {
      // Unreadable entries are skipped rather than aborting the scan.
    }
  }
  return out;
}

export interface SessionScan {
  files: number;
  records: number;
  byModel: Map<string, UsageTotals>;
}

/**
 * Aggregates usage for the current month. /api/pricing is gateway-wide, and
 * AgentRouter's per-request log is only reachable with a browser session, so
 * local sessions are the cookie-free source for the per-model breakdown.
 */
export function scanSessions(sinceMs: number, filter?: (file: string) => boolean, modelIds?: ReadonlySet<string>): SessionScan {
  const byModel = new Map<string, UsageTotals>();
  let files = 0;
  let records = 0;

  for (const file of listFiles(SESSIONS_DIR)) {
    let modified = 0;
    try {
      modified = statSync(file).mtimeMs;
    } catch {
      continue;
    }
    if (modified < sinceMs) continue;
    if (filter && !filter(file)) continue;

    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    files++;

    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const usage = findUsage(parsed);
      if (!usage) continue;
      const model = findModel(parsed, 0, modelIds);
      if (!model) continue;

      records++;
      const total = byModel.get(model) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      total.input += usage.input;
      total.output += usage.output;
      total.cacheRead += usage.cacheRead;
      total.cacheWrite += usage.cacheWrite;
      byModel.set(model, total);
    }
  }

  return { files, records, byModel };
}

/* ------------------------------------------------------------------ *
 * Formatting helpers
 * ------------------------------------------------------------------ */

export function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

export function tokens(value: number): string {
  return value.toLocaleString("en-US");
}

export function pct(value: number): string {
  return `${value.toFixed(1)}%`;
}

function monthStartMs(now = new Date()): number {
  return new Date(now.getFullYear(), now.getMonth(), 1).getTime();
}

function monthLabel(now = new Date()): string {
  return now.toLocaleDateString("en-US", { month: "long", year: "numeric" });
}

function isoDate(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function costOf(usage: UsageTotals, price: PricingEntry | undefined): number | null {
  if (!price) return null;
  return (usage.input / 1_000_000) * price.inputPerMillion
    + (usage.output / 1_000_000) * price.outputPerMillion;
}

/* ------------------------------------------------------------------ *
 * Reports
 * ------------------------------------------------------------------ */

export async function buildStatusReport(
  apiKey: string | null,
  targets: readonly ProbeTarget[] = AGENTROUTER_PROBE_TARGETS,
): Promise<StatusReport> {
  if (!apiKey) {
    return {
      keyMissing: true,
      rows: [],
      pricingNote: "no API key — set AGENTROUTER_API_KEY or run /login agentrouter",
      pricingState: "missing",
    };
  }

  let prices = new Map<string, PricingEntry>();
  let pricingNote = `live, refreshed now (snapshot TTL ${PRICING_TTL_MS / 3_600_000}h)`;
  let pricingState: StatusReport["pricingState"] = "live";
  try {
    prices = await fetchPricing();
    writePricingCache(prices);
  } catch (error) {
    const cached = readPricingCache();
    prices = new Map(Object.entries(cached?.prices ?? {}));
    const message = error instanceof Error ? error.message : String(error);
    pricingState = cached ? "stale" : "missing";
    pricingNote = cached
      ? `snapshot of ${new Date(cached.fetchedAt).toISOString()} (live fetch failed: ${message})`
      : `unavailable (${message})`;
  }

  const results = await Promise.all(targets.map((t) => probeModel(t, apiKey)));
  return {
    keyMissing: false,
    rows: results.map((r) => ({ ...r, price: prices.get(r.id) ?? null })),
    pricingNote,
    pricingState,
  };
}

export async function buildUsageReport(
  apiKey: string | null,
  modelIds?: ReadonlySet<string>,
): Promise<UsageReport> {
  const now = new Date();
  let providerTotal = "unavailable (no API key)";
  let providerTotalState: "ok" | "unavailable" = "unavailable";

  if (apiKey) {
    const url = `${USAGE_URL}?start_date=${isoDate(new Date(now.getFullYear(), now.getMonth(), 1))}`
      + `&end_date=${isoDate(now)}`;
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${apiKey}`, "User-Agent": PROBE_USER_AGENT },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        providerTotal = `unavailable (HTTP ${res.status})`;
      } else {
        const payload = (await res.json()) as unknown;
        const cents = isRecord(payload) ? numOrNull(payload.total_usage) : null;
        if (cents !== null) {
          providerTotal = usd(centsToUsd(cents));
          providerTotalState = "ok";
        } else {
          providerTotal = "unavailable (unexpected payload)";
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      providerTotal = `unavailable (${message})`;
    }
  }

  const cached = readPricingCache();
  const prices = new Map(Object.entries(cached?.prices ?? {}));
  const scan = scanSessions(monthStartMs(now), undefined, modelIds);

  let totalCost = 0;
  let fullyPriced = true;
  const ranked = [...scan.byModel.entries()].sort(
    (a, b) => (costOf(b[1], prices.get(b[0])) ?? 0) - (costOf(a[1], prices.get(a[0])) ?? 0),
  );

  const rows: UsageModelRow[] = [];
  for (const [model, usage] of ranked) {
    const cost = costOf(usage, prices.get(model));
    if (cost === null) fullyPriced = false;
    else totalCost += cost;
    rows.push({ model, usage, cost });
  }

  return {
    month: monthLabel(now),
    providerTotal,
    providerTotalState,
    localFiles: scan.files,
    localRecords: scan.records,
    sinceDate: isoDate(new Date(monthStartMs(now))),
    rows,
    totalCost,
    fullyPriced,
  };
}

export function estimateSavedUsd(
  model: string,
  cacheReadTokens: number,
  prices: ReadonlyMap<string, PricingEntry>,
): { uncachedUsd: number; savedUsd: number } | null {
  const price = prices.get(model);
  if (!price) return null;
  const uncachedUsd = (cacheReadTokens / 1_000_000) * price.inputPerMillion;
  return {
    uncachedUsd,
    savedUsd: uncachedUsd * cacheDiscountFor(model),
  };
}

export function estimateSessionSavingsUsd(stats: SessionCacheStats = getSessionCacheStats()): number {
  const cached = readPricingCache();
  const prices = new Map(Object.entries(cached?.prices ?? {}));
  let total = 0;
  for (const [model, entry] of Object.entries(stats.byModel)) {
    const est = estimateSavedUsd(model, entry.cacheReadTokens, prices);
    if (est) total += est.savedUsd;
  }
  return total;
}

export function buildCacheStatsReport(modelIds?: ReadonlySet<string>, now = new Date()): CacheStatsReport {
  const config = getCacheConfig();
  const session = getSessionCacheStats();
  const sessionHitRate = computeCacheHitRate(session.cacheReadTokens, session.inputTokens);
  const sessionReqHitRate = session.requests > 0 ? (session.hits / session.requests) * 100 : 0;

  const cachedPricing = readPricingCache();
  const prices = new Map(Object.entries(cachedPricing?.prices ?? {}));
  let sessionSavedUsd = 0;
  for (const [model, entry] of Object.entries(session.byModel)) {
    const est = estimateSavedUsd(model, entry.cacheReadTokens, prices);
    if (est) sessionSavedUsd += est.savedUsd;
  }

  const sinceMs = monthStartMs(now);
  const scan = scanSessions(sinceMs, undefined, modelIds);

  let monthlyInput = 0;
  let monthlyCacheRead = 0;
  let monthlyCacheWrite = 0;
  let monthlyUncachedUsd = 0;
  let monthlySavedUsd = 0;
  const monthlyRows: CacheStatsModelRow[] = [];

  for (const [model, usage] of scan.byModel.entries()) {
    monthlyInput += usage.input;
    monthlyCacheRead += usage.cacheRead;
    monthlyCacheWrite += usage.cacheWrite;
    const est = estimateSavedUsd(model, usage.cacheRead, prices);
    if (est) {
      monthlyUncachedUsd += est.uncachedUsd;
      monthlySavedUsd += est.savedUsd;
    }
    monthlyRows.push({
      model,
      input: usage.input,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      hitRate: computeCacheHitRate(usage.cacheRead, usage.input),
      savedUsd: est ? est.savedUsd : null,
    });
  }

  monthlyRows.sort((a, b) => b.cacheRead - a.cacheRead || b.input - a.input);

  return {
    config,
    session,
    sessionHitRate,
    sessionReqHitRate,
    sessionSavedUsd,
    month: monthLabel(now),
    sinceDate: isoDate(new Date(sinceMs)),
    localFiles: scan.files,
    localRecords: scan.records,
    monthlyInput,
    monthlyCacheRead,
    monthlyCacheWrite,
    monthlyHitRate: computeCacheHitRate(monthlyCacheRead, monthlyInput),
    monthlyUncachedUsd,
    monthlySavedUsd,
    monthlyRows,
  };
}
