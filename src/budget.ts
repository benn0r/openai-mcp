/**
 * Spend tracking and limits. Costs are estimates computed from the usage OpenAI reports (tokens or seconds) or,
 * for speech, from the input length, using a per-model price table. The limits refuse a call before it is
 * sent when the estimate would cross them, so a single call can overshoot only by the estimate's error.
 */
import type { DatabaseSync } from "node:sqlite";

/** USD per 1M tokens, per minute of audio or per 1000 input characters. */
export interface Price {
  input_text?: number;
  input_image?: number;
  input_audio?: number;
  output_text?: number;
  output_image?: number;
  per_minute?: number;
  per_1k_chars?: number;
}

export type PriceTable = Record<string, Price>;

// Defaults from OpenAI's published API prices for these models. gpt-image-2 assumes gpt-image-1's token prices;
// check https://openai.com/api/pricing and override with OPENAI_MCP_PRICES when they differ.
export const DEFAULT_PRICES: PriceTable = {
  "gpt-image-2": { input_text: 5, input_image: 10, output_image: 40 },
  "gpt-image-1": { input_text: 5, input_image: 10, output_image: 40 },
  "gpt-image-1-mini": { input_text: 2, input_image: 2.5, output_image: 8 },
  "gpt-4o-mini-tts": { per_1k_chars: 0.02 },
  "tts-1": { per_1k_chars: 0.015 },
  "tts-1-hd": { per_1k_chars: 0.03 },
  "gpt-4o-transcribe": { input_audio: 6, input_text: 2.5, output_text: 10, per_minute: 0.006 },
  "gpt-4o-mini-transcribe": { input_audio: 3, input_text: 1.25, output_text: 5, per_minute: 0.003 },
  "whisper-1": { per_minute: 0.006 },
};

const PRICE_KEYS = new Set([
  "input_text",
  "input_image",
  "input_audio",
  "output_text",
  "output_image",
  "per_minute",
  "per_1k_chars",
]);

