/** Server configuration from the environment. The OpenAI key is only used by openai.ts. */
import { DEFAULT_PRICES, parsePrices, type PriceTable } from "./budget.js";

export type Env = Record<string, string | undefined>;

export interface ModelConfig {
  default: string;
  allowed: string[];
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  /** Lowercased e-mail addresses and "@domain" entries; empty allows every user the provider authenticates. */
  allowedEmails: string[];
}

export interface AppConfig {
  publicUrl: string;
  oidc: OidcConfig;
  /** Verified e-mail of the user who receives media and usage recorded before users existed. */
  legacyOwnerEmail?: string;
  /** Built web app (index.html and assets/); defaults to dist/web next to the compiled server. */
  webRoot?: string;
  host: string;
  port: number;
  dataDir: string;
  extraAllowedHosts: string[];
  trustProxy: string;
  logLevel: string;
  openai: { apiKey: string; baseUrl: string; organization?: string; project?: string };
  imageModels: ModelConfig;
  speechModels: ModelConfig;
  transcriptionModels: ModelConfig;
  imageQuality: string;
  maxImages: number;
  prices: PriceTable;
  dailyLimitUsd: number;
  monthlyLimitUsd: number;
  retentionDays: number;
  linkTtlSeconds: number;
  inlineMaxBytes: number;
  maxInputBytes: number;
  allowUrlInput: boolean;
  uploadTtlSeconds: number;
}

export const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1", "[::1]", "::1"];

export function parsePublicUrl(raw: string | undefined): string {
  if (!raw)
    throw new Error("PUBLIC_URL is required (the exact external https origin, e.g. https://openai-mcp.example.com)");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("PUBLIC_URL is not a valid URL");
  }
  const loopback = LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("PUBLIC_URL must use https (http is only allowed for loopback tests)");
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash || url.username || url.password) {
    throw new Error("PUBLIC_URL must be an origin without path, query, fragment or credentials");
  }
  return url.origin;
}

/** An http(s) URL without query or fragment; https unless loopback. Issuers may have a path. */
function parseIssuer(raw: string | undefined): string {
  if (!raw) throw new Error("OIDC_ISSUER is required (e.g. https://id.example.com)");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("OIDC_ISSUER is not a valid URL");
  }
  const loopback = LOOPBACK_HOSTS.includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("OIDC_ISSUER must use https (http is only allowed for loopback tests)");
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error("OIDC_ISSUER must not have a query, fragment or credentials");
  }
  return url.href.replace(/\/+$/, "");
}

export function parseBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  return undefined;
}

function number(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max)
    throw new Error(`${name} must be between ${min} and ${max}`);
  return value;
}

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** Default model first; every allowed model needs a price so that the budget can account for it. */
function models(env: Env, name: string, fallback: string[], prices: PriceTable): ModelConfig {
  const allowed = env[`${name}S`] !== undefined ? list(env[`${name}S`]) : fallback;
  const chosen = env[name]?.trim() || allowed[0];
  if (!chosen) throw new Error(`${name}S must list at least one model`);
  const all = allowed.includes(chosen) ? allowed : [chosen, ...allowed];
  for (const model of all) {
    if (!prices[model]) throw new Error(`No price for model ${model}: add it to OPENAI_MCP_PRICES`);
  }
  return { default: chosen, allowed: all };
}

function baseUrl(raw: string | undefined): string {
  const value = (raw || "https://api.openai.com/v1").replace(/\/+$/, "");
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("OPENAI_BASE_URL must be http(s)");
  return value;
}

export function loadConfig(env: Env): AppConfig {
  const clientId = env.OIDC_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.OIDC_CLIENT_SECRET ?? "";
  if (!clientId) throw new Error("OIDC_CLIENT_ID is required");
  if (!clientSecret) throw new Error("OIDC_CLIENT_SECRET is required");
  const apiKey = env.OPENAI_API_KEY ?? "";
  if (!apiKey) throw new Error("OPENAI_API_KEY is required");
  const port = Number.parseInt(env.PORT ?? "8080", 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid port");
  const prices = { ...DEFAULT_PRICES, ...parsePrices(env.OPENAI_MCP_PRICES) };
  const quality = env.OPENAI_IMAGE_QUALITY?.trim() || "medium";
  if (!["low", "medium", "high", "auto"].includes(quality)) {
    throw new Error("OPENAI_IMAGE_QUALITY must be low, medium, high or auto");
  }
  return {
    publicUrl: parsePublicUrl(env.PUBLIC_URL),
    oidc: {
      issuer: parseIssuer(env.OIDC_ISSUER),
      clientId,
      clientSecret,
      scopes: env.OIDC_SCOPES || "openid email profile",
      allowedEmails: list(env.OIDC_ALLOWED_EMAILS).map((entry) => entry.toLowerCase()),
    },
    legacyOwnerEmail: env.LEGACY_OWNER_EMAIL?.trim().toLowerCase() || undefined,
    webRoot: env.WEB_ROOT || undefined,
    host: env.HOST || "0.0.0.0",
    port,
    dataDir: env.DATA_DIR || "/data",
    extraAllowedHosts: list(env.EXTRA_ALLOWED_HOSTS).map((host) => host.toLowerCase()),
    trustProxy: env.TRUST_PROXY || "loopback, linklocal, uniquelocal",
    logLevel: env.LOG_LEVEL || "info",
    openai: {
      apiKey,
      baseUrl: baseUrl(env.OPENAI_BASE_URL),
      organization: env.OPENAI_ORG_ID || undefined,
      project: env.OPENAI_PROJECT_ID || undefined,
    },
    imageModels: models(env, "OPENAI_IMAGE_MODEL", ["gpt-image-2", "gpt-image-1", "gpt-image-1-mini"], prices),
    speechModels: models(env, "OPENAI_SPEECH_MODEL", ["gpt-4o-mini-tts", "tts-1", "tts-1-hd"], prices),
    transcriptionModels: models(
      env,
      "OPENAI_TRANSCRIPTION_MODEL",
      ["gpt-4o-transcribe", "gpt-4o-mini-transcribe", "whisper-1"],
      prices,
    ),
    imageQuality: quality,
    maxImages: number(env, "OPENAI_MCP_MAX_IMAGES", 4, 1, 10),
    prices,
    dailyLimitUsd: number(env, "OPENAI_MCP_DAILY_LIMIT_USD", 5, 0, 1_000_000),
    monthlyLimitUsd: number(env, "OPENAI_MCP_MONTHLY_LIMIT_USD", 50, 0, 1_000_000),
    retentionDays: number(env, "OPENAI_MCP_RETENTION_DAYS", 30, 0, 36500),
    linkTtlSeconds: number(env, "OPENAI_MCP_LINK_TTL_HOURS", 24, 1, 24 * 30) * 3600,
    inlineMaxBytes: number(env, "OPENAI_MCP_INLINE_MAX_BYTES", 3_500_000, 0, 20_000_000),
    maxInputBytes: number(env, "OPENAI_MCP_MAX_INPUT_MB", 25, 1, 50) * 1024 * 1024,
    allowUrlInput: parseBool(env.OPENAI_MCP_ALLOW_URL_INPUT) ?? true,
    uploadTtlSeconds: number(env, "OPENAI_MCP_UPLOAD_TTL_MINUTES", 15, 1, 24 * 60) * 60,
  };
}
