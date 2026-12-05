import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { AGENTROUTER_CLIENT_HEADERS, STATIC_MODEL_IDS, blueprintFor } from "./blueprints.ts";

/**
 * Fetches the live /v1/models catalog and maps it onto blueprint configs.
 * Any probe failure returns the static snapshot, so the catalog is never empty.
 */
export async function probeLiveModels(apiKey: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
  const fallback = STATIC_MODEL_IDS.map(blueprintFor);
  try {
    const res = await fetch("https://agentrouter.org/v1/models", {
      headers: { ...AGENTROUTER_CLIENT_HEADERS, Authorization: `Bearer ${apiKey}` },
      signal,
    });
    if (!res.ok) return fallback;
    const json = (await res.json()) as { data?: { id?: unknown }[] };
    const ids = (json.data ?? [])
      .map((entry) => (typeof entry.id === "string" ? entry.id : ""))
      .filter((id) => id !== "");
    return ids.length > 0 ? ids.map(blueprintFor) : fallback;
  } catch {
    return fallback;
  }
}
