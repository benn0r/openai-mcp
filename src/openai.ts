/** Minimal OpenAI REST client for the image, speech and transcription endpoints (no SDK dependency). */
import type { Usage } from "./budget.js";

export interface OpenAIOptions {
  apiKey: string;
  baseUrl: string;
  organization?: string;
  project?: string;
  timeoutMs?: number;
}

export class OpenAIError extends Error {
  constructor(
    message: string,
    readonly status: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface ImageResult {
  images: Buffer[];
  usage?: Usage;
  revisedPrompts: (string | undefined)[];
}

export interface FilePart {
  data: Buffer;
  mime: string;
  filename: string;
}

export interface ImageRequest {
  model: string;
  prompt: string;
  n: number;
  size: string;
  quality: string;
  background?: string;
  output_format: string;
  output_compression?: number;
}

export interface TranscriptionResult {
  text: string;
  /** The raw body for srt, vtt and verbose_json. */
  body: string;
  usage?: Usage;
}

const MAX_ERROR = 500;

export class OpenAIClient {
  constructor(private readonly options: OpenAIOptions) {}

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.options.apiKey}` };
    if (this.options.organization) headers["OpenAI-Organization"] = this.options.organization;
    if (this.options.project) headers["OpenAI-Project"] = this.options.project;
    return headers;
  }

  private async post(path: string, body: FormData | object, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 300_000);
    const json = !(body instanceof FormData);
    let response: Response;
    try {
      response = await fetch(`${this.options.baseUrl}${path}`, {
        method: "POST",
        headers: { ...this.headers(), ...(json ? { "Content-Type": "application/json" } : {}) },
        body: json ? JSON.stringify(body) : body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (error) {
      const reason = timeout.aborted
        ? "the request timed out"
        : signal?.aborted
          ? "the request was cancelled"
          : "network error";
      throw new OpenAIError(`Could not reach the OpenAI API (${reason}).`, 502, { cause: error });
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let message = text;
      try {
        message = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text;
      } catch {
        // not JSON
      }
      throw new OpenAIError(
        `OpenAI API error ${response.status}: ${message.slice(0, MAX_ERROR) || response.statusText}`,
        response.status,
      );
    }
    return response;
  }

  private static parseImages(body: {
    data?: { b64_json?: string; revised_prompt?: string }[];
    usage?: Usage;
  }): ImageResult {
    const data = body.data ?? [];
    const images = data.filter((item) => item.b64_json).map((item) => Buffer.from(item.b64_json!, "base64"));
    if (images.length === 0) throw new OpenAIError("OpenAI returned no image data.", 502);
    return { images, usage: body.usage, revisedPrompts: data.map((item) => item.revised_prompt) };
  }

  async generateImage(request: ImageRequest, signal?: AbortSignal): Promise<ImageResult> {
    const response = await this.post("/images/generations", request, signal);
    return OpenAIClient.parseImages((await response.json()) as never);
  }

  async editImage(
    request: ImageRequest & { images: FilePart[]; mask?: FilePart },
    signal?: AbortSignal,
  ): Promise<ImageResult> {
    const form = new FormData();
    const { images, mask, ...fields } = request;
    for (const [name, value] of Object.entries(fields)) {
      if (value !== undefined) form.append(name, String(value));
    }
    for (const image of images) {
      form.append("image[]", new Blob([new Uint8Array(image.data)], { type: image.mime }), image.filename);
    }
    if (mask) form.append("mask", new Blob([new Uint8Array(mask.data)], { type: mask.mime }), mask.filename);
    const response = await this.post("/images/edits", form, signal);
    return OpenAIClient.parseImages((await response.json()) as never);
  }

  async speech(
    request: {
      model: string;
      input: string;
      voice: string;
      instructions?: string;
      response_format: string;
      speed?: number;
    },
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const response = await this.post("/audio/speech", request, signal);
    return Buffer.from(await response.arrayBuffer());
  }

  async transcribe(
    request: { model: string; file: FilePart; language?: string; prompt?: string; response_format: string },
    signal?: AbortSignal,
  ): Promise<TranscriptionResult> {
    const form = new FormData();
    form.append("model", request.model);
    form.append("response_format", request.response_format);
    if (request.language) form.append("language", request.language);
    if (request.prompt) form.append("prompt", request.prompt);
    if (request.response_format === "verbose_json") form.append("timestamp_granularities[]", "segment");
    form.append(
      "file",
      new Blob([new Uint8Array(request.file.data)], { type: request.file.mime }),
      request.file.filename,
    );
    const response = await this.post("/audio/transcriptions", form, signal);
    const body = await response.text();
    if (request.response_format === "json" || request.response_format === "verbose_json") {
      const parsed = JSON.parse(body) as { text?: string; usage?: Usage; duration?: number };
      const usage =
        parsed.usage ?? (parsed.duration !== undefined ? { type: "duration", seconds: parsed.duration } : undefined);
      return { text: parsed.text ?? "", body, usage };
    }
    return { text: body, body };
  }
}
