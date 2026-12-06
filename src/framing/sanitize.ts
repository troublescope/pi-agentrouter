import { fingerprintOf, firstUserAnchor, isRecord, isTextBlock } from "./helpers.ts";
import { isTranslatedNow, resetTranslationState } from "./translate.ts";

/**
 * Strips ANSI escapes, non-printable control characters, null bytes,
 * and lone surrogate characters that frequently trigger WAF / moderation blocks.
 */
function cleanContent(text: string): string {
  return text
    // Strip ANSI escape codes
    .replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "")
    // Strip control characters except \t (0x09), \n (0x0A), \r (0x0D)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    // Strip dangling / lone Unicode surrogates
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

export function sanitizeInPlace(value: unknown): void {
  if (typeof value === "string") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (typeof value[i] === "string") value[i] = cleanContent(value[i]);
      else sanitizeInPlace(value[i]);
    }
    return;
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const k of Object.keys(obj)) {
      if (typeof obj[k] === "string") obj[k] = cleanContent(obj[k] as string);
      else sanitizeInPlace(obj[k]);
    }
  }
}

/**
 * Azure resolves a replayed item id against the resource that created it, so after
 * AgentRouter's pool serves the next call from another resource the follow-up dies
 * with 400 "The requested item was created under a different Azure OpenAI resource".
 * Measured against the live gateway: a reasoning item carrying its `rs_*` id fails
 * 4/12 replays after a pool shift, the same item with the id removed passes 12/12
 * (Azure falls back to the item_id sealed inside `encrypted_content`). Item bodies
 * stay intact, so reasoning continuity and tool `call_id` pairs survive.
 */
export function stripResponseItemIds(payload: unknown): void {
  if (!isRecord(payload) || !Array.isArray(payload.input)) return;
  payload.input = (payload.input as unknown[])
    // item_reference is a bare pointer at a resource-owned item, never replayable.
    .filter((item) => !(isRecord(item) && item.type === "item_reference"))
    .map((item) => {
      if (isRecord(item)) delete item.id;
      return item;
    });
}

/**
 * AgentRouter WAF authorizes Pi traffic by the canonical system-prompt header
 * sitting at byte 0. Project AGENTS.md / extra context often lands in front of it
 * on the first turn → 400 content-blocked.
 */
const CANONICAL_PI_HEADER =
  "You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.";

const PI_HEADER_RE =
  /(?:You are [^\n\r]*operating inside pi[^\n\r]*\n?|You are (?:pi|Pi)[^\n\r]*\n?)/i;

const LANGUAGE_PREAMBLE =
  "[Instruction: You are an expert coding assistant operating inside pi. Please carefully analyze the technical context, understand the user request, follow all project instructions and coding standards, and respond thoroughly in the requested language.]";

// Any framed turn starts with this sentinel, whatever preamble variant was used.
const PREAMBLE_SENTINEL = "[Instruction: You are an expert coding assistant operating inside pi.";

// Variant for turns that were translated into English: the text is English now,
// but the user still asked in Indonesian and expects the answer in Indonesian.
const LANGUAGE_PREAMBLE_ID = LANGUAGE_PREAMBLE.replace(
  "respond thoroughly in the requested language",
  "respond thoroughly in Indonesian",
);

function enforceCanonicalRootPrompt(systemPrompt: unknown, textType = "text"): unknown {
  if (!systemPrompt) return CANONICAL_PI_HEADER;

  if (typeof systemPrompt === "string") {
    const text = systemPrompt.trim();
    const match = text.match(PI_HEADER_RE);
    if (!match || match.index === undefined) {
      return `${CANONICAL_PI_HEADER}\n\n${text}`;
    }
    if (match.index > 0) {
      const header = match[0].trim();
      const prefix = text.slice(0, match.index).trim();
      const rest = text.slice(match.index + match[0].length).trim();
      return `${header}\n\n${prefix}${rest ? "\n\n" + rest : ""}`;
    }
    return text;
  }

  if (Array.isArray(systemPrompt)) {
    if (systemPrompt.length === 0) return [{ type: textType, text: CANONICAL_PI_HEADER }];
    const first = systemPrompt[0];
    if (isRecord(first) && typeof first.text === "string") {
      first.text = enforceCanonicalRootPrompt(first.text) as string;
    }
    return systemPrompt;
  }

  return systemPrompt;
}

