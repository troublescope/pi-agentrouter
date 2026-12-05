import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { getCacheConfig, type CacheMode } from "../framing/cache.ts";
import {
  pct,
  tokens,
  usd,
  type CacheStatsModelRow,
  type CacheStatsReport,
  type PricingEntry,
  type StatusReport,
  type StatusRow,
  type UsageModelRow,
  type UsageReport,
} from "./api.ts";

function thinkingColorSlot(level: string | undefined): string {
  switch ((level ?? "off").toLowerCase()) {
    case "minimal": return "thinkingMinimal";
    case "low": return "thinkingLow";
    case "medium": return "thinkingMedium";
    case "high": return "thinkingHigh";
    case "xhigh": return "thinkingXhigh";
    case "max": return "thinkingMax";
    default: return "thinkingOff";
  }
}

export type StatusPainter = (token: string, text: string) => string;

export function statusRow(
  label: string,
  status: string,
  details: (string | false | undefined)[],
  paint: StatusPainter = (_token, text) => text,
  statusToken = "muted",
  column = 14,
): string {
  const divider = paint("dim", "·");
  const head = `${paint("dim", label.padEnd(Math.max(label.length + 1, column)))}${divider} `;
  const body = details.filter(Boolean).join(paint("dim", " · "));
  const tail = body ? `${paint("dim", "|")} ${body}` : "";
  return `${head}${paint(statusToken, status)}${tail ? ` ${tail}` : ""}`;
}

export type BoxTheme = {
  fg(color: string, text: string): string;
  style?(text: string, options: any): string;
  bold?(text: string): string;
  colors?: Record<string, { kind?: string; c?: number; h?: number }>;
};

const SOFT_L = 0.82;
const SOFT_CHROMA_SCALE = 0.18;
const softenColor = (color: { c?: number; h?: number }): { kind: "oklch"; l: number; c: number; h: number } => ({
  kind: "oklch",
  l: SOFT_L,
  c: (color.c ?? 0) * SOFT_CHROMA_SCALE,
  h: color.h ?? 0,
});

function firstToken(fg: (color: string, text: string) => string, tokensList: string[]): string | undefined {
  return tokensList.find((token) => {
    try {
      fg(token, "");
      return true;
    } catch {
      return false;
    }
  });
}

const tokenPainter = (theme: BoxTheme | null | undefined, tokensList: string[]): ((text: string) => string) | undefined => {
  const fg = theme?.fg?.bind(theme);
  const token = fg ? firstToken(fg, tokensList) : undefined;
  return token && fg ? (text) => fg(token, text) : undefined;
};

const softTierPainter = (theme: BoxTheme | null | undefined, baseToken: string): ((text: string) => string) | undefined => {
  const base = theme?.colors?.[baseToken];
  const style = theme?.style?.bind(theme) as ((text: string, options: { fg: unknown }) => string) | undefined;
  if (base?.kind !== "oklch" || !style) return undefined;
  return (text) => style(text, { fg: softenColor(base) });
};

const softPainter = (
  theme: BoxTheme | null | undefined,
  direct: string[],
  baseToken: string,
  fallbacks: string[],
): ((text: string) => string) =>
  tokenPainter(theme, direct) ?? softTierPainter(theme, baseToken) ?? tokenPainter(theme, fallbacks) ?? ((text) => text);

export function borderPainter(theme: BoxTheme | null | undefined, thinkingLevel?: string): (text: string) => string {
  const fg = theme?.fg?.bind(theme);
  if (!fg) return (text) => text;
  const slot = thinkingColorSlot(thinkingLevel);
  try {
    fg(slot, "");
    return (text) => fg(slot, text);
  } catch {
    return (text) => fg("dim", text);
  }
}

export function chosenRowPainter(theme: BoxTheme | null | undefined): (text: string) => string {
  const paint = softPainter(theme, ["accentSoft"], "accent", ["thinkingText", "accent"]);
  const bold = theme?.bold?.bind(theme) ?? ((text: string) => text);
  return (text) => paint(bold(text));
}

