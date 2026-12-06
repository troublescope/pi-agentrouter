import { fingerprintOf, isRecord, isTextBlock } from "./helpers.ts";

// --- On-demand translation (1.5.0) ------------------------------------------
// The WAF scores the language mix of the WHOLE body. Redaction removes poisoned
// history, but it cannot help when the newest turn is the trigger (first message
// of a session, or one long Indonesian message) — that turn used to be a dead
// end. Translating it keeps its meaning while flipping the body back to English,
// which is what the filter actually gates on. Measured against the live gateway:
// the Indonesian message alone returns `400 content-blocked`, its translation 200.
export const TRANSLATE_ENABLED = process.env.AGENTROUTER_TRANSLATE !== "0";
// "provider/modelId" to pin the translator model; otherwise the cheapest
// available non-AgentRouter model is used (AgentRouter itself would block the
// Indonesian text we are asking it to translate).
const TRANSLATOR_OVERRIDE = process.env.AGENTROUTER_TRANSLATOR ?? "";
const MAX_TRANSLATE_CHARS = 8000;
const MAX_TRANSLATION_CACHE = 200;

const TRANSLATION_PROMPT =
  "Translate the user message below into English. Output only the translation: no notes, " +
  "no quotes, no preamble. Keep code, file paths, identifiers, and numbers exactly as they " +
  "are. If the text is already English, return it unchanged.\n\n";

// Indonesian function words; their absence means there is nothing to translate.
const INDONESIAN_RE =
  /\b(yang|dan|atau|dengan|untuk|tidak|saya|kita|anda|ini|itu|adalah|akan|sudah|belum|bisa|harus|dari|pada|agar|supaya|karena|jika|kalau|tolong|mohon|jangan|mana|bagaimana|mengapa|seperti|juga|masih|setelah|sebelum)\b/i;

// Fenced blocks are code: translating them would corrupt the request.
const CODE_FENCE_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;

export type TranslatorContext = {
  signal?: AbortSignal;
  modelRegistry?: {
    getAvailable?: () => any[];
    find?: (provider: string, modelId: string) => any;
    streamSimple?: (model: any, context: unknown, options?: unknown) => { result(): Promise<any> };
    complete?: (model: any, context: unknown, options?: unknown) => Promise<any>;
  };
};

// `translatedTurns` is sticky like `redactSet`: once a turn was translated it stays English for the session.
const translatedTurns = new Set<string>();
// Fingerprints as they look AFTER replacement, so framing knows which turns are
// currently English and must get the reply-in-Indonesian preamble variant.
let translatedNow = new Set<string>();
const translationCache = new Map<string, string>();
let translatePending = false;
let translateTried = false;
let lastPromptFingerprint = "";
let translating = false;

export function isTranslatedNow(fp: string): boolean {
  return translatedNow.has(fp);
}

export function resetTranslationState(): void {
  translatedTurns.clear();
  translatedNow = new Set<string>();
  translatePending = false;
  translateTried = false;
  lastPromptFingerprint = "";
}

export function wasTranslateTried(): boolean {
  return translateTried;
}

export function requestTranslation(): void {
  translatePending = true;
}

