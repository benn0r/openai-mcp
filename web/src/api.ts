/** Typed client for the web API (/api). The app uses nothing else; media files come from signed links. */
import type { MediaView } from "../../src/service";
import type { SpendSummary } from "../../src/budget";
import type { Connection } from "../../src/users";

export type { MediaView, Connection };
export type ImageView = MediaView & { revised_prompt?: string };

export interface ModelChoice {
  default: string;
  allowed: string[];
}

export interface Me {
  user: { id: string; name: string; email: string | null };
  csrf: string;
  features: string[];
  options: {
    imageModels: ModelChoice;
    speechModels: ModelChoice;
    transcriptionModels: ModelChoice;
    imageQuality: string;
    maxImages: number;
    voices: string[];
    maxInputBytes: number;
  };
}

export type Usage = Omit<SpendSummary, "byUser"> & {
  byUser: { userId: string | null; name: string; me: boolean; calls: number; usd: number }[];
};

export interface ItemDetail {
  item: MediaView;
  parents: MediaView[];
  children: MediaView[];
  text?: string;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

let csrf = "";

async function request<T>(method: string, path: string, body?: unknown, raw?: Blob): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (method !== "GET") headers["X-CSRF-Token"] = csrf;
  let payload: BodyInit | undefined;
  if (raw) {
    payload = raw;
    headers["Content-Type"] = raw.type || "application/octet-stream";
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(`/api${path}`, { method, headers, body: payload, credentials: "same-origin" });
  if (res.status === 401) {
    window.location.href = `/app/login?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    throw new ApiError("Signed out.", 401);
  }
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => ({}))) as { message?: string };
  if (!res.ok) throw new ApiError(data.message ?? `Request failed (${res.status}).`, res.status);
  return data as T;
}

export const api = {
  async me(): Promise<Me> {
    const me = await request<Me>("GET", "/me");
    csrf = me.csrf;
    return me;
  },
  media(params: { kind?: string; channel?: string; query?: string; before?: string; limit?: number }) {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params))
      if (value !== undefined && value !== "") search.set(key, String(value));
    return request<{ items: MediaView[]; next: string | null }>("GET", `/media?${search}`);
  },
  item: (id: string) => request<ItemDetail>("GET", `/media/${encodeURIComponent(id)}`),
  remove: (id: string) => request<void>("DELETE", `/media/${encodeURIComponent(id)}`),
  upload: (file: Blob) => request<{ item: MediaView }>("POST", "/uploads", undefined, file),
  generate: (body: Record<string, unknown>) =>
    request<{ images: ImageView[]; cost_usd?: number }>("POST", "/images/generate", body),
  edit: (body: Record<string, unknown>) =>
    request<{ images: ImageView[]; cost_usd?: number }>("POST", "/images/edit", body),
  speech: (body: Record<string, unknown>) => request<{ audio: MediaView; cost_usd?: number }>("POST", "/speech", body),
  transcribe: (body: Record<string, unknown>) =>
    request<{ transcript: MediaView; text: string; cost_usd?: number }>("POST", "/transcriptions", body),
  usage: () => request<Usage>("GET", "/usage"),
  connections: () => request<{ connections: Connection[] }>("GET", "/connections"),
  revoke: (id: string) => request<void>("DELETE", `/connections/${encodeURIComponent(id)}`),
};
