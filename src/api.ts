/**
 * JSON API for the web app, under /api. It offers what the MCP tools offer (generate, edit, speech, transcribe,
 * upload, library, usage) plus the user's MCP connections. Requests need a session cookie; changing requests
 * also need the session's CSRF token in X-CSRF-Token and a same-origin (or absent) Origin. Everything acts for
 * the signed-in user, through the same MediaService the MCP tools use, so web items carry the same metadata.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { WebRequest } from "./auth.js";
import { FetchError } from "./fetchurl.js";
import { log } from "./log.js";
import { safeEqual, type OpenAIOAuthProvider } from "./oauth/provider.js";
import { OpenAIError } from "./openai.js";
import { InputError, LimitError, MediaService, VOICES, type Actor } from "./service.js";
import type { Users } from "./users.js";

export interface ApiDeps {
  service: MediaService;
  users: Users;
  provider: OpenAIOAuthProvider;
  /** Enabled tools (the same policy as MCP). */
  allowed: Set<string>;
  publicUrl: string;
}

/** Transcripts larger than this are not inlined in the item view; the download link still works. */
const MAX_INLINE_TEXT = 256 * 1024;

const fileRef = z.object({
  media_id: z.string().min(1),
  url: z.undefined().optional(),
  data: z.undefined().optional(),
});

