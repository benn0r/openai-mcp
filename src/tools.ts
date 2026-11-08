/**
 * The MCP tools: thin wrappers around MediaService. A fresh McpServer is built per request (stateless
 * transport); only enabled tools are registered. Each call acts for the user the OAuth token belongs to, so its
 * media and usage land in that user's library. Tool results never echo secrets; logs carry tool names,
 * outcomes, durations and costs only.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { FetchError } from "./fetchurl.js";
import { log } from "./log.js";
import type { MediaRecord } from "./media.js";
import { principalOf } from "./oauth/provider.js";
import { OpenAIError } from "./openai.js";
import {
  InputError,
  LimitError,
  MediaService,
  VOICES,
  type Actor,
  type FileRef,
  type ImageArgs,
  type SpeechArgs,
  type TranscribeArgs,
} from "./service.js";

export const VERSION = "0.2.0";
export { VOICES };

export interface ToolDeps {
  service: MediaService;
  allowed: Set<string>;
}

export const INSTRUCTIONS = `Generates and edits images with OpenAI image models, turns text into speech and transcribes audio.
Generated images, speech and transcripts are saved in the user's media library (ids like img_…, aud_… and txt_…), which the user can also browse in the web app; they come with a signed download link that expires; show the link when the user needs the file. Pass an id back to edit_image instead of re-sending image data. To use a local file, prefer a public URL or, when you can run shell commands, create_upload and send the file with curl; base64 data has to be written out token by token and is only practical for files of a few kilobytes. Every call costs money and counts against a daily and monthly limit: use the default quality unless the user asks for more, generate one image unless asked for several, and call get_usage when the user asks about costs.`;

const fileRef = z
  .object({
    media_id: z.string().optional().describe("Id of an item in the media library (img_… or aud_…)."),
    url: z.string().optional().describe("Public http(s) URL to download, or a link returned by this server."),
    data: z
      .string()
      .optional()
      .describe(
        "Base64-encoded file content (no data: prefix). Very slow beyond a few KB; prefer url or create_upload.",
      ),
    filename: z.string().max(128).optional().describe("File name for base64 data, used to detect the audio type."),
  })
  .describe("Exactly one of media_id, url or data.");

function text(value: unknown): { type: "text"; text: string } {
  return { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) };
}

function enumOf(values: string[]) {
  return z.enum(values as [string, ...string[]]);
}

export function createMcpServer(deps: ToolDeps): McpServer {
  const { service, allowed } = deps;
  const { config, library } = service;
  const server = new McpServer({ name: "openai-mcp", version: VERSION }, { instructions: INSTRUCTIONS });

  const imageBlocks = (records: MediaRecord[], inline: boolean) => {
    if (!inline) return [];
    return records
      .filter((record) => record.kind === "image" && record.bytes <= config.inlineMaxBytes)
      .map((record) => ({
        type: "image" as const,
        data: library.read(record).toString("base64"),
        mimeType: record.mime,
      }));
  };

  /** Runs a tool body for the token's user, turning expected failures into tool errors and logging the outcome. */
  const run =
    <A>(tool: string, body: (args: A, actor: Actor, signal: AbortSignal) => Promise<CallToolResult>) =>
    async (args: A, extra: { signal: AbortSignal; authInfo?: AuthInfo }): Promise<CallToolResult> => {
      const started = Date.now();
      try {
        const principal = principalOf(extra.authInfo);
        const actor: Actor = { userId: principal.userId, channel: "mcp", client: principal.clientName };
        const result = await body(args, actor, extra.signal);
        log("info", "tool call", { tool, isError: Boolean(result.isError), ms: Date.now() - started });
        return result;
      } catch (error) {
        const known =
          error instanceof InputError ||
          error instanceof LimitError ||
          error instanceof OpenAIError ||
          error instanceof FetchError;
        log(known ? "info" : "error", "tool call failed", {
          tool,
          ms: Date.now() - started,
          ...(error instanceof OpenAIError ? { status: error.status } : {}),
          ...(known ? {} : { error: error instanceof Error ? error.message : String(error) }),
        });
        return { content: [text(known ? (error as Error).message : "Internal error.")], isError: true };
      }
    };

  const refused = (message: string): CallToolResult => ({ content: [text(message)], isError: true });

  const imageShape = {
    prompt: z.string().min(1).max(32000).describe("What to create, or how to change the input images."),
    model: enumOf(config.imageModels.allowed).optional().describe(`Default ${config.imageModels.default}.`),
    size: z
      .string()
      .regex(/^(auto|\d{3,4}x\d{3,4})$/)
      .optional()
      .describe('WIDTHxHEIGHT such as 1024x1024, 1536x1024, 1024x1536, or "auto". Default 1024x1024.'),
    quality: z
      .enum(["low", "medium", "high", "auto"])
      .optional()
      .describe(`Default ${config.imageQuality}. high costs roughly four times medium.`),
    background: z
      .enum(["auto", "opaque", "transparent"])
      .optional()
      .describe("transparent needs png or webp output and a model that supports it."),
    output_format: z.enum(["png", "jpeg", "webp"]).optional().describe("Default png."),
    output_compression: z.number().int().min(0).max(100).optional().describe("0–100, for jpeg and webp."),
    n: z.number().int().min(1).max(config.maxImages).optional().describe("Number of images, default 1."),
    inline: z.boolean().optional().describe("Return the images in the result for viewing (default true)."),
  };
  type InlineArgs = ImageArgs & { inline?: boolean };

  const imageResult = (
    result: Awaited<ReturnType<MediaService["generateImage"]>>,
    inline: boolean,
  ): CallToolResult => ({
    content: [
      text({
        images: result.images,
        cost_usd: result.cost_usd,
        note:
          inline && result.records.some((record) => record.bytes > config.inlineMaxBytes)
            ? "Some images are too large to show inline; use the links."
            : undefined,
      }),
      ...imageBlocks(result.records, inline),
    ],
  });

  if (allowed.has("generate_image")) {
    server.registerTool(
      "generate_image",
      {
        title: "Generate image",
        description: "Create images from a text prompt with an OpenAI image model. Costs money per image.",
        inputSchema: imageShape,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      run("generate_image", async (args: InlineArgs, actor, signal) =>
        imageResult(await service.generateImage(actor, args, signal), args.inline ?? true),
      ),
    );
  }

  if (allowed.has("edit_image")) {
    server.registerTool(
      "edit_image",
      {
        title: "Edit image",
        description:
          "Change or combine existing images with a prompt: edit one image, or pass several reference images (for example a product and a scene). An optional PNG mask with transparent areas limits the edit to those areas. Costs money per image.",
        inputSchema: {
          ...imageShape,
          images: z.array(fileRef).min(1).max(16).describe("Input images, first one is the main image."),
          mask: fileRef.optional().describe("PNG with an alpha channel, same size as the first image."),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      run("edit_image", async (args: InlineArgs & { images: FileRef[]; mask?: FileRef }, actor, signal) =>
        imageResult(await service.editImage(actor, args, signal), args.inline ?? true),
      ),
    );
  }

  if (allowed.has("text_to_speech")) {
    server.registerTool(
      "text_to_speech",
      {
        title: "Text to speech",
        description:
          "Turn text into spoken audio, saved in the media library with a download link. gpt-4o-mini-tts follows style instructions such as tone, pace or accent.",
        inputSchema: {
          text: z.string().min(1).max(4096),
          voice: z.enum(VOICES).optional().describe("Default alloy."),
          model: enumOf(config.speechModels.allowed).optional().describe(`Default ${config.speechModels.default}.`),
          instructions: z.string().max(2000).optional().describe("How to speak, e.g. 'calm and slow, warm tone'."),
          format: z.enum(["mp3", "opus", "aac", "flac", "wav", "pcm"]).optional().describe("Default mp3."),
          speed: z.number().min(0.25).max(4).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      run("text_to_speech", async (args: SpeechArgs, actor, signal) => {
        const result = await service.speech(actor, args, signal);
        return { content: [text({ audio: result.audio, cost_usd: result.cost_usd })] };
      }),
    );
  }

  if (allowed.has("transcribe_audio")) {
    server.registerTool(
      "transcribe_audio",
      {
        title: "Transcribe audio",
        description:
          "Transcribe speech in an audio or video file (mp3, mp4, m4a, wav, webm, ogg, flac; up to 25 MB) to text; the transcript is saved in the media library. Pass a public URL or a media id (from create_upload for local files); base64 data only for tiny files.",
        inputSchema: {
          audio: fileRef,
          model: enumOf(config.transcriptionModels.allowed)
            .optional()
            .describe(`Default ${config.transcriptionModels.default}.`),
          language: z
            .string()
            .regex(/^[a-z]{2}$/)
            .optional()
            .describe("ISO-639-1 code such as en or de; improves accuracy."),
          prompt: z.string().max(1000).optional().describe("Names, terms or context to guide spelling."),
          format: z
            .enum(["text", "srt", "vtt", "verbose_json"])
            .optional()
            .describe("text (default); srt, vtt and verbose_json timestamps need whisper-1."),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      run("transcribe_audio", async (args: TranscribeArgs, actor, signal) => {
        const result = await service.transcribe(actor, args, signal);
        const usd = result.cost_usd;
        const footer = `\n\n[${result.model}${usd === undefined ? ", cost not reported" : `, ~${usd.toFixed(4)} USD`}; saved as ${result.record.id}]`;
        return { content: [text(result.text + footer)] };
      }),
    );
  }

  if (allowed.has("create_upload")) {
    server.registerTool(
      "create_upload",
      {
        title: "Create upload URL",
        description:
          "Get a signed, single-use URL to send a local image or audio file straight to the media library, much faster than base64 data. Only useful when you can run shell commands (e.g. Claude Code): run the returned curl command; it answers with the media_id to pass to edit_image or transcribe_audio.",
        inputSchema: {},
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      run("create_upload", async (_args, actor) => {
        const ticket = service.createUpload(actor);
        return {
          content: [
            text({
              upload_url: ticket.url,
              expires: ticket.expires,
              max_bytes: ticket.maxBytes,
              curl: `curl -sS --fail-with-body -T <file> '${ticket.url}'`,
              note: "Accepts one PNG, JPEG or WebP image or mp3, mp4, m4a, wav, webm, ogg or flac file. The response is JSON with media_id.",
            }),
          ],
        };
      }),
    );
  }

  if (allowed.has("list_media")) {
    server.registerTool(
      "list_media",
      {
        title: "List media",
        description:
          "List the user's images, audio and transcripts (generated, edited and uploaded), newest first, with download links.",
        inputSchema: {
          kind: z.enum(["image", "audio", "text"]).optional(),
          query: z.string().max(200).optional().describe("Only items whose prompt contains this text."),
          limit: z.number().int().min(1).max(50).optional().describe("Default 20."),
          before: z.string().optional().describe("Id of the last item of the previous page."),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      run(
        "list_media",
        async (args: { kind?: "image" | "audio" | "text"; query?: string; limit?: number; before?: string }, actor) => {
          const limit = args.limit ?? 20;
          const items = library.list({
            userId: actor.userId,
            kind: args.kind,
            query: args.query,
            limit,
            before: args.before,
          });
          return {
            content: [
              text({
                items: items.map((item) => service.describe(item)),
                next: items.length === limit ? items.at(-1)!.id : null,
              }),
            ],
          };
        },
      ),
    );
  }

  if (allowed.has("get_media")) {
    server.registerTool(
      "get_media",
      {
        title: "Get media",
        description:
          "Details and a fresh download link for one media item; images are shown inline by default, transcripts as text.",
        inputSchema: { id: z.string(), inline: z.boolean().optional().describe("Return the image (default true).") },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      run("get_media", async (args: { id: string; inline?: boolean }, actor) => {
        const record = library.get(args.id, actor.userId);
        if (!record) return refused(`Media ${args.id} does not exist or has expired.`);
        const blocks =
          record.kind === "text"
            ? [text(library.read(record).toString("utf8"))]
            : imageBlocks([record], args.inline ?? true);
        return { content: [text(service.describe(record, { fullPrompt: true })), ...blocks] };
      }),
    );
  }

  if (allowed.has("delete_media")) {
    server.registerTool(
      "delete_media",
      {
        title: "Delete media",
        description: "Permanently delete one item from the media library. Its links stop working.",
        inputSchema: { id: z.string() },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      },
      run("delete_media", async (args: { id: string }, actor) =>
        library.delete(args.id, actor.userId)
          ? { content: [text(`Deleted ${args.id}.`)] }
          : refused(`Media ${args.id} does not exist or has expired.`),
      ),
    );
  }

  if (allowed.has("get_usage")) {
    server.registerTool(
      "get_usage",
      {
        title: "Get usage",
        description:
          "Estimated OpenAI spend today and this month (everyone's, against the shared limits, and the user's own), with a breakdown by tool.",
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      run("get_usage", async (_args, actor) => {
        const { byUser: _byUser, ...summary } = service.budget.summary(actor.userId);
        return {
          content: [
            text({
              ...summary,
              note: "Estimates from reported usage and the configured price table; OpenAI's billing page is authoritative.",
            }),
          ],
        };
      }),
    );
  }

  return server;
}