export function parsePrices(raw: string | undefined): PriceTable {
  if (!raw?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("OPENAI_MCP_PRICES must be JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error('OPENAI_MCP_PRICES must be an object like {"model": {"output_image": 40}}');
  }
  const table: PriceTable = {};
  for (const [model, price] of Object.entries(parsed as Record<string, unknown>)) {
    if (!price || typeof price !== "object") throw new Error(`OPENAI_MCP_PRICES.${model} must be an object`);
    for (const [key, value] of Object.entries(price)) {
      if (!PRICE_KEYS.has(key) || typeof value !== "number" || !(value >= 0)) {
        throw new Error(`OPENAI_MCP_PRICES.${model}.${key} is not a known non-negative price`);
      }
    }
    table[model] = price as Price;
  }
  return table;
}

/** Token usage as returned by the images and transcription endpoints. */
export interface Usage {
  type?: string;
  seconds?: number;
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { text_tokens?: number; image_tokens?: number; audio_tokens?: number };
}

const M = 1_000_000;

export function imageCost(price: Price, usage: Usage): number {
  const details = usage.input_tokens_details ?? {};
  const textIn = details.text_tokens ?? Math.max(0, (usage.input_tokens ?? 0) - (details.image_tokens ?? 0));
  return (
    (textIn * (price.input_text ?? 0) +
      (details.image_tokens ?? 0) * (price.input_image ?? 0) +
      (usage.output_tokens ?? 0) * (price.output_image ?? 0)) /
    M
  );
}

export function transcriptionCost(price: Price, usage: Usage | undefined): number | undefined {
  if (!usage) return undefined;
  if (usage.type === "duration" || usage.seconds !== undefined) {
    return ((usage.seconds ?? 0) / 60) * (price.per_minute ?? 0);
  }
  const details = usage.input_tokens_details ?? {};
  const audio = details.audio_tokens ?? usage.input_tokens ?? 0;
  return (
    (audio * (price.input_audio ?? 0) +
      (details.text_tokens ?? 0) * (price.input_text ?? 0) +
      (usage.output_tokens ?? 0) * (price.output_text ?? 0)) /
    M
  );
}

export function speechCost(price: Price, characters: number): number {
  return (characters / 1000) * (price.per_1k_chars ?? 0);
}

/** Output tokens gpt-image models bill for a 1024x1024 image; other sizes scale with the pixel count. */
const IMAGE_TOKENS: Record<string, number> = { low: 272, medium: 1056, high: 4160, auto: 4160 };

/** Upper estimate for an image call, used only to check the limits before calling. */
export function estimateImageCost(price: Price, quality: string, size: string, count: number): number {
  const match = /^(\d+)x(\d+)$/.exec(size);
  // "auto" can pick the largest standard size.
  const pixels = match ? Number(match[1]) * Number(match[2]) : 1536 * 1024;
  const tokens = (IMAGE_TOKENS[quality] ?? IMAGE_TOKENS.high!) * Math.max(1, pixels / (1024 * 1024));
  return (count * tokens * (price.output_image ?? 0)) / M;
}

export interface Limits {
  dailyUsd: number;
  monthlyUsd: number;
}

export interface SpendSummary {
  todayUsd: number;
  monthUsd: number;
  dailyLimitUsd: number;
  monthlyLimitUsd: number;
  unpricedCallsThisMonth: number;
  byTool: { tool: string; calls: number; usd: number }[];
  /** This month, per user (ids; names are added by the caller). */
  byUser: { userId: string | null; calls: number; usd: number }[];
  /** The asking user's own spend, when a user is given. */
  mine?: { todayUsd: number; monthUsd: number; byTool: { tool: string; calls: number; usd: number }[] };
}

/** Who made a call and how; recorded with every usage row. */
export interface Caller {
  userId: string;
  channel: "mcp" | "web";
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export class Budget {
  constructor(
    private readonly db: DatabaseSync,
    private readonly limits: Limits,
    private readonly now: () => Date = () => new Date(),
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS usage (time REAL NOT NULL, tool TEXT NOT NULL, model TEXT NOT NULL, " +
        "usd REAL, units TEXT)",
    );
    const columns = new Set((db.prepare("PRAGMA table_info(usage)").all() as { name: string }[]).map((c) => c.name));
    if (!columns.has("user_id")) db.exec("ALTER TABLE usage ADD COLUMN user_id TEXT");
    if (!columns.has("channel")) db.exec("ALTER TABLE usage ADD COLUMN channel TEXT");
    db.exec("CREATE INDEX IF NOT EXISTS usage_time ON usage(time)");
  }

  /** Gives usage from before users existed to the legacy owner. */
  claimUnowned(userId: string): number {
    return Number(this.db.prepare("UPDATE usage SET user_id = ? WHERE user_id IS NULL").run(userId).changes);
  }

  /** Start of the current day and month in the server's time zone (TZ), in epoch seconds. */
  private periods(): { day: number; month: number } {
    const now = this.now();
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const month = new Date(now.getFullYear(), now.getMonth(), 1);
    return { day: day.getTime() / 1000, month: month.getTime() / 1000 };
  }

  private spentSince(since: number, userId?: string): number {
    const row = (
      userId === undefined
        ? this.db.prepare("SELECT coalesce(sum(usd), 0) AS usd FROM usage WHERE time >= ?").get(since)
        : this.db
            .prepare("SELECT coalesce(sum(usd), 0) AS usd FROM usage WHERE time >= ? AND user_id = ?")
            .get(since, userId)
    ) as { usd: number };
    return Number(row.usd);
  }

  private byTool(since: number, userId?: string): { tool: string; calls: number; usd: number }[] {
    const where = userId === undefined ? "time >= ?" : "time >= ? AND user_id = ?";
    const params = userId === undefined ? [since] : [since, userId];
    const rows = this.db
      .prepare(
        `SELECT tool, count(*) AS calls, coalesce(sum(usd), 0) AS usd FROM usage WHERE ${where} GROUP BY tool ORDER BY tool`,
      )
      .all(...params) as { tool: string; calls: number; usd: number }[];
    return rows.map((row) => ({ tool: row.tool, calls: Number(row.calls), usd: round(Number(row.usd)) }));
  }

  /** An error message when the estimated cost would exceed a limit, otherwise undefined. */
  check(estimateUsd: number): string | undefined {
    const { day, month } = this.periods();
    const today = this.spentSince(day);
    const thisMonth = this.spentSince(month);
    if (today + estimateUsd > this.limits.dailyUsd) {
      return `Daily spending limit reached: ${round(today)} of ${this.limits.dailyUsd} USD used today, this call is estimated at ${round(estimateUsd)} USD. Try a lower quality, a smaller size or fewer images, or wait until tomorrow.`;
    }
    if (thisMonth + estimateUsd > this.limits.monthlyUsd) {
      return `Monthly spending limit reached: ${round(thisMonth)} of ${this.limits.monthlyUsd} USD used this month, this call is estimated at ${round(estimateUsd)} USD.`;
    }
    return undefined;
  }

  /** Records a completed call; usd undefined means OpenAI reported no usage to price it by. */
  record(
    tool: string,
    model: string,
    usd: number | undefined,
    units: Record<string, unknown> = {},
    caller?: Caller,
  ): void {
    this.db
      .prepare("INSERT INTO usage (time, tool, model, usd, units, user_id, channel) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(
        this.now().getTime() / 1000,
        tool,
        model,
        usd ?? null,
        JSON.stringify(units),
        caller?.userId ?? null,
        caller?.channel ?? null,
      );
  }

  summary(userId?: string): SpendSummary {
    const { day, month } = this.periods();
    const users = this.db
      .prepare(
        "SELECT user_id, count(*) AS calls, coalesce(sum(usd), 0) AS usd FROM usage WHERE time >= ? GROUP BY user_id ORDER BY usd DESC",
      )
      .all(month) as { user_id: string | null; calls: number; usd: number }[];
    const unpriced = this.db.prepare("SELECT count(*) AS n FROM usage WHERE time >= ? AND usd IS NULL").get(month) as {
      n: number;
    };
    return {
      todayUsd: round(this.spentSince(day)),
      monthUsd: round(this.spentSince(month)),
      dailyLimitUsd: this.limits.dailyUsd,
      monthlyLimitUsd: this.limits.monthlyUsd,
      unpricedCallsThisMonth: Number(unpriced.n),
      byTool: this.byTool(month),
      byUser: users.map((row) => ({ userId: row.user_id, calls: Number(row.calls), usd: round(Number(row.usd)) })),
      ...(userId === undefined
        ? {}
        : {
            mine: {
              todayUsd: round(this.spentSince(day, userId)),
              monthUsd: round(this.spentSince(month, userId)),
              byTool: this.byTool(month, userId),
            },
          }),
    };
  }
}