const ANSI_ESCAPE = /\x1b(?:\[[0-9;:?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function visibleWidth(text: string): number {
  const plain = text.replace(ANSI_ESCAPE, "");
  let wide = 0;
  for (const char of plain) {
    const code = char.codePointAt(0) ?? 0;
    if (
      code >= 0x1100
      && (code <= 0x115f
        || code === 0x2329
        || code === 0x232a
        || (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f)
        || (code >= 0xac00 && code <= 0xd7a3)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0xfe30 && code <= 0xfe6f)
        || (code >= 0xff00 && code <= 0xff60)
        || (code >= 0xffe0 && code <= 0xffe6)
        || (code >= 0x1f300 && code <= 0x1f64f)
        || (code >= 0x20000 && code <= 0x3fffd))
    ) {
      wide += 1;
    }
  }
  return [...plain].length + wide;
}

export function boxEdge(left: string, right: string, width: number, paint: (text: string) => string = (text) => text): string {
  return paint(`${left}${"─".repeat(Math.max(0, width - 2))}${right}`);
}

export function boxRow(content: string, width: number, paint: (text: string) => string = (text) => text): string {
  if (width < 4) return "";
  return `${paint("│")} ${content}${" ".repeat(Math.max(0, width - visibleWidth(content) - 3))}${paint("│")}`;
}

export function boxFrame(rows: string[], width: number, paint: (text: string) => string = (text) => text): string[] {
  return [boxEdge("╭", "╮", width, paint), ...rows.map((row) => boxRow(row, width, paint)), boxEdge("╰", "╯", width, paint)];
}

const boxInner = (width: number): number => Math.max(0, width - 4);

export function packPairs(pairs: string[], width: number): string[] {
  const rows: string[] = [];
  let row = "";
  for (const pair of pairs) {
    const candidate = row ? `${row}  ${pair}` : pair;
    if (row && visibleWidth(candidate) > width) {
      rows.push(row);
      row = pair;
      continue;
    }
    row = candidate;
  }
  if (row) rows.push(row);
  return rows;
}

export type Clip = (text: string, width: number) => string;

function frameRows(rows: string[], width: number, clip: Clip, paint: (text: string) => string): string[] {
  return boxFrame(
    rows.flatMap((content) => String(content).split("\n")).map((content) => clip(content, boxInner(width))),
    width,
    paint,
  );
}

/* ------------------------------------------------------------------ *
 * Status rendering
 * ------------------------------------------------------------------ */

const STATUS_HEADERS = ["MODEL", "INPUT/1M", "OUTPUT/1M", "ENDPOINT", "STATUS"] as const;

function priceLabel(price: PricingEntry | null): [string, string] {
  return price ? [usd(price.inputPerMillion), usd(price.outputPerMillion)] : ["?", "?"];
}

function statusColumnWidths(rows: StatusRow[]): number[] {
  const cells = (row: StatusRow) => [row.id, priceLabel(row.price)[0], priceLabel(row.price)[1], row.api];
  return STATUS_HEADERS.slice(0, 4).map((header, i) =>
    Math.max(header.length, ...rows.map((row) => cells(row)[i].length)),
  );
}

function readyLabel(report: StatusReport): string {
  return `${report.rows.filter((r) => r.state === "ready").length}/${report.rows.length}`;
}

function readyColor(report: StatusReport): "success" | "warning" | "error" {
  const ready = report.rows.filter((r) => r.state === "ready").length;
  if (ready === report.rows.length) return "success";
  return ready === 0 ? "error" : "warning";
}

function statusColor(state: StatusRow["state"]): "success" | "warning" | "error" {
  if (state === "ready") return "success";
  return state === "quota" ? "warning" : "error";
}

export function renderStatusText(report: StatusReport): string {
  const lines: string[] = ["AgentRouter · Status", "Live model availability, pricing, and per-model endpoint.", ""];
  if (report.keyMissing) {
    lines.push(`Pricing: ${report.pricingNote}`);
    return lines.join("\n");
  }

  const widths = statusColumnWidths(report.rows);
  lines.push(STATUS_HEADERS.map((h, i) => (i === 4 ? h : h.padEnd(widths[i]!))).join("  "));
  for (const row of report.rows) {
    const [input, output] = priceLabel(row.price);
    lines.push(
      [row.id.padEnd(widths[0]!), input.padEnd(widths[1]!), output.padEnd(widths[2]!), row.api.padEnd(widths[3]!), row.detail]
        .join("  "),
    );
  }

  lines.push("", `Pricing: ${report.pricingNote}`, "Probe:   POST max_tokens=1 per model, on that model's own endpoint");
  lines.push(`Ready:   ${readyLabel(report)}`);
  return lines.join("\n");
}

export function renderStatusBody(
  report: StatusReport,
  theme: Theme,
  width: number,
  clip: Clip,
  thinkingLevel?: string,
): string[] {
  const paint: StatusPainter = (token, text) => theme.fg(token as never, text);
  const lines: string[] = [
    theme.fg("accent", theme.bold("AgentRouter · Status")),
    theme.fg("muted", "Live model availability, pricing, and per-model endpoint."),
    "",
  ];

  if (report.keyMissing) {
    lines.push(statusRow("Key", "MISSING", [report.pricingNote], paint, "warning", 14));
    lines.push("");
    lines.push(paint("dim", "[Any key] Close"));
    return frameRows(lines, width, clip, borderPainter(theme, thinkingLevel));
  }

  const column = Math.max(14, ...report.rows.map((row) => row.id.length));
  for (const row of report.rows) {
    const [input, output] = priceLabel(row.price);
    lines.push(
      statusRow(
        row.id,
        row.state.toUpperCase(),
        [
          row.price ? `${input}/${output} per 1M` : "unpriced",
          row.api,
          row.state === "ready" ? false : row.detail,
        ],
        paint,
        statusColor(row.state),
        column,
      ),
    );
  }

  const pricingColor = report.pricingState === "live" ? "success" : report.pricingState === "stale" ? "warning" : "error";
  lines.push("");
  const cache = getCacheConfig();
  lines.push(
    statusRow(
      "Cache",
      cache.enabled ? "ON" : "OFF",
      [`mode: ${cache.mode}`],
      paint,
      cache.enabled ? "success" : "warning",
      column,
    ),
  );
  lines.push(statusRow("Pricing", report.pricingState.toUpperCase(), [report.pricingNote], paint, pricingColor, column));
  lines.push(statusRow("Probe", "POST", ["max_tokens=1 per model, on that model's own endpoint"], paint, "muted", column));
  lines.push(statusRow("Ready", readyLabel(report), [`${report.rows.length} models probed`], paint, readyColor(report), column));
  lines.push("");
  lines.push(paint("accent", `${report.rows.length} models`) + paint("dim", " · [Any key] Close"));
  return frameRows(lines, width, clip, borderPainter(theme, thinkingLevel));
}

export async function showStatusPanel(ctx: ExtensionCommandContext, report: StatusReport): Promise<void> {
  const { truncateToWidth } = await import("@earendil-works/pi-tui");
  const thinkingLevel = ctx.thinkingLevel;
  await ctx.ui.custom<void>((_tui, theme, _keybindings, done) => ({
    render: (width: number) => renderStatusBody(report, theme, width, truncateToWidth, thinkingLevel),
    invalidate: () => undefined,
    handleInput: () => done(),
  }));
}

/* ------------------------------------------------------------------ *
 * Usage rendering
 * ------------------------------------------------------------------ */

const USAGE_HEADERS = ["MODEL", "INPUT", "OUTPUT", "CACHE R/W", "COST"] as const;

function usageColumnWidths(rows: UsageModelRow[]): number[] {
  const cells = (row: UsageModelRow) => [
    row.model,
    tokens(row.usage.input),
    tokens(row.usage.output),
    `${tokens(row.usage.cacheRead)}/${tokens(row.usage.cacheWrite)}`,
    row.cost !== null ? usd(row.cost) : "?",
  ];
  return USAGE_HEADERS.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => cells(row)[i].length)),
  );
}

