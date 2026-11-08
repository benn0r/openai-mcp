/**
 * The operations behind the MCP tools and the web API: image generation and editing, speech, transcription,
 * uploads and the media library. Both front ends call these with the acting user and channel, so every item and
 * usage row records who made it, how (tool, MCP client or web), the model, prompt, parameters, token usage, cost
 * and the time the OpenAI call took.
 */
import { performance } from "node:perf_hooks";
import { Budget, estimateImageCost, imageCost, speechCost, transcriptionCost, type Caller } from "./budget.js";
import type { AppConfig } from "./config.js";
import { fetchPublic, type FetchOptions } from "./fetchurl.js";
import {
  EXTENSIONS,
  Library,
  sniffAudio,
  sniffImage,
  type Channel,
  type MediaKind,
  type MediaRecord,
} from "./media.js";
import { OpenAIClient, type FilePart, type ImageResult } from "./openai.js";

export type ServiceConfig = Pick<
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

export interface ServiceDeps {
  config: ServiceConfig;
  openai: OpenAIClient;
  library: Library;
  budget: Budget;
  /** Tests only: lets URL inputs reach a loopback server. */
  fetchLookup?: FetchOptions["lookup"];
}

/** Who acts: the signed-in user, through MCP (with the client's name) or the web app. */
export interface Actor {
  userId: string;
  channel: Channel;
  client?: string;
}

/** An error whose message is safe to show to the user or assistant. */
export class InputError extends Error {}
/** A call refused before it was sent because it would cross a spending limit. */
export class LimitError extends Error {}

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

