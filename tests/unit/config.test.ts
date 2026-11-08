import { describe, expect, it } from "vitest";
import { loadConfig, parsePublicUrl } from "../../src/config.js";
import { enabledTools } from "../../src/policy.js";

const BASE = {
  PUBLIC_URL: "https://mcp.example.com",
  OIDC_ISSUER: "https://id.example.com",
  OIDC_CLIENT_ID: "openai",
  OIDC_CLIENT_SECRET: "secret",
  OPENAI_API_KEY: "sk-test",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const config = loadConfig(BASE);
    expect(config.imageModels).toEqual({
      default: "gpt-image-2",
      allowed: ["gpt-image-2", "gpt-image-1", "gpt-image-1-mini"],
    });
    expect(config.speechModels.default).toBe("gpt-4o-mini-tts");
    expect(config.transcriptionModels.default).toBe("gpt-4o-transcribe");
    expect(config.openai.baseUrl).toBe("https://api.openai.com/v1");
    expect(config.dailyLimitUsd).toBe(5);
    expect(config.monthlyLimitUsd).toBe(50);
    expect(config.linkTtlSeconds).toBe(86400);
    expect(config.allowUrlInput).toBe(true);
    expect(config.uploadTtlSeconds).toBe(900);
    expect(config.oidc).toEqual({
      issuer: "https://id.example.com",
      clientId: "openai",
      clientSecret: "secret",
      scopes: "openid email profile",
      allowedEmails: [],
    });
    expect(config.legacyOwnerEmail).toBeUndefined();
  });

  it("reads the OpenID settings", () => {
    const config = loadConfig({
      ...BASE,
      OIDC_ISSUER: "https://id.example.com/application/o/openai/",
      OIDC_ALLOWED_EMAILS: "Alex@Example.com, @example.org",
      LEGACY_OWNER_EMAIL: " Alex@Example.com ",
    });
    expect(config.oidc.issuer).toBe("https://id.example.com/application/o/openai");
    expect(config.oidc.allowedEmails).toEqual(["alex@example.com", "@example.org"]);
    expect(config.legacyOwnerEmail).toBe("alex@example.com");
    expect(() => loadConfig({ ...BASE, OIDC_ISSUER: "http://id.example.com" })).toThrow(/https/);
    expect(() => loadConfig({ ...BASE, OIDC_ISSUER: undefined })).toThrow(/OIDC_ISSUER/);
  });

  it("requires the secrets and a valid public URL", () => {
    expect(() => loadConfig({ ...BASE, OIDC_CLIENT_ID: "" })).toThrow(/OIDC_CLIENT_ID/);
    expect(() => loadConfig({ ...BASE, OIDC_CLIENT_SECRET: "" })).toThrow(/OIDC_CLIENT_SECRET/);
    expect(() => loadConfig({ ...BASE, OPENAI_API_KEY: "" })).toThrow(/OPENAI_API_KEY/);
    expect(() => parsePublicUrl("http://mcp.example.com")).toThrow(/https/);
    expect(() => parsePublicUrl("https://mcp.example.com/path")).toThrow(/origin/);
    expect(parsePublicUrl("http://127.0.0.1:8080/")).toBe("http://127.0.0.1:8080");
  });

  it("restricts models to priced ones", () => {
    const config = loadConfig({ ...BASE, OPENAI_IMAGE_MODEL: "gpt-image-1-mini", OPENAI_IMAGE_MODELS: "gpt-image-1" });
    expect(config.imageModels).toEqual({ default: "gpt-image-1-mini", allowed: ["gpt-image-1-mini", "gpt-image-1"] });
    expect(() => loadConfig({ ...BASE, OPENAI_IMAGE_MODELS: "dall-e-3" })).toThrow(/No price for model dall-e-3/);
    const priced = loadConfig({
      ...BASE,
      OPENAI_IMAGE_MODELS: "dall-e-3",
      OPENAI_MCP_PRICES: '{"dall-e-3": {"output_image": 40}}',
    });
    expect(priced.imageModels.default).toBe("dall-e-3");
  });

  it("validates numbers", () => {
    expect(() => loadConfig({ ...BASE, OPENAI_MCP_DAILY_LIMIT_USD: "-1" })).toThrow(/DAILY_LIMIT/);
    expect(() => loadConfig({ ...BASE, OPENAI_MCP_MAX_IMAGES: "abc" })).toThrow(/MAX_IMAGES/);
    expect(() => loadConfig({ ...BASE, OPENAI_IMAGE_QUALITY: "ultra" })).toThrow(/QUALITY/);
  });
});

describe("tool policy", () => {
  it("enables everything but delete by default", () => {
    expect([...enabledTools({})].sort()).toEqual([
      "create_upload",
      "edit_image",
      "generate_image",
      "get_media",
      "get_usage",
      "list_media",
      "text_to_speech",
      "transcribe_audio",
    ]);
  });
  it("applies tool flags over group flags", () => {
    const tools = enabledTools({ OPENAI_MCP_ENABLE_AUDIO: "false", OPENAI_MCP_ENABLE_TRANSCRIBE_AUDIO: "true" });
    expect(tools.has("text_to_speech")).toBe(false);
    expect(tools.has("transcribe_audio")).toBe(true);
    expect(enabledTools({ OPENAI_MCP_ENABLE_DELETE: "true" }).has("delete_media")).toBe(true);
  });
});