export function createApiRouter({ service, users, provider, allowed, publicUrl }: ApiDeps): express.Router {
  const router = express.Router();
  const { config, library, budget } = service;
  const json = express.json({ limit: "64kb" });

  router.use((req: Request, res: Response, next: NextFunction) => {
    res.set({ "Cache-Control": "no-store" });
    const web = (req as WebRequest).web;
    if (!web) return res.status(401).json({ error: "unauthenticated", message: "Please sign in." });
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.headers.origin;
      const token = req.get("X-CSRF-Token") ?? "";
      if ((origin !== undefined && origin !== publicUrl) || !token || !safeEqual(token, web.session.csrf)) {
        return res.status(403).json({ error: "forbidden", message: "Reload the page and try again." });
      }
    }
    next();
  });

  const actorOf = (req: Request): Actor => ({ userId: (req as WebRequest).web!.user.id, channel: "web" });

  /** Wraps a handler: validation, aborting the OpenAI call when the browser goes away, and error mapping. */
  const handle =
    (feature: string | null, body: (req: Request, res: Response, signal: AbortSignal) => Promise<void>) =>
    async (req: Request, res: Response) => {
      if (feature && !allowed.has(feature)) {
        return res.status(404).json({ error: "disabled", message: "This feature is disabled on this server." });
      }
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) controller.abort();
      });
      const started = Date.now();
      try {
        await body(req, res, controller.signal);
        if (feature) log("info", "web call", { tool: feature, ms: Date.now() - started });
      } catch (error) {
        if (res.headersSent) return;
        if (error instanceof z.ZodError) {
          return res.status(400).json({ error: "invalid_request", message: error.issues[0]?.message ?? "Invalid." });
        }
        if (error instanceof LimitError) return res.status(429).json({ error: "limit", message: error.message });
        if (error instanceof InputError || error instanceof FetchError) {
          return res.status(400).json({ error: "invalid_request", message: error.message });
        }
        if (error instanceof OpenAIError) {
          log("info", "web call failed", { tool: feature, status: error.status });
          return res.status(502).json({ error: "openai", message: error.message });
        }
        log("error", "web call failed", {
          tool: feature,
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({ error: "server_error", message: "Internal error." });
      }
    };

  const enumOf = (values: string[]) => z.enum(values as [string, ...string[]]);
  const imageShape = {
    prompt: z.string().min(1).max(32000),
    model: enumOf(config.imageModels.allowed).optional(),
    size: z
      .string()
      .regex(/^(auto|\d{3,4}x\d{3,4})$/)
      .optional(),
    quality: z.enum(["low", "medium", "high", "auto"]).optional(),
    background: z.enum(["auto", "opaque", "transparent"]).optional(),
    output_format: z.enum(["png", "jpeg", "webp"]).optional(),
    output_compression: z.number().int().min(0).max(100).optional(),
    n: z.number().int().min(1).max(config.maxImages).optional(),
  };

  router.get(
    "/me",
    handle(null, async (req, res) => {
      const { user, session } = (req as WebRequest).web!;
      res.json({
        user: { id: user.id, name: user.name, email: user.email },
        csrf: session.csrf,
        features: [...allowed].sort(),
        options: {
          imageModels: config.imageModels,
          speechModels: config.speechModels,
          transcriptionModels: config.transcriptionModels,
          imageQuality: config.imageQuality,
          maxImages: config.maxImages,
          voices: VOICES,
          maxInputBytes: config.maxInputBytes,
        },
      });
    }),
  );

  router.get(
    "/media",
    handle(null, async (req, res) => {
      const query = z
        .object({
          kind: z.enum(["image", "audio", "text"]).optional(),
          channel: z.enum(["mcp", "web"]).optional(),
          query: z.string().max(200).optional(),
          before: z.string().max(40).optional(),
          limit: z.coerce.number().int().min(1).max(100).optional(),
        })
        .parse(req.query);
      const limit = query.limit ?? 48;
      const items = library.list({ userId: actorOf(req).userId, ...query, limit });
      res.json({
        items: items.map((item) => service.describe(item)),
        next: items.length === limit ? items.at(-1)!.id : null,
      });
    }),
  );

  router.get(
    "/media/:id",
    handle(null, async (req, res) => {
      const userId = actorOf(req).userId;
      const record = library.get(String(req.params.id), userId);
      if (!record) return void res.status(404).json({ error: "not_found", message: "This item does not exist." });
      const parents = record.parents
        .map((id) => library.get(id, userId))
        .filter((item) => item !== undefined)
        .map((item) => service.describe(item));
      const children = library.children(record.id, userId).map((item) => service.describe(item));
      const text =
        record.kind === "text" && record.bytes <= MAX_INLINE_TEXT ? library.read(record).toString("utf8") : undefined;
      res.json({ item: service.describe(record, { fullPrompt: true }), parents, children, text });
    }),
  );

  router.delete(
    "/media/:id",
    handle(null, async (req, res) => {
      if (!library.delete(String(req.params.id), actorOf(req).userId)) {
        return void res.status(404).json({ error: "not_found", message: "This item does not exist." });
      }
      res.status(204).end();
    }),
  );

  router.post(
    "/uploads",
    express.raw({ type: () => true, limit: config.maxInputBytes }),
    handle(null, async (req, res) => {
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const record = service.storeUpload(actorOf(req), data);
      log("info", "upload", { kind: record.kind, bytes: record.bytes });
      res.status(201).json({ item: service.describe(record) });
    }),
  );

  router.post(
    "/images/generate",
    json,
    handle("generate_image", async (req, res, signal) => {
      const args = z.object(imageShape).parse(req.body);
      const result = await service.generateImage(actorOf(req), args, signal);
      res.status(201).json({ images: result.images, cost_usd: result.cost_usd });
    }),
  );

  router.post(
    "/images/edit",
    json,
    handle("edit_image", async (req, res, signal) => {
      const args = z
        .object({ ...imageShape, images: z.array(fileRef).min(1).max(16), mask: fileRef.optional() })
        .parse(req.body);
      const result = await service.editImage(actorOf(req), args, signal);
      res.status(201).json({ images: result.images, cost_usd: result.cost_usd });
    }),
  );

  router.post(
    "/speech",
    json,
    handle("text_to_speech", async (req, res, signal) => {
      const args = z
        .object({
          text: z.string().min(1).max(4096),
          voice: z.enum(VOICES).optional(),
          model: enumOf(config.speechModels.allowed).optional(),
          instructions: z.string().max(2000).optional(),
          format: z.enum(["mp3", "opus", "aac", "flac", "wav", "pcm"]).optional(),
          speed: z.number().min(0.25).max(4).optional(),
        })
        .parse(req.body);
      const result = await service.speech(actorOf(req), args, signal);
      res.status(201).json({ audio: result.audio, cost_usd: result.cost_usd });
    }),
  );

  router.post(
    "/transcriptions",
    json,
    handle("transcribe_audio", async (req, res, signal) => {
      const args = z
        .object({
          audio: fileRef,
          model: enumOf(config.transcriptionModels.allowed).optional(),
          language: z
            .string()
            .regex(/^[a-z]{2}$/)
            .optional(),
          prompt: z.string().max(1000).optional(),
          format: z.enum(["text", "srt", "vtt", "verbose_json"]).optional(),
        })
        .parse(req.body);
      const result = await service.transcribe(actorOf(req), args, signal);
      res.status(201).json({ transcript: result.transcript, text: result.text, cost_usd: result.cost_usd });
    }),
  );

  router.get(
    "/usage",
    handle(null, async (req, res) => {
      const summary = budget.summary(actorOf(req).userId);
      const names = users.names(summary.byUser.flatMap((row) => (row.userId ? [row.userId] : [])));
      res.json({
        ...summary,
        byUser: summary.byUser.map((row) => ({
          ...row,
          name: row.userId ? (names.get(row.userId) ?? "Removed user") : "Before sign-in",
          me: row.userId === actorOf(req).userId,
        })),
      });
    }),
  );

  router.get(
    "/connections",
    handle(null, async (req, res) => {
      res.json({ connections: users.connections(actorOf(req).userId) });
    }),
  );

  router.delete(
    "/connections/:id",
    handle(null, async (req, res) => {
      const id = String(req.params.id);
      if (!users.ownsGrant(id, actorOf(req).userId)) {
        return void res.status(404).json({ error: "not_found", message: "This connection does not exist." });
      }
      provider.revokeGrant(id);
      log("info", "connection revoked");
      res.status(204).end();
    }),
  );

  router.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not_found" });
  });
  return router;
}
