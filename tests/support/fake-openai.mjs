/** A fake OpenAI API on loopback for tests. Records requests; never contacts api.openai.com. */
import { createServer } from "node:http";

// A 1x1 transparent PNG.
export const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** @param {number} [port] */
export async function startFakeOpenAI(port = 0) {
  const requests = [];
  let failure;
  const server = createServer(async (req, res) => {
    const body = await readBody(req);
    const path = (req.url ?? "").split("?")[0];
    requests.push({
      path,
      authorization: String(req.headers.authorization ?? ""),
      contentType: String(req.headers["content-type"] ?? ""),
      body,
    });
    const json = (status, value) =>
      res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
    if (failure) {
      const { status, message } = failure;
      failure = undefined;
      return json(status, { error: { message, type: "invalid_request_error" } });
    }
    if (path === "/v1/images/generations" || path === "/v1/images/edits") {
      let n = 1;
      if (path.endsWith("generations")) n = JSON.parse(body.toString()).n ?? 1;
      return json(200, {
        created: 1,
        data: Array.from({ length: n }, () => ({ b64_json: PNG_B64 })),
        usage: {
          input_tokens: 50,
          output_tokens: 1056 * n,
          input_tokens_details: { text_tokens: 50, image_tokens: 0 },
        },
      });
    }
    if (path === "/v1/audio/speech") {
      return res.writeHead(200, { "Content-Type": "audio/mpeg" }).end(Buffer.from("ID3fake-mp3"));
    }
    if (path === "/v1/audio/transcriptions") {
      return json(200, {
        text: "hello from the fake transcription",
        usage: { type: "tokens", input_tokens: 100, output_tokens: 10, input_token_details: { audio_tokens: 100 } },
      });
    }
    json(404, { error: { message: "unknown path" } });
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    failNext(status, message) {
      failure = { status, message };
    },
    close: () => new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}