export function renderUsageText(report: UsageReport): string {
  const lines: string[] = [
    `AgentRouter · Usage (${report.month})`,
    `Provider billing total and local session breakdown.`,
    "",
    `Provider total: ${report.providerTotal}`,
    `Local sessions: ${report.localFiles} file(s) since ${report.sinceDate}, ${report.localRecords} record(s)`,
    "",
  ];

  if (report.rows.length === 0) {
    lines.push("(no AgentRouter usage recorded in local sessions this month)");
  } else {
    const widths = usageColumnWidths(report.rows);
    lines.push(USAGE_HEADERS.map((h, i) => h.padEnd(widths[i]!)).join("  "));
    for (const row of report.rows) {
      lines.push(
        [
          row.model.padEnd(widths[0]!),
          tokens(row.usage.input).padEnd(widths[1]!),
          tokens(row.usage.output).padEnd(widths[2]!),
          `${tokens(row.usage.cacheRead)}/${tokens(row.usage.cacheWrite)}`.padEnd(widths[3]!),
          (row.cost !== null ? usd(row.cost) : "?").padEnd(widths[4]!),
        ].join("  "),
      );
    }
    lines.push("");
    const sumW = widths.slice(0, 4).reduce((sum, w) => sum + w, 0) + 3 * 2;
    lines.push(`${"TOTAL".padEnd(sumW)}  ${usd(report.totalCost)}`);
  }

  lines.push("");
  lines.push("Costs: input/output tokens x pricing. Cache tokens unpriced.");
  return lines.join("\n");
}