export function translatorCandidates(ctx: TranslatorContext): any[] {
  const registry = ctx.modelRegistry;
  if (!registry) return [];
  if (TRANSLATOR_OVERRIDE) {
    const slash = TRANSLATOR_OVERRIDE.indexOf("/");
    if (slash < 0) return [];
    const model = registry.find?.(TRANSLATOR_OVERRIDE.slice(0, slash), TRANSLATOR_OVERRIDE.slice(slash + 1));
    return model ? [model] : [];
  }
  return (registry.getAvailable?.() ?? [])
    .filter((model) => !String(model?.provider ?? "").toLowerCase().includes("agentrouter"))
    .map((model) => ({
      model,
      // Cheap, fast models first; the user's own OAuth providers next.
      rank:
        (/flash|lite|mini|haiku|small|free/i.test(String(model?.id)) ? 0 : 2) +
        (/antigravity|cline|freeflow/i.test(String(model?.provider)) ? 0 : 1),
    }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 2)
    .map((entry) => entry.model);
}

// Splits a turn into translatable prose and untouched fenced code.
function textSegments(text: string): { code: boolean; value: string }[] {
  const segments: { code: boolean; value: string }[] = [];
  let last = 0;
  for (const match of text.matchAll(CODE_FENCE_RE)) {
    const index = match.index ?? 0;
    if (index > last) segments.push({ code: false, value: text.slice(last, index) });
    segments.push({ code: true, value: match[0] });
    last = index + match[0].length;
  }
  if (last < text.length) segments.push({ code: false, value: text.slice(last) });
  return segments;
}

async function callTranslator(ctx: TranslatorContext, text: string): Promise<string | null> {
  // A nested model call must never re-enter this handler.
  if (translating) return null;
  translating = true;
  try {
    const registry = ctx.modelRegistry!;
    const context = { messages: [{ role: "user", content: `${TRANSLATION_PROMPT}${text}`, timestamp: Date.now() }] };
    const options = { maxTokens: 2048, ...(ctx.signal ? { signal: ctx.signal } : {}) };
    for (const model of translatorCandidates(ctx)) {
      try {
        const stream = registry.streamSimple?.(model, context, options);
        const answer = stream ? await stream.result() : await registry.complete?.(model, context, options);
        const output = (answer?.content ?? [])
          .filter((block: any) => block?.type === "text" && typeof block.text === "string")
          .map((block: any) => block.text)
          .join("")
          .trim();
        if (output) return output;
      } catch {
        // An unavailable or unauthorised translator is not fatal: try the next one.
      }
    }
    return null;
  } finally {
    translating = false;
  }
}

/**
 * Bounded, in-memory, per-process cache — nothing is written to disk. A Map
 * keeps insertion order, so when it is full the single oldest entry is dropped
 * instead of clearing the whole cache (which would lose every warm hit).
 * Worst case: MAX_TRANSLATION_CACHE entries x MAX_TRANSLATE_CHARS x 2.
 */
function cacheTranslation(original: string, translated: string): void {
  if (translationCache.size >= MAX_TRANSLATION_CACHE) {
    const oldest = translationCache.keys().next().value;
    if (oldest !== undefined) translationCache.delete(oldest);
  }
  translationCache.set(original, translated);
}

async function translateText(ctx: TranslatorContext, text: string): Promise<string | null> {
  const cached = translationCache.get(text);
  if (cached) {
    // Keep warm entries alive under FIFO eviction.
    translationCache.delete(text);
    translationCache.set(text, cached);
    return cached;
  }
  if (!text || text.length > MAX_TRANSLATE_CHARS) return null;
  // One trigger for the whole turn: a single Indonesian segment is enough.
  if (!INDONESIAN_RE.test(text)) return null;

  const parts: string[] = [];
  for (const part of textSegments(text)) {
    if (part.code || !part.value.trim()) {
      parts.push(part.value);
      continue;
    }
    // Whitespace framing the prose carries the layout (blank lines, the newline
    // before a fence); only the words themselves are sent to the translator.
    const leading = /^\s*/.exec(part.value)![0];
    const trailing = /\s*$/.exec(part.value)![0];
    const core = part.value.slice(leading.length, part.value.length - trailing.length);
    const output = await callTranslator(ctx, core);
    // Partial translation would corrupt the turn; either all of it or none.
    if (!output) return null;
    parts.push(`${leading}${output}${trailing}`);
  }

  const result = parts.join("");
  cacheTranslation(text, result);
  return result;
}

function newestPromptTurn(messages: unknown[]): Record<string, unknown> | undefined {
  return messages.findLast((msg): msg is Record<string, unknown> => {
    if (!isRecord(msg) || msg.role !== "user") return false;
    if (Array.isArray(msg.content)) {
      const head = msg.content[0];
      if (isRecord(head) && head.type === "tool_result") return false;
    }
    return true;
  });
}

function firstTextOf(msg: Record<string, unknown>): string | undefined {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return undefined;
  for (const block of msg.content) {
    if (isRecord(block) && isTextBlock(block) && typeof block.text === "string") return block.text;
  }
  return undefined;
}

function replaceFirstText(msg: Record<string, unknown>, text: string): void {
  if (typeof msg.content === "string") {
    msg.content = text;
    return;
  }
  if (!Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (isRecord(block) && isTextBlock(block) && typeof block.text === "string") {
      block.text = text;
      return;
    }
  }
}

export async function applyTranslation(payload: Record<string, unknown>, ctx: TranslatorContext): Promise<void> {
  translatedNow = new Set<string>();
  if (!TRANSLATE_ENABLED) return;
  const messages = Array.isArray(payload.messages) ? payload.messages : payload.input;
  if (!Array.isArray(messages) || messages.length === 0) return;

  const newest = newestPromptTurn(messages);
  const newestFingerprint = newest ? fingerprintOf(newest) : "";
  if (newestFingerprint !== lastPromptFingerprint) {
    lastPromptFingerprint = newestFingerprint;
    translateTried = false;
  }

  if (translatePending && newest) {
    translatePending = false;
    translateTried = true;
    const original = firstTextOf(newest);
    if (original) {
      const english = await translateText(ctx, original);
      if (english && english !== original) translatedTurns.add(newestFingerprint);
    }
  }

  // Sticky: keep earlier translated turns translated, otherwise their original
  // Indonesian text comes back with the next request and blocks it again.
  if (translatedTurns.size === 0) return;
  for (const msg of messages) {
    if (!isRecord(msg) || msg.role !== "user") continue;
    if (!translatedTurns.has(fingerprintOf(msg))) continue;
    const original = firstTextOf(msg);
    const english = original ? translationCache.get(original) : undefined;
    if (!english) continue;
    replaceFirstText(msg, english);
    translatedNow.add(fingerprintOf(msg));
  }
}