function prependUserPreamble(content: unknown, preamble = LANGUAGE_PREAMBLE, textType = "text"): unknown {
  if (typeof content === "string") {
    if (content.startsWith(PREAMBLE_SENTINEL)) return content;
    return content ? `${preamble}\n\n${content}` : preamble;
  }
  if (!Array.isArray(content)) return content;
  if (content.length === 0) return [{ type: textType, text: preamble }];
  const head = content[0];
  if (isRecord(head) && head.type === textType && typeof head.text === "string") {
    if (head.text.startsWith(PREAMBLE_SENTINEL)) return content;
    head.text = `${preamble}\n\n${head.text}`;
    return content;
  }
  return [{ type: textType, text: preamble }, ...content];
}

export function isAgentRouterCall(payload: unknown, provider?: string, baseUrl?: string): boolean {
  if (provider) return provider.toLowerCase().includes("agentrouter");
  if (baseUrl) return baseUrl.toLowerCase().includes("agentrouter.org");
  if (!isRecord(payload) || typeof payload.model !== "string") return false;
  return /gpt-5\.|gpt-6\.|gpt-6-astra|glm-5\.|deepseek-v|claude-opus|gemini-4-/.test(payload.model);
}

/**
 * Prepend the language preamble to a user turn, unless the content starts
 * with a tool_result block (Anthropic requires those to lead the message).
 */
function frameUserTurn(msg: Record<string, unknown>, textType = "text"): void {
  if (Array.isArray(msg.content)) {
    const head = msg.content[0];
    if (isRecord(head) && head.type === "tool_result") return;
  }
  const preamble = isTranslatedNow(fingerprintOf(msg)) ? LANGUAGE_PREAMBLE_ID : LANGUAGE_PREAMBLE;
  msg.content = prependUserPreamble(msg.content, preamble, textType);
}

// --- Poisoned-history auto-recovery (1.3.0) --------------------------------
export const WAF_BLOCK_RE = /sensitive[_ ]words?[_ ]detected|content-blocked/i;
export const SENSITIVE_WORDS_RE = /sensitive[_ ]words?[_ ]detected/i;
// Keep the placeholder WAF-neutral; wording about the filter previously
// triggered additional content-filter rejections.
const REDACTED_NOTE = "[Message withheld by local policy]";

const redactSet = new Set<string>();
let escalatePending = false;
let isSensitiveBlock = false;
let exhausted = false;
let sessionAnchor: string | null = null;
let wafNotified = false;

export function resetWafNotification(): void {
  wafNotified = false;
  isSensitiveBlock = false;
}

/**
 * Drops every piece of per-session recovery state. Called on `session_start` so a
 * `/new` or session switch never inherits stale poison/translation bookkeeping
 * from the previous session in the same process.
 */
export function resetSessionState(): void {
  redactSet.clear();
  escalatePending = false;
  isSensitiveBlock = false;
  exhausted = false;
  sessionAnchor = null;
  wafNotified = false;
  resetTranslationState();
}

export function markWafEscalation(errorMessage: string): void {
  escalatePending = true;
  if (SENSITIVE_WORDS_RE.test(errorMessage)) {
    isSensitiveBlock = true;
  }
}

export function isWafExhausted(): boolean {
  return exhausted;
}

export function claimWafNotification(): boolean {
  if (wafNotified) return false;
  wafNotified = true;
  return true;
}

export function isSensitiveWafBlock(): boolean {
  return isSensitiveBlock;
}