export function renderUsageBody(
  report: UsageReport,
  theme: Theme,
  width: number,
  clip: Clip,
  thinkingLevel?: string,
): string[] {
  const paint: StatusPainter = (token, text) => theme.fg(token as never, text);
  const lines: string[] = [
    theme.fg("accent", theme.bold(`AgentRouter · Usage (${report.month})`)),
    theme.fg("muted", "Provider billing total and local session breakdown."),
    "",
  ];

  if (report.rows.length === 0) {
    lines.push(theme.fg("muted", "(no AgentRouter usage recorded in local sessions this month)"));
  } else {
    const widths = usageColumnWidths(report.rows);
    lines.push(theme.fg("muted", theme.bold(USAGE_HEADERS.map((h, i) => h.padEnd(widths[i]!)).join("  "))));
    for (const row of report.rows) {
      const costStr = row.cost !== null ? usd(row.cost) : "?";
      lines.push(
        [
          theme.fg("accent", row.model.padEnd(widths[0]!)),
          theme.fg("dim", tokens(row.usage.input).padStart(widths[1]!)),
          theme.fg("dim", tokens(row.usage.output).padStart(widths[2]!)),
          theme.fg("dim", `${tokens(row.usage.cacheRead)}/${tokens(row.usage.cacheWrite)}`.padStart(widths[3]!)),
          theme.fg(row.cost !== null ? "success" : "muted", costStr.padStart(widths[4]!)),
        ].join("  "),
      );
    }
    const sumW = widths.slice(0, 4).reduce((sum, w) => sum + w, 0) + 3 * 2;
    lines.push(
      [
        theme.fg("muted", theme.bold("TOTAL".padEnd(sumW))),
        theme.fg("success", theme.bold(usd(report.totalCost).padStart(widths[4]!))),
      ].join("  "),
    );
  }

  const column = "Local sessions".length;
  lines.push("");
  lines.push(statusRow("Provider total", report.providerTotalState === "ok" ? "OK" : "UNAVAILABLE", [report.providerTotal], paint, report.providerTotalState === "ok" ? "success" : "warning", column));
  lines.push(statusRow("Local sessions", "SCANNED", [`${report.localFiles} files, ${report.localRecords} records (since ${report.sinceDate})`], paint, "muted", column));
  lines.push(statusRow("Priced", report.fullyPriced ? "FULL" : "PARTIAL", ["input/output tokens x pricing; cache tokens unpriced"], paint, report.fullyPriced ? "success" : "warning", column));
  lines.push("");
  lines.push(paint("accent", `${report.rows.length} models`) + paint("dim", " · [Any key] Close"));
  return frameRows(lines, width, clip, borderPainter(theme, thinkingLevel));
}

