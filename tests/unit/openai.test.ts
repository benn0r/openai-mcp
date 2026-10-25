import { describe, expect, it } from "vitest";
import { OpenAIClient, OpenAIError } from "../../src/openai.js";

describe("OpenAIClient", () => {
  it("reports an unreachable API as a readable error", async () => {
    // Port 9 (discard) on loopback is closed in test environments.
    const client = new OpenAIClient({ apiKey: "sk-test", baseUrl: "http://127.0.0.1:9/v1" });
    const call = client.speech({ model: "tts-1", input: "hi", voice: "alloy", response_format: "mp3" });
    await expect(call).rejects.toBeInstanceOf(OpenAIError);
    await expect(call).rejects.toThrow("Could not reach the OpenAI API (network error).");
  });
});
