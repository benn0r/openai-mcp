/**
 * The MCP tools. A fresh McpServer is built per request (stateless transport); only enabled tools are
 * registered. Tool results never echo secrets; logs carry tool names, outcomes, durations and costs only.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { Budget, estimateImageCost, imageCost, speechCost, transcriptionCost } from "./budget.js";
import type { AppConfig } from "./config.js";
import { FetchError, fetchPublic, type FetchOptions } from "./fetchurl.js";
import { log } from "./log.js";
import { EXTENSIONS, Library, sniffImage, type MediaRecord } from "./media.js";
import { OpenAIClient, OpenAIError, type FilePart, type ImageResult } from "./openai.js";

export const VERSION = "0.1.0";

export type ToolConfig = Pick<
  AppConfig,
  | "imageModels"
  | "speechModels"
  | "transcriptionModels"
  | "imageQuality"
  | "maxImages"
  | "prices"
  | "inlineMaxBytes"
  | "maxInputBytes"
  | "allowUrlInput"
  | "uploadTtlSeconds"
>;

export interface ToolDeps {
  config: ToolConfig;
  openai: OpenAIClient;
  library: Library;
  budget: Budget;
  allowed: Set<string>;
  /** Tests only: lets URL inputs reach a loopback server. */
  fetchLookup?: FetchOptions["lookup"];
}

export const VOICES = [
  "alloy",
  "ash",
  "ballad",
  "cedar",
  "coral",
  "echo",
  "fable",
  "marin",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
] as const;

const SPEECH_FORMATS: Record<string, string> = {
  mp3: "audio/mpeg",
  opus: "audio/ogg",
  aac: "audio/aac",
  flac: "audio/flac",
  wav: "audio/wav",
  pcm: "audio/L16",
};

const AUDIO_EXTENSIONS = new Set(["flac", "m4a", "mp3", "mp4", "mpeg", "mpga", "ogg", "opus", "wav", "webm"]);
const AUDIO_TYPES: Record<string, string> = {
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/opus": "opus",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/webm": "webm",
  "video/mp4": "mp4",
  "video/webm": "webm",
};

export const INSTRUCTIONS = `Generates and edits images with OpenAI image models, turns text into speech and transcribes audio.
Generated images and speech are saved in a media library (ids like img_… and aud_…) and come with a signed download link that expires; show the link when the user needs the file. Pass an id back to edit_image instead of re-sending image data. To use a local file, prefer a public URL or, when you can run shell commands, create_upload and send the file with curl; base64 data has to be written out token by token and is only practical for files of a few kilobytes. Every call costs money and counts against a daily and monthly limit: use the default quality unless the user asks for more, generate one image unless asked for several, and call get_usage when the user asks about costs.`;

/** An error whose message is safe to show to the assistant. */
class InputError extends Error {}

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
type FileRef = z.infer<typeof fileRef>;

function text(value: unknown): { type: "text"; text: string } {
  return { type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) };
}

function enumOf(values: string[]) {
  return z.enum(values as [string, ...string[]]);
}