export async function showUsagePanel(ctx: ExtensionCommandContext, report: UsageReport): Promise<void> {
  const { truncateToWidth } = await import("@earendil-works/pi-tui");
  const thinkingLevel = ctx.thinkingLevel;
  await ctx.ui.custom<void>((_tui, theme, _keybindings, done) => ({
    render: (width: number) => renderUsageBody(report, theme, width, truncateToWidth, thinkingLevel),
    invalidate: () => undefined,
    handleInput: () => done(),
  }));
}

/* ------------------------------------------------------------------ *
 * Cache statistics rendering
 * ------------------------------------------------------------------ */

const CACHE_HEADERS = ["MODEL", "INPUT", "CACHE READ", "CACHE WRITE", "HIT RATE", "SAVED"] as const;

export function renderBar(percent: number, width = 12): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

function cacheColumnWidths(rows: CacheStatsModelRow[]): number[] {
  const cells = (row: CacheStatsModelRow) => [
    row.model,
    tokens(row.input),
    tokens(row.cacheRead),
    tokens(row.cacheWrite),
    pct(row.hitRate),
    row.savedUsd !== null ? usd(row.savedUsd) : "?",
  ];
  return CACHE_HEADERS.map((header, i) =>
    Math.max(header.length, ...rows.map((row) => cells(row)[i].length)),
  );
}

export function renderCacheStatsText(report: CacheStatsReport): string {
  const { config, session } = report;
  const lines: string[] = [
    "AgentRouter · Cache Statistics",
    `Policy: ${config.enabled ? "ON" : "OFF"} (${config.mode})`,
    "",
    `Session: [${renderBar(report.sessionHitRate)}] ${pct(report.sessionHitRate)} token hit`
      + ` (${session.hits}/${session.requests} reqs, ${pct(report.sessionReqHitRate)})`
      + ` | read ${tokens(session.cacheReadTokens)}, write ${tokens(session.cacheWriteTokens)},`
      + ` input ${tokens(session.inputTokens)} | est. saved ${usd(report.sessionSavedUsd)}`,
    `Monthly (${report.month}): [${renderBar(report.monthlyHitRate)}] ${pct(report.monthlyHitRate)} token hit`
      + ` (${report.localFiles} file(s), ${report.localRecords} record(s))`
      + ` | read ${tokens(report.monthlyCacheRead)}, write ${tokens(report.monthlyCacheWrite)},`
      + ` input ${tokens(report.monthlyInput)} | est. saved ${usd(report.monthlySavedUsd)}`
      + ` (of ${usd(report.monthlyUncachedUsd)} uncached)`,
  ];

  if (report.monthlyRows.length > 0) {
    lines.push("");
    const widths = cacheColumnWidths(report.monthlyRows);
    lines.push(CACHE_HEADERS.map((h, i) => h.padEnd(widths[i]!)).join("  "));
    for (const row of report.monthlyRows) {
      lines.push(
        [
          row.model.padEnd(widths[0]!),
          tokens(row.input).padEnd(widths[1]!),
          tokens(row.cacheRead).padEnd(widths[2]!),
          tokens(row.cacheWrite).padEnd(widths[3]!),
          pct(row.hitRate).padEnd(widths[4]!),
          (row.savedUsd !== null ? usd(row.savedUsd) : "?").padEnd(widths[5]!),
        ].join("  "),
      );
    }
  }

  return lines.join("\n");
}