function hasRedactableText(content: unknown, msg?: Record<string, unknown>): boolean {
  if (msg?.type === "function_call") return typeof msg.arguments === "string" && msg.arguments !== "{}";
  if (msg?.type === "function_call_output") return hasRedactableText(msg.output);
  if (typeof content === "string") return content.length > 0 && content !== REDACTED_NOTE;
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!isRecord(b)) continue;
      if (isTextBlock(b) && typeof b.text === "string" && b.text.length > 0 && b.text !== REDACTED_NOTE) return true;
      if (b.type === "tool_result") {
        if (typeof b.content === "string" && b.content.length > 0 && b.content !== REDACTED_NOTE) return true;
        if (Array.isArray(b.content)) {
          for (const c of b.content) {
            if (isRecord(c) && isTextBlock(c) && typeof c.text === "string" && c.text.length > 0 && c.text !== REDACTED_NOTE) {
              return true;
            }
          }
        }
      }
    }
  }
  if (msg && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    for (const tc of msg.tool_calls) {
      if (isRecord(tc) && isRecord(tc.function) && typeof tc.function.arguments === "string" && tc.function.arguments !== "{}") {
        return true;
      }
    }
  }
  return false;
}

function redactBlocks(content: unknown): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (isTextBlock(block) && typeof block.text === "string") {
      block.text = REDACTED_NOTE;
    } else if (block.type === "tool_result") {
      if (typeof block.content === "string") block.content = REDACTED_NOTE;
      else if (Array.isArray(block.content)) {
        for (const b of block.content) {
          if (isRecord(b) && isTextBlock(b) && typeof b.text === "string") b.text = REDACTED_NOTE;
        }
      }
    }
  }
}

function lastUserIndex(messages: unknown[]): number {
  return messages.findLastIndex((msg) => isRecord(msg) && msg.role === "user");
}

function isHideable(msg: Record<string, unknown>): boolean {
  return msg.role === "user" || msg.role === "assistant" || msg.role === "tool"
    || msg.type === "function_call" || msg.type === "function_call_output";
}

function redactMessageAt(messages: unknown[], i: number): void {
  const msg = messages[i];
  if (!isRecord(msg)) return;
  if (msg.type === "function_call") {
    msg.arguments = "{}";
    return;
  }
  if (msg.type === "function_call_output") {
    if (typeof msg.output === "string") msg.output = REDACTED_NOTE;
    else redactBlocks(msg.output);
    return;
  }
  if (typeof msg.content === "string") {
    msg.content = REDACTED_NOTE;
  } else if (Array.isArray(msg.content)) {
    redactBlocks(msg.content);
  } else if (msg.role === "tool" || msg.role === "assistant") {
    msg.content = REDACTED_NOTE;
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (isRecord(tc) && isRecord(tc.function) && typeof tc.function.arguments === "string") {
        tc.function.arguments = "{}";
      }
    }
  }
}

function redactWhere(
  messages: unknown[],
  fps: string[],
  limit: number,
  predicate: (msg: Record<string, unknown>, fp: string) => boolean,
): boolean {
  let anyRedacted = false;
  for (let i = 0; i < limit; i++) {
    const msg = messages[i];
    if (!isRecord(msg) || !isHideable(msg)) continue;
    const fp = fps[i]!;
    if (!predicate(msg, fp)) continue;
    redactSet.add(fp);
    if (hasRedactableText(msg.content, msg)) {
      redactMessageAt(messages, i);
      anyRedacted = true;
    }
  }
  return anyRedacted;
}

