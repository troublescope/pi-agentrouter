import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { AGENTROUTER_MODEL_IDS, AGENTROUTER_ORIGIN } from "../catalog/blueprints.ts";
import {
  computeCacheHitRate,
  formatCacheSummary,
  getCacheConfig,
  getSessionCacheStats,
  isCacheMode,
  resetSessionCacheStats,
  setCacheConfig,
} from "../framing/cache.ts";
import {
  buildCacheStatsReport,
  buildStatusReport,
  buildUsageReport,
  estimateSessionSavingsUsd,
  pct,
  readApiKey,
  usd,
} from "./api.ts";
import {
  renderCacheStatsText,
  renderStatusText,
  renderUsageText,
  showCacheStatsPanel,
  showChoiceMenu,
  showStatusPanel,
  showUsagePanel,
  type CacheAction,
  type MenuAction,
  type MenuRow,
} from "./ui.ts";

const AGENTROUTER_SUBCOMMANDS: AutocompleteItem[] = [
  { value: "status", label: "status", description: "Live per-model quota, pricing, and endpoint" },
  { value: "usage", label: "usage", description: "Monthly billing total and per-model cost from local sessions" },
  { value: "cache", label: "cache", description: "Configure prompt cache or view cache statistics" },
  { value: "cache stats", label: "cache stats", description: "Show session & monthly cache hit rate and USD savings" },
  { value: "cache reset", label: "cache reset", description: "Reset live session cache statistics" },
  { value: "cache on", label: "cache on", description: "Enable prompt caching" },
  { value: "cache off", label: "cache off", description: "Disable prompt caching and strip cache markers" },
  { value: "cache simple", label: "cache simple", description: "Enable simple cache (safe default)" },
  { value: "cache medium", label: "cache medium", description: "Enable medium cache (in_memory + cache key)" },
  { value: "cache hard", label: "cache hard", description: "Enable hard cache (24h retention + prefix pinning)" },
];

const MENU_TITLE = "pi-agentrouter · Menu";
const MENU_DESC = "Account tools for the AgentRouter provider.";

const MENU_ROWS: MenuRow<MenuAction>[] = [
  { key: "status", label: "Status", note: "Live per-model quota, pricing, and endpoint" },
  { key: "usage", label: "Usage", note: "Monthly billing total and per-model cost" },
  { key: "cache", label: "Cache", note: "Prompt cache mode & cache hit statistics" },
];

async function showMenu(ctx: ExtensionCommandContext): Promise<MenuAction | null> {
  return showChoiceMenu(ctx, MENU_TITLE, MENU_DESC, MENU_ROWS);
}

async function showCacheMenu(ctx: ExtensionCommandContext): Promise<CacheAction | null> {
  const cfg = getCacheConfig();
  const stats = getSessionCacheStats();
  const hitRate = computeCacheHitRate(stats.cacheReadTokens, stats.inputTokens);
  const savedUsd = estimateSessionSavingsUsd(stats);
  const rows: MenuRow<CacheAction>[] = [
    {
      key: "stats",
      label: "Statistics",
      note: `Session ${pct(hitRate)} (${stats.hits}/${stats.requests} hits, saved ${usd(savedUsd)}) & monthly breakdown`,
    },
    {
      key: "toggle",
      label: cfg.enabled ? "Turn Off" : "Turn On",
      note: cfg.enabled ? "Disable prompt caching and strip cache markers" : "Enable prompt caching",
    },
    { key: "simple", label: "Simple", note: "Safe default for stateless Responses; completions/Anthropic cached" },
    { key: "medium", label: "Medium", note: "Balanced: prompt_cache_key + in_memory across all APIs" },
    { key: "hard", label: "Hard", note: "Aggressive: 24h retention + tools/system/multi-turn pinning" },
    { key: "reset", label: "Reset Stats", note: "Clear live session cache counters" },
  ];
  return showChoiceMenu(
    ctx,
    "pi-agentrouter · Cache",
    `Current: ${formatCacheSummary(cfg)} · Session hit: ${pct(hitRate)} · Saved: ${usd(savedUsd)}`,
    rows,
  );
}