export function renderCacheStatsBody(
  report: CacheStatsReport,
  theme: Theme,
  width: number,
  clip: Clip,
  thinkingLevel?: string,
): string[] {
  const paint: StatusPainter = (token, text) => theme.fg(token as never, text);
  const { config, session } = report;
  const column = "Local sessions".length;
  const sessionRateColor = report.sessionHitRate >= 70 ? "success" : report.sessionHitRate > 0 ? "warning" : "muted";
  const monthlyRateColor = report.monthlyHitRate >= 70 ? "success" : report.monthlyHitRate > 0 ? "warning" : "muted";

  const lines: string[] = [
    theme.fg("accent", theme.bold("AgentRouter · Cache Statistics")),
    theme.fg("muted", "Prompt cache policy, live session hits, and estimated USD savings."),
    "",
    statusRow(
      "Policy",
      config.enabled ? "ON" : "OFF",
      [`mode: ${config.mode}`],
      paint,
      config.enabled ? "success" : "warning",
      column,
    ),
    statusRow(
      "Session hits",
      `${renderBar(report.sessionHitRate)} ${pct(report.sessionHitRate)}`,
      [
        `${session.hits}/${session.requests} reqs`,
        `read ${tokens(session.cacheReadTokens)}`,
        `write ${tokens(session.cacheWriteTokens)}`,
        `saved ${usd(report.sessionSavedUsd)}`,
      ],
      paint,
      sessionRateColor,
      column,
    ),
    statusRow(
      "Monthly cache",
      `${renderBar(report.monthlyHitRate)} ${pct(report.monthlyHitRate)}`,
      [
        `read ${tokens(report.monthlyCacheRead)}`,
        `write ${tokens(report.monthlyCacheWrite)}`,
        `input ${tokens(report.monthlyInput)}`,
      ],
      paint,
      monthlyRateColor,
      column,
    ),
    statusRow(
      "Est. saved",
      usd(report.monthlySavedUsd),
      [
        `of ${usd(report.monthlyUncachedUsd)} uncached`,
        "90% GPT/Claude/DeepSeek · 75% Gemini/GLM",
      ],
      paint,
      report.monthlySavedUsd > 0 ? "success" : "muted",
      column,
    ),
    statusRow(
      "Local sessions",
      "SCANNED",
      [`${report.localFiles} files, ${report.localRecords} records (since ${report.sinceDate})`],
      paint,
      "muted",
      column,
    ),
  ];

  lines.push("");
  if (report.monthlyRows.length === 0) {
    lines.push(theme.fg("muted", "(no AgentRouter cache tokens recorded in local sessions this month)"));
  } else {
    const widths = cacheColumnWidths(report.monthlyRows);
    lines.push(theme.fg("muted", theme.bold(CACHE_HEADERS.map((h, i) => h.padEnd(widths[i]!)).join("  "))));
    for (const row of report.monthlyRows) {
      const rateColor = row.hitRate >= 70 ? "success" : row.hitRate > 0 ? "warning" : "muted";
      lines.push(
        [
          theme.fg("accent", row.model.padEnd(widths[0]!)),
          theme.fg("dim", tokens(row.input).padStart(widths[1]!)),
          theme.fg("dim", tokens(row.cacheRead).padStart(widths[2]!)),
          theme.fg("dim", tokens(row.cacheWrite).padStart(widths[3]!)),
          theme.fg(rateColor, pct(row.hitRate).padStart(widths[4]!)),
          theme.fg(row.savedUsd !== null ? "success" : "muted", (row.savedUsd !== null ? usd(row.savedUsd) : "?").padStart(widths[5]!)),
        ].join("  "),
      );
    }
  }

  lines.push("");
  lines.push(paint("accent", `${report.monthlyRows.length} models`) + paint("dim", " · [Any key] Close"));
  return frameRows(lines, width, clip, borderPainter(theme, thinkingLevel));
}

export async function showCacheStatsPanel(ctx: ExtensionCommandContext, report: CacheStatsReport): Promise<void> {
  const { truncateToWidth } = await import("@earendil-works/pi-tui");
  const thinkingLevel = ctx.thinkingLevel;
  await ctx.ui.custom<void>((_tui, theme, _keybindings, done) => ({
    render: (width: number) => renderCacheStatsBody(report, theme, width, truncateToWidth, thinkingLevel),
    invalidate: () => undefined,
    handleInput: () => done(),
  }));
}

/* ------------------------------------------------------------------ *
 * Menus
 * ------------------------------------------------------------------ */

export type MenuKey = "up" | "down" | "home" | "end" | "enter" | "escape";
export type KeyAdapter = { matches(data: string, key: MenuKey): boolean } & Record<MenuKey, MenuKey>;

export type MenuAction = "status" | "usage" | "cache";
export type CacheAction = "stats" | "reset" | "toggle" | CacheMode;
export type MenuRow<K extends string = MenuAction> = { key: K; label: string; note: string };