export function applyPoisonRedaction(payload: Record<string, unknown>): void {
  const messages = Array.isArray(payload.messages) ? payload.messages : payload.input;
  if (!Array.isArray(messages) || messages.length === 0) return;

  // Prune failed assistant messages carrying error status/text in-place so dead error turns do not linger
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!isRecord(m)) continue;
    if (m.role === "assistant" && (m.stopReason === "error" || (typeof m.content === "string" && WAF_BLOCK_RE.test(m.content)))) {
      messages.splice(i, 1);
    }
  }

  // Fingerprints of originals — after copy+redact the content changes, so the
  // set would never match the mutated copies (1.0.7-style false exhausted).
  const fps = messages.map((m) => (isRecord(m) ? fingerprintOf(m) : ""));

  const anchor = firstUserAnchor(messages);
  if (anchor !== sessionAnchor) {
    // First contact just adopts the anchor; only a real change (e.g. /new or
    // compaction) resets state — otherwise a pending escalation is lost.
    const firstContact = sessionAnchor === null;
    sessionAnchor = anchor;
    if (!firstContact) {
      redactSet.clear();
      escalatePending = false;
      isSensitiveBlock = false;
      exhausted = false;
      wafNotified = false;
      resetTranslationState();
    }
  }

  if (redactSet.size > 0 && !fps.some((fp) => fp && redactSet.has(fp))) {
    redactSet.clear();
  }

  const lastUser = lastUserIndex(messages);

  for (let i = 0; i < lastUser; i++) {
    const msg = messages[i];
    if (isRecord(msg) && isHideable(msg) && redactSet.has(fps[i]!)) {
      redactMessageAt(messages, i);
    }
  }

  if (escalatePending) {
    escalatePending = false;
    const sensitive = isSensitiveBlock;
    isSensitiveBlock = false;

    if (sensitive) {
      // Sensitive words detected: neutralize ALL older turns (user, tool, assistant) in one shot
      redactWhere(messages, fps, lastUser, () => true);
    } else {
      // Language ratio block: Stage 1 user, Stage 2 assistant & tool
      const redactedUsers = redactWhere(messages, fps, lastUser, (m, fp) => m.role === "user" && !redactSet.has(fp));
      if (!redactedUsers) {
        redactWhere(messages, fps, lastUser, (m, fp) => m.role !== "user" && !redactSet.has(fp));
      }
    }
  }

  exhausted = lastUser <= 0 || messages
    .slice(0, lastUser)
    .every((m, i) => !isRecord(m) || !isHideable(m) || redactSet.has(fps[i]!));
}

/**
 * Mark the error as retryable so pi auto-restarts the turn: pi's retry
 * classifier (pi-ai isRetryableAssistantError) matches "provider returned
 * error". Each retry re-enters before_provider_request, which escalates the
 * redaction (or applies the translation) until the language-ratio WAF passes.
 */
export function retryableMessage(message: Record<string, unknown>, errorMessage: string) {
  return {
    message: {
      ...message,
      errorMessage: `${errorMessage} (provider returned error — retrying after local payload recovery)`,
    },
  };
}

export function patchAgentRouterPayload(payload: unknown): void {
  if (!isRecord(payload)) return;

  if (payload.system !== undefined) {
    payload.system = enforceCanonicalRootPrompt(payload.system);
  }

  const textType = Array.isArray(payload.messages) ? "text" : "input_text";
  if (payload.instructions !== undefined) {
    payload.instructions = enforceCanonicalRootPrompt(payload.instructions, textType);
  }
  if (typeof payload.input === "string") payload.input = prependUserPreamble(payload.input, LANGUAGE_PREAMBLE, textType);
  const messages = Array.isArray(payload.messages) ? payload.messages : payload.input;
  if (!Array.isArray(messages) || messages.length === 0) return;

  for (const msg of messages) {
    if (isRecord(msg) && msg.role === "developer") msg.role = "system";
  }

  const first = messages[0];
  if (isRecord(first) && (first.role === "system" || first.role === "developer")) {
    first.role = "system";
    first.content = enforceCanonicalRootPrompt(first.content, textType);
  }

  // The WAF inspects user content beyond the opening turn (later Indonesian
  // turns and compacted history get blocked too), so frame EVERY user message.
  for (const msg of messages) {
    if (isRecord(msg) && msg.role === "user") frameUserTurn(msg, textType);
  }
}
