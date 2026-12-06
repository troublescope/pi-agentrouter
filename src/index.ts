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

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  AGENTROUTER_CLIENT_HEADERS,
  MODEL_BLUEPRINTS,
  STATIC_MODEL_IDS,
  blueprintFor,
} from "./catalog/blueprints.ts";
import { probeLiveModels } from "./catalog/probe.ts";
import { registerAgentRouterCommands } from "./commands/index.ts";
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
  resetSessionState,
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

export { MODEL_BLUEPRINTS, blueprintFor, stripResponseItemIds };

export default function (pi: ExtensionAPI) {
  // Static snapshot, served until pi's first refreshModels phase replaces it.
  const staticModels = () => STATIC_MODEL_IDS.map(blueprintFor);

  pi.registerProvider("agentrouter", {
    baseUrl: "https://agentrouter.org/v1",
    apiKey: "$AGENTROUTER_API_KEY",
    api: "openai-completions",
    headers: { ...AGENTROUTER_CLIENT_HEADERS },
    models: staticModels(),
    refreshModels: async (context) => {
      const credential = context.credential;
      const apiKey =
        credential?.type === "api_key" && credential.key
          ? credential.key
          : process.env.AGENTROUTER_API_KEY;
      if (!context.allowNetwork || !apiKey) return staticModels();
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

  // Prune failed error turns from context so they don't pollute future turns.
  // Keep any error turn that still carries usable content; only empty or
  // WAF-blocked turns are dropped, so a benign transient error does not erase
  // assistant history.
  pi.on("context", (event, ctx) => {
    const provider = ctx.model?.provider;
    if (provider && !provider.toLowerCase().includes("agentrouter")) return;
    const filtered = event.messages.filter((m) => {
      const rec = m as Record<string, unknown>;
      if (rec.role !== "assistant" || rec.stopReason !== "error") return true;
      const wafBlocked = typeof rec.errorMessage === "string" && WAF_BLOCK_RE.test(rec.errorMessage);
      const hasContent = Array.isArray(rec.content)
        ? rec.content.length > 0
        : typeof rec.content === "string" && rec.content.trim().length > 0;
      return !wafBlocked && hasContent;
    });
    if (filtered.length !== event.messages.length) {
      return { messages: filtered };
    }
  });

  // Reset all per-session recovery/translation bookkeeping when a session starts,
  // so a /new or session switch never inherits stale state from the previous one.
  pi.on("session_start", () => {
    resetSessionState();
  });

  // Clone message trees, including nested tool calls, before sanitizing/redacting.
  pi.on("before_provider_request", async (event, ctx) => {
    if (!isRecord(event.payload)) return;
    const model = ctx.model;
    if (!isAgentRouterCall(event.payload, model?.provider, model?.baseUrl)) return;
    const payload = event.payload;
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
    // Optional cache extension; emit after framing so it sees the final prefix.
    pi.events.emit("pi-cachedx:agentrouter-payload", { payload, api: model?.api });
  });

  pi.on("message_end", (event, ctx) => {
    const message = event.message as Record<string, unknown>;
    const provider = (typeof message.provider === "string" ? message.provider : undefined) ?? ctx.model?.provider;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") {
      resetWafNotification();
      return;
    }
    if (!provider?.toLowerCase().includes("agentrouter")) return;

    const errorMessage = typeof message.errorMessage === "string" ? message.errorMessage : "";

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