function iso(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

export function createMcpServer(deps: ToolDeps): McpServer {
  const { config, openai, library, budget, allowed } = deps;
  const server = new McpServer({ name: "openai-mcp", version: VERSION }, { instructions: INSTRUCTIONS });

  const describe = (record: MediaRecord, withLink = true) => ({
    id: record.id,
    kind: record.kind,
    mime: record.mime,
    bytes: record.bytes,
    source: record.source,
    model: record.model,
    prompt: record.prompt && record.prompt.length > 300 ? `${record.prompt.slice(0, 300)}…` : record.prompt,
    params: record.params,
    parents: record.parents.length ? record.parents : undefined,
    cost_usd: record.usd,
    created: iso(record.created),
    expires: iso(record.expires),
    ...(withLink ? (({ url, expires }) => ({ url, link_expires: iso(expires) }))(library.link(record)) : {}),
  });

  const imageBlocks = (records: MediaRecord[], inline: boolean) => {
    if (!inline) return [];
    return records
      .filter((record) => record.bytes <= config.inlineMaxBytes)
      .map((record) => ({
        type: "image" as const,
        data: library.read(record).toString("base64"),
        mimeType: record.mime,
      }));
  };

  async function loadFile(ref: FileRef): Promise<{ data: Buffer; contentType: string; filename: string; id?: string }> {
    const given = [ref.media_id, ref.url, ref.data].filter((value) => value !== undefined && value !== "");
    if (given.length !== 1) throw new InputError("Give exactly one of media_id, url or data.");
    const id = ref.media_id ?? (ref.url ? library.idFromOwnLink(ref.url) : undefined);
    if (id !== undefined) {
      const record = library.get(id);
      if (!record) throw new InputError(`Media ${id} does not exist or has expired.`);
      return {
        data: library.read(record),
        contentType: record.mime,
        filename: `${record.id}.${EXTENSIONS[record.mime] ?? "bin"}`,
        id,
      };
    }
    if (ref.url) {
      if (!config.allowUrlInput) throw new InputError("URL inputs are disabled on this server; pass media_id or data.");
      return fetchPublic(ref.url, { maxBytes: config.maxInputBytes, lookup: deps.fetchLookup });
    }
    const data = Buffer.from(ref.data!.replace(/^data:[^,]*,/, ""), "base64");
    if (data.length === 0) throw new InputError("data is empty or not base64.");
    if (data.length > config.maxInputBytes)
      throw new InputError(`The file is larger than ${config.maxInputBytes} bytes.`);
    return { data, contentType: "application/octet-stream", filename: ref.filename ?? "input" };
  }

  /** An input image as a file part, saved to the library (so it can be referenced again) unless it is ours. */
  async function loadImage(ref: FileRef, label: string): Promise<{ part: FilePart; id: string }> {
    const file = await loadFile(ref);
    const mime = sniffImage(file.data);
    if (!mime) throw new InputError(`${label} is not a PNG, JPEG or WebP image.`);
    const id = file.id ?? library.add({ kind: "image", mime, data: file.data, source: "input" }).id;
    return { part: { data: file.data, mime, filename: `${id}.${EXTENSIONS[mime]}` }, id };
  }

  /** Runs a tool body, turning expected failures into tool errors and logging the outcome. */
  const run =
    <A>(tool: string, body: (args: A, signal: AbortSignal) => Promise<CallToolResult>) =>
    async (args: A, extra: { signal: AbortSignal }): Promise<CallToolResult> => {
      const started = Date.now();
      try {
        const result = await body(args, extra.signal);
        log("info", "tool call", { tool, isError: Boolean(result.isError), ms: Date.now() - started });
        return result;
      } catch (error) {
        const known = error instanceof InputError || error instanceof OpenAIError || error instanceof FetchError;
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
  type ImageArgs = {
    prompt: string;
    model?: string;
    size?: string;
    quality?: string;
    background?: string;
    output_format?: string;
    output_compression?: number;
    n?: number;
    inline?: boolean;
  };

  function imageRequest(args: ImageArgs) {
    const model = args.model ?? config.imageModels.default;
    const request = {
      model,
      prompt: args.prompt,
      n: args.n ?? 1,
      size: args.size ?? "1024x1024",
      quality: args.quality ?? config.imageQuality,
      background: args.background,
      output_format: args.output_format ?? "png",
      output_compression: args.output_compression,
    };
    return { model, price: config.prices[model]!, request };
  }

  function saveImages(
    tool: string,
    result: ImageResult,
    request: ReturnType<typeof imageRequest>,
    source: "generated" | "edited",
    parents: string[],
    inline: boolean,
  ): CallToolResult {
    const usd = result.usage ? imageCost(request.price, result.usage) : undefined;
    budget.record(tool, request.model, usd, result.usage ? { ...result.usage } : {});
    const mime = `image/${request.request.output_format}`;
    const { model, prompt, ...params } = request.request;
    const records = result.images.map((data) =>
      library.add({
        kind: "image",
        mime: sniffImage(data) ?? mime,
        data,
        source,
        model,
        prompt,
        params: {
          size: params.size,
          quality: params.quality,
          background: params.background,
          format: params.output_format,
        },
        parents,
        usd: usd === undefined ? undefined : usd / result.images.length,
      }),
    );
    const summary = {
      images: records.map((record, index) => ({ ...describe(record), revised_prompt: result.revisedPrompts[index] })),
      cost_usd: usd,
      note:
        inline && records.some((record) => record.bytes > config.inlineMaxBytes)
          ? "Some images are too large to show inline; use the links."
          : undefined,
    };
    return { content: [text(summary), ...imageBlocks(records, inline)] };
  }

  if (allowed.has("generate_image")) {
    server.registerTool(
      "generate_image",
      {
        title: "Generate image",
        description: "Create images from a text prompt with an OpenAI image model. Costs money per image.",
        inputSchema: imageShape,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      run("generate_image", async (args: ImageArgs, signal) => {
        const request = imageRequest(args);
        const limit = budget.check(
          estimateImageCost(request.price, request.request.quality, request.request.size, request.request.n),
        );
        if (limit) return refused(limit);
        const result = await openai.generateImage(request.request, signal);
        return saveImages("generate_image", result, request, "generated", [], args.inline ?? true);
      }),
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
      run("edit_image", async (args: ImageArgs & { images: FileRef[]; mask?: FileRef }, signal) => {
        const request = imageRequest(args);
        const estimate =
          estimateImageCost(request.price, request.request.quality, request.request.size, request.request.n) +
          (args.images.length * 1500 * (request.price.input_image ?? 0)) / 1_000_000;
        const limit = budget.check(estimate);
        if (limit) return refused(limit);
        const inputs = [];
        for (const [index, ref] of args.images.entries()) inputs.push(await loadImage(ref, `images[${index}]`));
        const mask = args.mask ? await loadImage(args.mask, "mask") : undefined;
        if (mask && mask.part.mime !== "image/png")
          throw new InputError("The mask must be a PNG with an alpha channel.");
        const result = await openai.editImage(
          { ...request.request, images: inputs.map((input) => input.part), mask: mask?.part },
          signal,
        );
        return saveImages(
          "edit_image",
          result,
          request,
          "edited",
          inputs.map((input) => input.id),
          args.inline ?? true,
        );
      }),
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
      run(
        "text_to_speech",
        async (
          args: {
            text: string;
            voice?: string;
            model?: string;
            instructions?: string;
            format?: string;
            speed?: number;
          },
          signal,
        ) => {
          const model = args.model ?? config.speechModels.default;
          const price = config.prices[model]!;
          const usd = speechCost(price, args.text.length + (args.instructions?.length ?? 0));
          const limit = budget.check(usd);
          if (limit) return refused(limit);
          const format = args.format ?? "mp3";
          const voice = args.voice ?? "alloy";
          const data = await openai.speech(
            {
              model,
              input: args.text,
              voice,
              instructions: args.instructions,
              response_format: format,
              speed: args.speed,
            },
            signal,
          );
          budget.record("text_to_speech", model, usd, { characters: args.text.length });
          const record = library.add({
            kind: "audio",
            mime: SPEECH_FORMATS[format]!,
            data,
            source: "speech",
            model,
            prompt: args.text,
            params: { voice, format, instructions: args.instructions, speed: args.speed },
            usd,
          });
          return { content: [text({ audio: describe(record), cost_usd: usd })] };
        },
      ),
    );
  }

  if (allowed.has("transcribe_audio")) {
    server.registerTool(
      "transcribe_audio",
      {
        title: "Transcribe audio",
        description:
          "Transcribe speech in an audio or video file (mp3, mp4, m4a, wav, webm, ogg, flac; up to 25 MB) to text. Pass a public URL or a media id (from create_upload for local files); base64 data only for tiny files.",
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
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
      run(
        "transcribe_audio",
        async (
          args: { audio: FileRef; model?: string; language?: string; prompt?: string; format?: string },
          signal,
        ) => {
          const model = args.model ?? config.transcriptionModels.default;
          const limit = budget.check(0);
          if (limit) return refused(limit);
          const file = await loadFile(args.audio);
          let ext = /\.([a-z0-9]+)$/i.exec(file.filename)?.[1]?.toLowerCase();
          if (!ext || !AUDIO_EXTENSIONS.has(ext)) ext = AUDIO_TYPES[file.contentType] ?? EXTENSIONS[file.contentType];
          if (!ext || !AUDIO_EXTENSIONS.has(ext)) {
            throw new InputError("Unsupported audio type; use mp3, mp4, m4a, wav, webm, ogg or flac.");
          }
          const format = args.format ?? "text";
          const result = await openai.transcribe(
            {
              model,
              file: { data: file.data, mime: file.contentType, filename: `audio.${ext}` },
              language: args.language,
              prompt: args.prompt,
              response_format: format === "text" ? "json" : format,
            },
            signal,
          );
          const usd = transcriptionCost(config.prices[model]!, result.usage);
          budget.record("transcribe_audio", model, usd, result.usage ? { ...result.usage } : {});
          const transcript = format === "text" ? result.text : result.body;
          const footer = `\n\n[${model}${usd === undefined ? ", cost not reported" : `, ~${usd.toFixed(4)} USD`}]`;
          return { content: [text(transcript + footer)] };
        },
      ),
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
      run("create_upload", async () => {
        const ticket = library.uploadTicket(config.uploadTtlSeconds);
        return {
          content: [
            text({
              upload_url: ticket.url,
              expires: iso(ticket.expires),
              max_bytes: config.maxInputBytes,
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
        description: "List generated and input images and generated speech, newest first, with download links.",
        inputSchema: {
          kind: z.enum(["image", "audio"]).optional(),
          query: z.string().max(200).optional().describe("Only items whose prompt contains this text."),
          limit: z.number().int().min(1).max(50).optional().describe("Default 20."),
          before: z.string().optional().describe("Id of the last item of the previous page."),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      run("list_media", async (args: { kind?: "image" | "audio"; query?: string; limit?: number; before?: string }) => {
        const limit = args.limit ?? 20;
        const items = library.list({ kind: args.kind, query: args.query, limit, before: args.before });
        return {
          content: [
            text({
              items: items.map((item) => describe(item)),
              next: items.length === limit ? items.at(-1)!.id : null,
            }),
          ],
        };
      }),
    );
  }

  if (allowed.has("get_media")) {
    server.registerTool(
      "get_media",
      {
        title: "Get media",
        description: "Details and a fresh download link for one media item; images are shown inline by default.",
        inputSchema: { id: z.string(), inline: z.boolean().optional().describe("Return the image (default true).") },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      run("get_media", async (args: { id: string; inline?: boolean }) => {
        const record = library.get(args.id);
        if (!record) return refused(`Media ${args.id} does not exist or has expired.`);
        const blocks = record.kind === "image" ? imageBlocks([record], args.inline ?? true) : [];
        return { content: [text(describe(record)), ...blocks] };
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
      run("delete_media", async (args: { id: string }) =>
        library.delete(args.id)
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
        description: "Estimated OpenAI spend today and this month, the limits, and a breakdown by tool.",
        inputSchema: {},
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      run("get_usage", async () => ({
        content: [
          text({
            ...budget.summary(),
            note: "Estimates from reported usage and the configured price table; OpenAI's billing page is authoritative.",
          }),
        ],
      })),
    );
  }

  return server;
}