export const SPEECH_FORMATS: Record<string, string> = {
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
/** The type an audio input is stored with when its content could not be sniffed. */
const AUDIO_MIME_BY_EXTENSION: Record<string, string> = {
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  mpga: "audio/mpeg",
  mp4: "video/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  wav: "audio/wav",
  webm: "audio/webm",
};
const TRANSCRIPT_TYPES: Record<string, string> = {
  text: "text/plain",
  srt: "application/x-subrip",
  vtt: "text/vtt",
  verbose_json: "application/json",
};

export interface FileRef {
  media_id?: string;
  url?: string;
  data?: string;
  filename?: string;
}

export interface ImageArgs {
  prompt: string;
  model?: string;
  size?: string;
  quality?: string;
  background?: string;
  output_format?: string;
  output_compression?: number;
  n?: number;
}

export interface SpeechArgs {
  text: string;
  voice?: string;
  model?: string;
  instructions?: string;
  format?: string;
  speed?: number;
}

export interface TranscribeArgs {
  audio: FileRef;
  model?: string;
  language?: string;
  prompt?: string;
  format?: string;
}

/** An item as shown to clients: metadata, ISO times and (optionally) a fresh signed link. */
export interface MediaView {
  id: string;
  kind: MediaKind;
  mime: string;
  bytes: number;
  source: string;
  tool: string | null;
  channel: Channel | null;
  client: string | null;
  model: string | null;
  prompt: string | null;
  params: Record<string, unknown>;
  parents?: string[];
  usage: Record<string, unknown> | null;
  duration_ms: number | null;
  cost_usd: number | null;
  created: string | null;
  expires: string | null;
  url?: string;
  link_expires?: string | null;
}

function iso(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

/** Runs an OpenAI call and measures how long it took. */
async function timed<T>(call: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const started = performance.now();
  const result = await call();
  return { result, ms: performance.now() - started };
}

export class MediaService {
  readonly config: ServiceConfig;
  readonly library: Library;
  readonly budget: Budget;
  private readonly openai: OpenAIClient;
  private readonly fetchLookup?: FetchOptions["lookup"];

  constructor(deps: ServiceDeps) {
    this.config = deps.config;
    this.openai = deps.openai;
    this.library = deps.library;
    this.budget = deps.budget;
    this.fetchLookup = deps.fetchLookup;
  }

  describe(record: MediaRecord, options: { link?: boolean; fullPrompt?: boolean } = {}): MediaView {
    const prompt =
      !options.fullPrompt && record.prompt && record.prompt.length > 300
        ? `${record.prompt.slice(0, 300)}…`
        : record.prompt;
    const view: MediaView = {
      id: record.id,
      kind: record.kind,
      mime: record.mime,
      bytes: record.bytes,
      source: record.source,
      tool: record.tool,
      channel: record.channel,
      client: record.client,
      model: record.model,
      prompt,
      params: record.params,
      parents: record.parents.length ? record.parents : undefined,
      usage: record.usage,
      duration_ms: record.durationMs,
      cost_usd: record.usd,
      created: iso(record.created),
      expires: iso(record.expires),
    };
    if (options.link !== false) {
      const { url, expires } = this.library.link(record);
      view.url = url;
      view.link_expires = iso(expires);
    }
    return view;
  }

  private caller(actor: Actor): Caller {
    return { userId: actor.userId, channel: actor.channel };
  }

  private refuse(limit: string | undefined): void {
    if (limit) throw new LimitError(limit);
  }

  /** Loads an input from the user's library, a public URL or base64 data. */
  async loadFile(
    actor: Actor,
    ref: FileRef,
  ): Promise<{ data: Buffer; contentType: string; filename: string; id?: string }> {
    const given = [ref.media_id, ref.url, ref.data].filter((value) => value !== undefined && value !== "");
    if (given.length !== 1) throw new InputError("Give exactly one of media_id, url or data.");
    const id = ref.media_id ?? (ref.url ? this.library.idFromOwnLink(ref.url) : undefined);
    if (id !== undefined) {
      const record = this.library.get(id, actor.userId);
      if (!record) throw new InputError(`Media ${id} does not exist or has expired.`);
      return {
        data: this.library.read(record),
        contentType: record.mime,
        filename: `${record.id}.${EXTENSIONS[record.mime] ?? "bin"}`,
        id,
      };
    }
    if (ref.url) {
      if (!this.config.allowUrlInput) {
        throw new InputError("URL inputs are disabled on this server; pass media_id or data.");
      }
      return fetchPublic(ref.url, { maxBytes: this.config.maxInputBytes, lookup: this.fetchLookup });
    }
    const data = Buffer.from(ref.data!.replace(/^data:[^,]*,/, ""), "base64");
    if (data.length === 0) throw new InputError("data is empty or not base64.");
    if (data.length > this.config.maxInputBytes) {
      throw new InputError(`The file is larger than ${this.config.maxInputBytes} bytes.`);
    }
    return { data, contentType: "application/octet-stream", filename: ref.filename ?? "input" };
  }

  /** An input image as a file part, saved to the user's library (so it can be referenced again) unless it is there. */
  private async loadImage(actor: Actor, ref: FileRef, label: string): Promise<{ part: FilePart; id: string }> {
    const file = await this.loadFile(actor, ref);
    const mime = sniffImage(file.data);
    if (!mime) throw new InputError(`${label} is not a PNG, JPEG or WebP image.`);
    const id =
      file.id ??
      this.library.add({
        userId: actor.userId,
        kind: "image",
        mime,
        data: file.data,
        source: "input",
        channel: actor.channel,
        client: actor.client,
      }).id;
    return { part: { data: file.data, mime, filename: `${id}.${EXTENSIONS[mime]}` }, id };
  }

  private imageRequest(args: ImageArgs) {
    const model = args.model ?? this.config.imageModels.default;
    if (!this.config.imageModels.allowed.includes(model)) throw new InputError(`Model ${model} is not allowed.`);
    const n = args.n ?? 1;
    if (n < 1 || n > this.config.maxImages) throw new InputError(`n must be between 1 and ${this.config.maxImages}.`);
    const request = {
      model,
      prompt: args.prompt,
      n,
      size: args.size ?? "1024x1024",
      quality: args.quality ?? this.config.imageQuality,
      background: args.background,
      output_format: args.output_format ?? "png",
      output_compression: args.output_compression,
    };
    return { model, price: this.config.prices[model]!, request };
  }

  private saveImages(
    actor: Actor,
    tool: string,
    result: ImageResult,
    request: ReturnType<MediaService["imageRequest"]>,
    source: "generated" | "edited",
    parents: string[],
    ms: number,
  ) {
    const usd = result.usage ? imageCost(request.price, result.usage) : undefined;
    const usage = result.usage ? { ...result.usage } : {};
    this.budget.record(tool, request.model, usd, usage, this.caller(actor));
    const mime = `image/${request.request.output_format}`;
    const { model, prompt, ...params } = request.request;
    const records = result.images.map((data, index) =>
      this.library.add({
        userId: actor.userId,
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
          compression: params.output_compression,
          n: params.n,
          revised_prompt: result.revisedPrompts[index],
        },
        parents,
        usd: usd === undefined ? undefined : usd / result.images.length,
        channel: actor.channel,
        client: actor.client,
        tool,
        // Usage is reported per call; with several images every item carries the call's totals.
        usage: result.usage ? usage : undefined,
        durationMs: ms,
      }),
    );
    return {
      records,
      images: records.map((record, index) => ({
        ...this.describe(record),
        revised_prompt: result.revisedPrompts[index],
      })),
      cost_usd: usd,
    };
  }

  async generateImage(actor: Actor, args: ImageArgs, signal?: AbortSignal) {
    const request = this.imageRequest(args);
    this.refuse(
      this.budget.check(
        estimateImageCost(request.price, request.request.quality, request.request.size, request.request.n),
      ),
    );
    const { result, ms } = await timed(() => this.openai.generateImage(request.request, signal));
    return this.saveImages(actor, "generate_image", result, request, "generated", [], ms);
  }

  async editImage(actor: Actor, args: ImageArgs & { images: FileRef[]; mask?: FileRef }, signal?: AbortSignal) {
    if (args.images.length < 1 || args.images.length > 16) throw new InputError("Give one to sixteen images.");
    const request = this.imageRequest(args);
    const estimate =
      estimateImageCost(request.price, request.request.quality, request.request.size, request.request.n) +
      (args.images.length * 1500 * (request.price.input_image ?? 0)) / 1_000_000;
    this.refuse(this.budget.check(estimate));
    const inputs: { part: FilePart; id: string }[] = [];
    for (const [index, ref] of args.images.entries()) inputs.push(await this.loadImage(actor, ref, `images[${index}]`));
    const mask = args.mask ? await this.loadImage(actor, args.mask, "mask") : undefined;
    if (mask && mask.part.mime !== "image/png") throw new InputError("The mask must be a PNG with an alpha channel.");
    const { result, ms } = await timed(() =>
      this.openai.editImage(
        { ...request.request, images: inputs.map((input) => input.part), mask: mask?.part },
        signal,
      ),
    );
    const parents = inputs.map((input) => input.id);
    if (mask) parents.push(mask.id);
    return this.saveImages(actor, "edit_image", result, request, "edited", parents, ms);
  }

  async speech(actor: Actor, args: SpeechArgs, signal?: AbortSignal) {
    const model = args.model ?? this.config.speechModels.default;
    if (!this.config.speechModels.allowed.includes(model)) throw new InputError(`Model ${model} is not allowed.`);
    const format = args.format ?? "mp3";
    const mime = SPEECH_FORMATS[format];
    if (!mime) throw new InputError("Unsupported speech format.");
    const voice = args.voice ?? "alloy";
    const characters = args.text.length + (args.instructions?.length ?? 0);
    const usd = speechCost(this.config.prices[model]!, characters);
    this.refuse(this.budget.check(usd));
    const { result: data, ms } = await timed(() =>
      this.openai.speech(
        { model, input: args.text, voice, instructions: args.instructions, response_format: format, speed: args.speed },
        signal,
      ),
    );
    const usage = { characters };
    this.budget.record("text_to_speech", model, usd, usage, this.caller(actor));
    const record = this.library.add({
      userId: actor.userId,
      kind: "audio",
      mime,
      data,
      source: "speech",
      model,
      prompt: args.text,
      params: { voice, format, instructions: args.instructions, speed: args.speed },
      usd,
      channel: actor.channel,
      client: actor.client,
      tool: "text_to_speech",
      usage,
      durationMs: ms,
    });
    return { record, audio: this.describe(record), cost_usd: usd };
  }

  async transcribe(actor: Actor, args: TranscribeArgs, signal?: AbortSignal) {
    const model = args.model ?? this.config.transcriptionModels.default;
    if (!this.config.transcriptionModels.allowed.includes(model)) {
      throw new InputError(`Model ${model} is not allowed.`);
    }
    const format = args.format ?? "text";
    const transcriptType = TRANSCRIPT_TYPES[format];
    if (!transcriptType) throw new InputError("Unsupported transcript format.");
    this.refuse(this.budget.check(0));
    const file = await this.loadFile(actor, args.audio);
    let ext = /\.([a-z0-9]+)$/i.exec(file.filename)?.[1]?.toLowerCase();
    if (!ext || !AUDIO_EXTENSIONS.has(ext)) ext = AUDIO_TYPES[file.contentType] ?? EXTENSIONS[file.contentType];
    if (!ext || !AUDIO_EXTENSIONS.has(ext)) {
      throw new InputError("Unsupported audio type; use mp3, mp4, m4a, wav, webm, ogg or flac.");
    }
    // The recording is kept in the library, so the transcript can point back to it.
    const audioId =
      file.id ??
      this.library.add({
        userId: actor.userId,
        kind: "audio",
        mime: sniffAudio(file.data) ?? AUDIO_MIME_BY_EXTENSION[ext]!,
        data: file.data,
        source: "input",
        channel: actor.channel,
        client: actor.client,
      }).id;
    const { result, ms } = await timed(() =>
      this.openai.transcribe(
        {
          model,
          file: { data: file.data, mime: file.contentType, filename: `audio.${ext}` },
          language: args.language,
          prompt: args.prompt,
          response_format: format === "text" ? "json" : format,
        },
        signal,
      ),
    );
    const usd = transcriptionCost(this.config.prices[model]!, result.usage);
    const usage = result.usage ? { ...result.usage } : {};
    this.budget.record("transcribe_audio", model, usd, usage, this.caller(actor));
    const text = format === "text" ? result.text : result.body;
    const record = this.library.add({
      userId: actor.userId,
      kind: "text",
      mime: transcriptType,
      data: Buffer.from(text, "utf8"),
      source: "transcript",
      model,
      prompt: args.prompt,
      params: { language: args.language, format },
      parents: [audioId],
      usd,
      channel: actor.channel,
      client: actor.client,
      tool: "transcribe_audio",
      usage: result.usage ? usage : undefined,
      durationMs: ms,
    });
    return { record, text, model, cost_usd: usd, transcript: this.describe(record) };
  }

  /** Stores an uploaded file in the user's library; the type is detected from the content. */
  storeUpload(actor: Actor, data: Buffer): MediaRecord {
    if (data.length === 0) throw new InputError("The file is empty.");
    if (data.length > this.config.maxInputBytes) {
      throw new InputError(`The file is larger than ${this.config.maxInputBytes} bytes.`);
    }
    const image = sniffImage(data);
    const audio = image ? undefined : sniffAudio(data);
    if (!image && !audio) {
      throw new InputError("Send a PNG, JPEG or WebP image or an mp3, mp4, m4a, wav, webm, ogg or flac file.");
    }
    return this.library.add({
      userId: actor.userId,
      kind: image ? "image" : "audio",
      mime: (image ?? audio)!,
      data,
      source: "input",
      channel: actor.channel,
      client: actor.client,
    });
  }

  createUpload(actor: Actor) {
    const ticket = this.library.uploadTicket(actor.userId, this.config.uploadTtlSeconds);
    return { url: ticket.url, expires: iso(ticket.expires), maxBytes: this.config.maxInputBytes };
  }
}
