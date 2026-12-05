/**
 * AgentRouter Provider Extension for pi
 *
 * Registers AgentRouter (https://agentrouter.org) as a single custom provider
 * whose catalog is discovered live from GET /v1/models on every pi model refresh (startup and
 * right after /login). Verified per-model wire configs live in MODEL_BLUEPRINTS; catalog ids
 * without a blueprint get a conservative text-only default. When the probe cannot run
 * (offline, missing key, WAF) the snapshot in STATIC_MODEL_IDS is served instead.
 *
 * Setup:
 *   1. /login agentrouter  (or set AGENTROUTER_API_KEY)
 *   2. /model → every model the account's /v1/models catalog lists
 */

import type { ExtensionAPI, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import {
  AGENTROUTER_CLIENT_HEADERS,
  MODEL_BLUEPRINTS,
  STATIC_MODEL_IDS,
  blueprintFor,
} from "./catalog/blueprints.ts";
import { probeLiveModels } from "./catalog/probe.ts";
import { estimateSessionSavingsUsd, pct, tokens, usd } from "./commands/api.ts";
import { registerAgentRouterCommands } from "./commands/index.ts";
import {
  applyCachePolicy,
  bumpCacheEpoch,
  cacheDiscountFor,
  computeCacheHitRate,
  getCacheConfig,
  getCacheEpoch,
  getSessionCacheStats,
  recordCacheUsage,
  resetCacheEpoch,
  resetSessionCacheStats,
  setCacheConfig,
  type CacheConfig,
  type CacheMode,
  type SessionCacheStats,
} from "./framing/cache.ts";
import { isRecord } from "./framing/helpers.ts";
import {
  WAF_BLOCK_RE,
  applyPoisonRedaction,
  claimWafNotification,
  isAgentRouterCall,
  isSensitiveWafBlock,
  isWafExhausted,
  markWafEscalation,
  patchAgentRouterPayload,
  resetWafNotification,
  retryableMessage,
  sanitizeInPlace,
  stripResponseItemIds,
} from "./framing/sanitize.ts";
import {
  TRANSLATE_ENABLED,
  applyTranslation,
  requestTranslation,
  translatorCandidates,
  wasTranslateTried,
  type TranslatorContext,
} from "./framing/translate.ts";

export {
  MODEL_BLUEPRINTS,
  blueprintFor,
  bumpCacheEpoch,
  cacheDiscountFor,
  getCacheConfig,
  getCacheEpoch,
  getSessionCacheStats,
  recordCacheUsage,
  resetCacheEpoch,
  resetSessionCacheStats,
  setCacheConfig,
  stripResponseItemIds,
  type CacheConfig,
  type CacheMode,
  type SessionCacheStats,
};

function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return tokens(value);
}

function formatCacheStatusLine(
  theme: Theme | undefined,
  mode: CacheMode,
  hitRate: number,
  cacheReadTokens: number,
  savedUsd: number,
): string {
  const fg = (color: ThemeColor, text: string) => theme?.fg(color, text) ?? text;
  const rateColor = hitRate >= 70 ? "success" : hitRate > 0 ? "warning" : "text";
  const parts = [
    `${fg("accent", "◆")} ${fg("text", "cache")}`,
    fg("text", theme?.bold(mode) ?? mode),
    `${fg(rateColor, pct(hitRate))} ${fg("text", `(${compactTokens(cacheReadTokens)} read)`)}`,
  ];
  if (savedUsd > 0) {
    parts.push(fg("success", `${usd(savedUsd)} saved`));
  }
  return parts.join(fg("text", " · "));
}
const AZURE_RESOURCE_RE = /different Azure OpenAI resource/i;
const MAX_AZURE_FAILOVER_RETRIES = 2;
let azureFailoverRetries = 0;