export function registerAgentRouterCommands(pi: ExtensionAPI): void {
  pi.registerCommand("agentrouter", {
    description: "AgentRouter account: status | usage | cache [stats|on|off|simple|medium|hard]",
    getArgumentCompletions: (prefix) => {
      const items = AGENTROUTER_SUBCOMMANDS.filter((s) => s.value.startsWith(prefix.toLowerCase()));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      // The registry reflects the live-discovered catalog; the exported snapshot is
      // only the fallback for contexts without a registry (tests, early startup).
      const liveModels = ctx.modelRegistry?.getModelsOfType?.("chat", "agentrouter") ?? [];
      const targets = liveModels.length > 0
        ? liveModels.map((m) => ({ id: m.id, api: String(m.api), baseUrl: String(m.baseUrl ?? `${AGENTROUTER_ORIGIN}/v1`) }))
        : undefined;
      const modelIds = liveModels.length > 0
        ? new Set<string>([...liveModels.map((m) => m.id), ...AGENTROUTER_MODEL_IDS])
        : undefined;

      const runStatus = async (): Promise<void> => {
        const report = await buildStatusReport(readApiKey(), targets);
        if (ctx.mode === "tui") {
          await showStatusPanel(ctx, report);
          return;
        }
        ctx.ui.notify(renderStatusText(report), "info");
      };

      const runUsage = async (): Promise<void> => {
        const report = await buildUsageReport(readApiKey(), modelIds);
        if (ctx.mode === "tui") {
          await showUsagePanel(ctx, report);
          return;
        }
        ctx.ui.notify(renderUsageText(report), "info");
      };

      const runCacheStats = async (): Promise<void> => {
        const report = buildCacheStatsReport(modelIds);
        if (ctx.mode === "tui") {
          await showCacheStatsPanel(ctx, report);
          return;
        }
        ctx.ui.notify(renderCacheStatsText(report), "info");
      };

      const runCache = async (arg: string): Promise<void> => {
        const applyAction = async (action: CacheAction): Promise<void> => {
          if (action === "stats") {
            await runCacheStats();
            return;
          }
          if (action === "reset") {
            resetSessionCacheStats();
            if (ctx.hasUI) ctx.ui.setStatus?.("agentrouter-cache", undefined);
            ctx.ui.notify("[agentrouter] Session cache statistics reset.", "info");
            return;
          }
          const updated = action === "toggle"
            ? setCacheConfig({ enabled: !getCacheConfig().enabled })
            : setCacheConfig({ enabled: true, mode: action });
          ctx.ui.notify(`[agentrouter] Cache: ${formatCacheSummary(updated)}`, "info");
        };

        if (arg === "") {
          if (ctx.hasUI) {
            const picked = await showCacheMenu(ctx);
            if (picked) await applyAction(picked);
            return;
          }
          ctx.ui.notify(
            `[agentrouter] Cache: ${formatCacheSummary()}. Use: /agentrouter cache stats | reset | on | off | simple | medium | hard`,
            "info",
          );
          return;
        }
        if (arg === "stats" || arg === "stat") {
          await runCacheStats();
          return;
        }
        if (arg === "reset") {
          await applyAction("reset");
          return;
        }
        if (arg === "status") {
          ctx.ui.notify(`[agentrouter] Cache: ${formatCacheSummary()}`, "info");
          return;
        }
        if (arg === "on") {
          const updated = setCacheConfig({ enabled: true });
          ctx.ui.notify(`[agentrouter] Cache: ${formatCacheSummary(updated)}`, "info");
          return;
        }
        if (arg === "off") {
          const updated = setCacheConfig({ enabled: false });
          ctx.ui.notify(`[agentrouter] Cache: ${formatCacheSummary(updated)}`, "info");
          return;
        }
        if (isCacheMode(arg)) {
          await applyAction(arg);
          return;
        }
        ctx.ui.notify(
          `[agentrouter] Unknown cache option "${arg}". Use: stats | on | off | simple | medium | hard`,
          "warning",
        );
      };

      if (sub === "status") return runStatus();
      if (sub === "usage") return runUsage();
      if (sub === "cache" || sub.startsWith("cache ")) {
        return runCache(sub.slice("cache".length).trim());
      }
      if (sub === "") {
        if (ctx.hasUI) {
          const picked = await showMenu(ctx);
          if (picked === "status") return runStatus();
          if (picked === "usage") return runUsage();
          if (picked === "cache") return runCache("");
          return;
        }
        const theme = ctx.ui.theme;
        const msg = [
          theme.fg("accent", theme.bold("pi-agentrouter"))
            + theme.fg("dim", " | ")
            + theme.fg("muted", "Menu: ")
            + theme.fg("accent", "/agentrouter status")
            + theme.fg("dim", " · ")
            + theme.fg("accent", "/agentrouter usage")
            + theme.fg("dim", " · ")
            + theme.fg("accent", "/agentrouter cache"),
          theme.fg("muted", "Provider: ")
            + theme.fg("accent", "https://agentrouter.org"),
        ].join("\n");
        ctx.ui.notify(msg, "info");
        return;
      }
      ctx.ui.notify(
        `[agentrouter] Unknown argument "${sub}". Use: /agentrouter status | /agentrouter usage | /agentrouter cache`,
        "warning",
      );
    },
  });
}