const MENU_TITLE = "pi-agentrouter · Menu";
const MENU_DESC = "Account tools for the AgentRouter provider.";

export class AgentRouterMenu<K extends string = MenuAction> {
  private readonly theme: Theme;
  private readonly rows: MenuRow<K>[];
  private readonly clip: Clip;
  private readonly keys: KeyAdapter;
  private readonly done: (key: K | null) => void;
  private readonly paint: (text: string) => string;
  private readonly title: string;
  private readonly desc: string;
  private index = 0;
  private readonly soft: (text: string) => string;
  private readonly column: number;
  private readonly footer = ["[↑↓] Move", "[Enter] Choose", "[Esc] Cancel"];

  constructor(
    theme: Theme,
    rows: MenuRow<K>[],
    clip: Clip,
    keys: KeyAdapter,
    done: (key: K | null) => void,
    paint: (text: string) => string,
    title = MENU_TITLE,
    desc = MENU_DESC,
  ) {
    this.theme = theme;
    this.rows = rows;
    this.clip = clip;
    this.keys = keys;
    this.done = done;
    this.paint = paint;
    this.title = title;
    this.desc = desc;
    this.soft = chosenRowPainter(theme);
    this.column = Math.max(...rows.map((row) => visibleWidth(row.label)));
  }

  handleInput(data: string): void {
    const keys = this.keys;
    if (keys.matches(data, keys.up)) {
      this.index = (this.index - 1 + this.rows.length) % this.rows.length;
      return;
    }
    if (keys.matches(data, keys.down)) {
      this.index = (this.index + 1) % this.rows.length;
      return;
    }
    if (keys.matches(data, keys.home)) {
      this.index = 0;
      return;
    }
    if (keys.matches(data, keys.end)) {
      this.index = this.rows.length - 1;
      return;
    }
    if (keys.matches(data, keys.enter)) {
      this.done(this.rows[this.index]!.key);
      return;
    }
    if (keys.matches(data, keys.escape)) this.done(null);
  }

  render(width: number): string[] {
    const t = this.theme;
    const lines = [
      t.fg("accent", t.bold(this.title)),
      t.fg("muted", this.desc),
      "",
    ];
    for (const [i, item] of this.rows.entries()) {
      const chosen = i === this.index;
      const label = chosen ? this.soft(item.label) : t.fg("text", item.label);
      const pad = " ".repeat(Math.max(0, this.column - visibleWidth(item.label)));
      const note = `${t.fg("dim", "  ·  ")}${t.fg("dim", item.note)}`;
      lines.push(`${chosen ? t.fg("accent", "→ ") : "  "}${label}${pad}${note}`);
    }
    lines.push("");
    for (const pair of packPairs(this.footer, boxInner(width))) lines.push(t.fg("dim", pair));
    return frameRows(lines, width, this.clip, this.paint);
  }
}

export async function showChoiceMenu<K extends string>(
  ctx: ExtensionCommandContext,
  title: string,
  desc: string,
  rows: MenuRow<K>[],
): Promise<K | null> {
  if (ctx.mode !== "tui") {
    const labels = rows.map((row) => `${row.label} · ${row.note}`);
    const choice = await ctx.ui.select(title, labels);
    const hit = choice ? rows.find((_row, i) => labels[i] === choice) : undefined;
    return hit ? hit.key : null;
  }
  const { Key, matchesKey, truncateToWidth } = await import("@earendil-works/pi-tui");
  return ctx.ui.custom<K | null>((tui, theme, _keybindings, done) => {
    const menu = new AgentRouterMenu<K>(
      theme,
      rows,
      truncateToWidth,
      { matches: matchesKey, up: Key.up, down: Key.down, home: Key.home, end: Key.end, enter: Key.enter, escape: Key.escape },
      done,
      borderPainter(theme, ctx.thinkingLevel),
      title,
      desc,
    );
    return {
      render: (width: number) => menu.render(width),
      invalidate: () => undefined,
      handleInput: (data: string) => {
        menu.handleInput(data);
        tui.requestRender();
      },
    };
  });
}
