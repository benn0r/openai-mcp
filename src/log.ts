/**
 * JSON-lines logger on stdout. Callers pass only safe, structured fields:
 * never tokens, keys, passwords, query strings, tool arguments, prompts or media.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

const WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

let threshold = WEIGHT.info;

export function setLogLevel(level: string | undefined): void {
  const key = (level ?? "info").toLowerCase() as LogLevel;
  threshold = WEIGHT[key] ?? WEIGHT.info;
}

export function log(level: LogLevel, msg: string, fields: Record<string, unknown> = {}): void {
  if (WEIGHT[level] < threshold) return;
  process.stdout.write(JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields }) + "\n");
}
