import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  Budget,
  DEFAULT_PRICES,
  estimateImageCost,
  imageCost,
  parsePrices,
  speechCost,
  transcriptionCost,
} from "../../src/budget.js";

const image = DEFAULT_PRICES["gpt-image-1"]!;

describe("cost calculation", () => {
  it("prices image usage by token type", () => {
    const usd = imageCost(image, {
      input_tokens: 1050,
      output_tokens: 1056,
      input_tokens_details: { text_tokens: 50, image_tokens: 1000 },
    });
    expect(usd).toBeCloseTo((50 * 5 + 1000 * 10 + 1056 * 40) / 1e6, 10);
  });
  it("treats unspecified input tokens as text", () => {
    expect(imageCost(image, { input_tokens: 100, output_tokens: 0 })).toBeCloseTo((100 * 5) / 1e6, 10);
  });
  it("prices transcription by tokens or duration", () => {
    const tokens = transcriptionCost(DEFAULT_PRICES["gpt-4o-transcribe"]!, {
      input_tokens: 1000,
      output_tokens: 100,
      input_tokens_details: { audio_tokens: 1000 },
    });
    expect(tokens).toBeCloseTo((1000 * 6 + 100 * 10) / 1e6, 10);
    expect(transcriptionCost(DEFAULT_PRICES["whisper-1"]!, { type: "duration", seconds: 120 })).toBeCloseTo(0.012);
    expect(transcriptionCost(DEFAULT_PRICES["whisper-1"]!, undefined)).toBeUndefined();
  });
  it("prices speech by characters", () => {
    expect(speechCost(DEFAULT_PRICES["tts-1"]!, 2000)).toBeCloseTo(0.03);
  });
  it("estimates image calls conservatively", () => {
    const medium = estimateImageCost(image, "medium", "1024x1024", 1);
    expect(medium).toBeCloseTo((1056 * 40) / 1e6, 10);
    expect(estimateImageCost(image, "high", "1024x1024", 2)).toBeGreaterThan(medium * 7);
    expect(estimateImageCost(image, "auto", "auto", 1)).toBeGreaterThan(
      estimateImageCost(image, "high", "1024x1024", 1),
    );
  });
});

describe("price overrides", () => {
  it("parses a JSON table", () => {
    expect(parsePrices('{"my-model": {"output_image": 30}}')).toEqual({ "my-model": { output_image: 30 } });
    expect(parsePrices(undefined)).toEqual({});
  });
  it("rejects malformed tables", () => {
    expect(() => parsePrices("nope")).toThrow(/JSON/);
    expect(() => parsePrices("[]")).toThrow();
    expect(() => parsePrices('{"m": {"bogus": 1}}')).toThrow(/bogus/);
    expect(() => parsePrices('{"m": {"output_image": -1}}')).toThrow();
  });
});

describe("Budget", () => {
  const at = (iso: string) => () => new Date(iso);

  it("refuses calls above the daily and monthly limits", () => {
    const db = new DatabaseSync(":memory:");
    let now = at("2026-03-10T12:00:00");
    const budget = new Budget(db, { dailyUsd: 1, monthlyUsd: 2 }, () => now());
    expect(budget.check(0.5)).toBeUndefined();
    budget.record("generate_image", "gpt-image-1", 0.8);
    expect(budget.check(0.1)).toBeUndefined();
    expect(budget.check(0.3)).toMatch(/Daily spending limit/);

    now = at("2026-03-11T09:00:00");
    expect(budget.check(0.3)).toBeUndefined();
    budget.record("generate_image", "gpt-image-1", 0.9);
    now = at("2026-03-12T09:00:00");
    expect(budget.check(0.5)).toMatch(/Monthly spending limit/);

    now = at("2026-04-01T00:00:01");
    expect(budget.check(0.5)).toBeUndefined();
  });

  it("summarises spend by tool and counts unpriced calls", () => {
    const db = new DatabaseSync(":memory:");
    const budget = new Budget(db, { dailyUsd: 5, monthlyUsd: 50 }, at("2026-03-10T12:00:00"));
    budget.record("generate_image", "gpt-image-1", 0.04);
    budget.record("generate_image", "gpt-image-1", 0.04);
    budget.record("transcribe_audio", "whisper-1", undefined);
    const summary = budget.summary();
    expect(summary.todayUsd).toBeCloseTo(0.08);
    expect(summary.unpricedCallsThisMonth).toBe(1);
    expect(summary.byTool).toEqual([
      { tool: "generate_image", calls: 2, usd: 0.08 },
      { tool: "transcribe_audio", calls: 1, usd: 0 },
    ]);
  });
});
