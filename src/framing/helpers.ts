export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function isTextBlock(block: Record<string, unknown>): boolean {
  return block.type === "text" || block.type === "input_text" || block.type === "output_text";
}

export function fingerprintOf(msg: Record<string, unknown>): string {
  const tc = Array.isArray(msg.tool_calls) ? JSON.stringify(msg.tool_calls).slice(0, 80) : "";
  // Responses function/reasoning/reference items have no content or role.
  if (msg.type === "function_call" || msg.type === "function_call_output") {
    return `${msg.type}:${msg.call_id}:${JSON.stringify(msg.arguments ?? msg.output ?? "").slice(0, 160)}`;
  }
  return `${msg.role ?? msg.type}:${JSON.stringify(msg.content ?? "").slice(0, 160)}:${tc}`;
}

/**
 * First USER message, skipping system/developer — those are constant so they
 * never reset across /new (1.0.7 Bug A).
 */
export function firstUserAnchor(messages: unknown[]): string {
  for (const m of messages) {
    if (isRecord(m) && m.role === "user") return fingerprintOf(m);
  }
  return String(messages.length);
}
