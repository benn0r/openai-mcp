/**
 * Tool policy. Every tool can be switched with OPENAI_MCP_ENABLE_<TOOL>=true|false; the group switches
 * OPENAI_MCP_ENABLE_IMAGE, _AUDIO, _LIBRARY and _DELETE apply below the tool flags.
 */
import { parseBool, type Env } from "./config.js";

export type Group = "IMAGE" | "AUDIO" | "LIBRARY" | "DELETE";

export interface Feature {
  group: Group;
  tool: string;
  enabledByDefault: boolean;
}

export const FEATURES: readonly Feature[] = [
  { group: "IMAGE", tool: "generate_image", enabledByDefault: true },
  { group: "IMAGE", tool: "edit_image", enabledByDefault: true },
  { group: "AUDIO", tool: "text_to_speech", enabledByDefault: true },
  { group: "AUDIO", tool: "transcribe_audio", enabledByDefault: true },
  { group: "LIBRARY", tool: "create_upload", enabledByDefault: true },
  { group: "LIBRARY", tool: "list_media", enabledByDefault: true },
  { group: "LIBRARY", tool: "get_media", enabledByDefault: true },
  { group: "LIBRARY", tool: "get_usage", enabledByDefault: true },
  { group: "DELETE", tool: "delete_media", enabledByDefault: false },
];

/** Tool flag > group flag > default. */
export function featureEnabled(feature: Feature, env: Env): boolean {
  return (
    parseBool(env[`OPENAI_MCP_ENABLE_${feature.tool.toUpperCase()}`]) ??
    parseBool(env[`OPENAI_MCP_ENABLE_${feature.group}`]) ??
    feature.enabledByDefault
  );
}

export function enabledTools(env: Env): Set<string> {
  return new Set(FEATURES.filter((feature) => featureEnabled(feature, env)).map((feature) => feature.tool));
}
