import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { AGENTROUTER_MODEL_IDS, AGENTROUTER_ORIGIN } from "../catalog/blueprints.ts";
import { buildStatusReport, buildUsageReport, readApiKey } from "./api.ts";
import {
  renderStatusText,
  renderUsageText,
  showChoiceMenu,
  showStatusPanel,
  showUsagePanel,
  type MenuAction,
  type MenuRow,
} from "./ui.ts";

const AGENTROUTER_SUBCOMMANDS: AutocompleteItem[] = [
  { value: "status", label: "status", description: "Live per-model quota, pricing, and endpoint" },
  { value: "usage", label: "usage", description: "Monthly billing total and per-model cost from local sessions" },
];

const MENU_TITLE = "pi-agentrouter · Menu";
const MENU_DESC = "Account tools for the AgentRouter provider.";

const MENU_ROWS: MenuRow<MenuAction>[] = [
  { key: "status", label: "Status", note: "Live per-model quota, pricing, and endpoint" },
  { key: "usage", label: "Usage", note: "Monthly billing total and per-model cost" },
];

async function showMenu(ctx: ExtensionCommandContext): Promise<MenuAction | null> {
  return showChoiceMenu(ctx, MENU_TITLE, MENU_DESC, MENU_ROWS);
}

export function registerAgentRouterCommands(pi: ExtensionAPI): void {
  pi.registerCommand("agentrouter", {
    description: "AgentRouter account: status | usage",
    getArgumentCompletions: (prefix) => {
      const items = AGENTROUTER_SUBCOMMANDS.filter((s) => s.value.startsWith(prefix.toLowerCase()));
      return items.length > 0 ? items : null;
    },
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      if (sub === "cache" || sub.startsWith("cache ")) {
        const arg = sub.slice("cache".length).trim();
        ctx.ui.notify(`[agentrouter] Prompt cache controls moved to pi-cachedx. Use /cachedx${arg ? ` ${arg}` : ""}.`, "info");
        return;
      }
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

      if (sub === "status") return runStatus();
      if (sub === "usage") return runUsage();
      if (sub === "") {
        if (ctx.hasUI) {
          const picked = await showMenu(ctx);
          if (picked === "status") return runStatus();
          if (picked === "usage") return runUsage();
          return;
        }
        const theme = ctx.ui.theme;
        const msg = [
          theme.fg("accent", theme.bold("pi-agentrouter"))
            + theme.fg("dim", " | ")
            + theme.fg("muted", "Menu: ")
            + theme.fg("accent", "/agentrouter status")
            + theme.fg("dim", " · ")
            + theme.fg("accent", "/agentrouter usage"),
          theme.fg("muted", "Provider: ")
            + theme.fg("accent", "https://agentrouter.org"),
        ].join("\n");
        ctx.ui.notify(msg, "info");
        return;
      }
      ctx.ui.notify(
        `[agentrouter] Unknown argument "${sub}". Use: /agentrouter status | /agentrouter usage`,
        "warning",
      );
    },
  });
}
