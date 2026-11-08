/** Display helpers for metadata. */
import type { MediaView } from "./api";

export function usd(value: number | null | undefined): string {
  if (value === null || value === undefined) return "–";
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(value < 1 ? 3 : 2)}`;
}

export function bytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "–";
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return "–";
  return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function relative(iso: string | null | undefined): string {
  if (!iso) return "";
  const seconds = (Date.now() - new Date(iso).getTime()) / 1000;
  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} h ago`;
  if (seconds < 7 * 86400) return `${Math.floor(seconds / 86400)} d ago`;
  return new Date(iso).toLocaleDateString();
}

const TOOL_LABELS: Record<string, string> = {
  generate_image: "Generate image",
  edit_image: "Edit image",
  text_to_speech: "Text to speech",
  transcribe_audio: "Transcribe",
};

export function toolLabel(item: MediaView): string {
  if (item.tool) return TOOL_LABELS[item.tool] ?? item.tool;
  if (item.source === "input") return "Upload";
  return item.source;
}

export function via(item: MediaView): string {
  if (item.channel === "web") return "Web";
  if (item.channel === "mcp") return item.client ? `MCP · ${item.client}` : "MCP";
  return "Before sign-in";
}

export function kindLabel(item: MediaView): string {
  if (item.kind === "text") return "Transcript";
  if (item.kind === "audio") return item.source === "speech" ? "Speech" : "Audio";
  return "Image";
}

/** Token counts as label/value rows, from whatever usage OpenAI reported. */
export function tokenRows(usage: Record<string, unknown> | null): [string, string][] {
  if (!usage) return [];
  const rows: [string, string][] = [];
  const num = (value: unknown) => (typeof value === "number" ? value.toLocaleString() : undefined);
  const details = (usage.input_tokens_details ?? {}) as Record<string, unknown>;
  if (num(usage.input_tokens)) rows.push(["Input tokens", num(usage.input_tokens)!]);
  if (num(details.text_tokens)) rows.push(["· text", num(details.text_tokens)!]);
  if (num(details.image_tokens)) rows.push(["· image", num(details.image_tokens)!]);
  if (num(details.audio_tokens)) rows.push(["· audio", num(details.audio_tokens)!]);
  if (num(usage.output_tokens)) rows.push(["Output tokens", num(usage.output_tokens)!]);
  if (num(usage.total_tokens)) rows.push(["Total tokens", num(usage.total_tokens)!]);
  if (num(usage.seconds)) rows.push(["Audio seconds", num(usage.seconds)!]);
  if (num(usage.characters)) rows.push(["Characters", num(usage.characters)!]);
  return rows;
}