export default function (pi: ExtensionAPI) {
  pi.registerProvider("agentrouter", {
    baseUrl: "https://agentrouter.org/v1",
    apiKey: "$AGENTROUTER_API_KEY",
    api: "openai-completions",
    headers: { ...AGENTROUTER_CLIENT_HEADERS },
    // Served until pi's first refreshModels phase replaces it with the live catalog.
    models: STATIC_MODEL_IDS.map(blueprintFor),
    refreshModels: async (context) => {
      const credential = context.credential;
      const apiKey =
        credential?.type === "api_key" && credential.key
          ? credential.key
          : process.env.AGENTROUTER_API_KEY;
      if (!context.allowNetwork || !apiKey) return STATIC_MODEL_IDS.map(blueprintFor);
      return probeLiveModels(apiKey, context.signal);
    },
  });

  registerAgentRouterCommands(pi);

  pi.on("model_select", async ({ model, source }, ctx) => {
    if (model.provider !== "agentrouter" || (source !== "set" && source !== "cycle")) return;

    // Use Pi's settings writer so startup keeps honoring CLI and project overrides.
    const { SettingsManager } = await import("@earendil-works/pi-coding-agent");
    const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: false });
    const { defaultProvider, defaultModel } = settings.getGlobalSettings();
    if (defaultProvider === model.provider && defaultModel === model.id) return;

    settings.setDefaultModelAndProvider(model.provider, model.id);
    await settings.flush();
    for (const { error } of settings.drainErrors()) {
      ctx.ui.notify(`Could not save the AgentRouter default model: ${error.message}`, "warning");
    }
  });

  // Prune broken error messages from context so failed turns don't pollute future turns
  pi.on("context", (event, ctx) => {
    const provider = ctx.model?.provider;
    if (provider && !provider.toLowerCase().includes("agentrouter")) return;
    const filtered = event.messages.filter((m) => {
      if (m.role === "assistant" && m.stopReason === "error") return false;
      return true;
    });
    if (filtered.length !== event.messages.length) {
      return { messages: filtered };
    }
  });

  // Clone message trees, including nested tool calls, before sanitizing/redacting.
  pi.on("before_provider_request", async (event, ctx) => {
    if (!event.payload) return;
    const model = ctx.model as { provider?: string; baseUrl?: string; api?: string } | undefined;
    if (!isAgentRouterCall(event.payload, model?.provider, model?.baseUrl)) return;
    const payload = event.payload as Record<string, unknown>;
    if (Array.isArray(payload.messages)) payload.messages = structuredClone(payload.messages);
    if (Array.isArray(payload.input)) payload.input = structuredClone(payload.input);
    // After the clone: the strip deletes ids from items pi may still hold.
    if (model?.api === "openai-responses") stripResponseItemIds(payload);
    if (Array.isArray(payload.system)) payload.system = structuredClone(payload.system);
    sanitizeInPlace(payload);
    applyPoisonRedaction(payload);
    // Runs after redaction (the redacted turn is gone, so there is nothing to
    // translate there) and before framing, so the translated text is what gets
    // framed — and framed with the reply-in-Indonesian preamble variant.
    await applyTranslation(payload, ctx as TranslatorContext);
    patchAgentRouterPayload(payload);
    applyCachePolicy(payload, model?.api, getCacheConfig());
  });

  // Session affinity headers follow the same cache policy: stripped when cache is off,
  // or on Responses API in simple mode (stateless failover). On Azure failover retry,
  // rotate sticky session headers by appending the current cache epoch.
  pi.on("before_provider_headers", (event, ctx) => {
    const model = ctx.model as { provider?: string; api?: string } | undefined;
    if (!model?.provider?.toLowerCase().includes("agentrouter")) return;
    const cache = getCacheConfig();
    if (!cache.enabled || (cache.mode === "simple" && model.api === "openai-responses")) {
      event.headers["session_id"] = null;
      event.headers["x-client-request-id"] = null;
      return;
    }
    const epoch = getCacheEpoch();
    if (epoch > 0 && model.api === "openai-responses") {
      if (typeof event.headers["session_id"] === "string") {
        event.headers["session_id"] = `${event.headers["session_id"]}-e${epoch}`;
      }
      if (typeof event.headers["x-client-request-id"] === "string") {
        event.headers["x-client-request-id"] = `${event.headers["x-client-request-id"]}-e${epoch}`;
      }
    }
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message as Record<string, unknown>;
    const provider = (typeof message.provider === "string" ? message.provider : undefined) ?? ctx.model?.provider;
    if (message.role === "assistant" && message.stopReason !== "error") {
      resetWafNotification();
      azureFailoverRetries = 0;
      if (provider?.toLowerCase().includes("agentrouter") && isRecord(message.usage)) {
        const modelName =
          (typeof message.model === "string" ? message.model : undefined)
          ?? (ctx.model as { id?: string } | undefined)?.id
          ?? "unknown";
        recordCacheUsage(modelName, message.usage);
        if (ctx.hasUI && typeof ctx.ui?.setStatus === "function") {
          const stats = getSessionCacheStats();
          const hitRate = computeCacheHitRate(stats.cacheReadTokens, stats.inputTokens);
          const savedUsd = estimateSessionSavingsUsd(stats);
          const cache = getCacheConfig();
          const line = formatCacheStatusLine(
            ctx.ui.theme,
            cache.mode,
            hitRate,
            stats.cacheReadTokens,
            savedUsd,
          );
          ctx.ui.setStatus("agentrouter-cache", line);
        }
      }
    }
    if (message.role !== "assistant" || message.stopReason !== "error") return;
    if (!provider?.toLowerCase().includes("agentrouter")) return;

    const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : "";
    const cache = getCacheConfig();
    if (
      AZURE_RESOURCE_RE.test(errorMessage)
      && cache.enabled
      && cache.mode !== "simple"
      && azureFailoverRetries < MAX_AZURE_FAILOVER_RETRIES
    ) {
      azureFailoverRetries += 1;
      bumpCacheEpoch();
      ctx.ui.notify(
        "AgentRouter Azure resource failover detected. Rotating cache key and retrying automatically.",
        "warning",
      );
      return retryableMessage(message, errorMessage);
    }

    if (!WAF_BLOCK_RE.test(errorMessage)) return;
    markWafEscalation(errorMessage);
    if (isWafExhausted()) {
      // Nothing left to hide, so the newest turn is the trigger. Redaction of
      // the newest turn would delete the user's actual request, so translate it
      // instead: same meaning, English surface — which is what the WAF gates on.
      if (TRANSLATE_ENABLED && !wasTranslateTried() && translatorCandidates(ctx as TranslatorContext).length > 0) {
        requestTranslation();
        if (claimWafNotification()) {
          ctx.ui.notify(
            "AgentRouter content filter blocked the request. Translating your latest message to English " +
              "and retrying automatically (your session text stays untouched).",
            "warning",
          );
        }
        return retryableMessage(message, errorMessage);
      }
      if (claimWafNotification()) {
        ctx.ui.notify(
          "AgentRouter content filter keeps blocking even with earlier messages hidden. " +
            "Your latest message is likely the trigger — please rephrase (e.g. in English) or split it.",
          "warning",
        );
      }
      return;
    }
    if (claimWafNotification()) {
      const note = isSensitiveWafBlock()
        ? "Sensitive words detected in agent activity. Neutralizing previous leftovers so subsequent chats can proceed safely."
        : "AgentRouter content filter blocked the request. Retrying automatically with earlier messages hidden.";
      ctx.ui.notify(note, "warning");
    }
    return retryableMessage(message, errorMessage);
  });
}
