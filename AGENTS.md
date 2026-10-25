# Agent instructions: openai-mcp

Read README.md before editing. This repository is a self-contained remote MCP server for the OpenAI image,
speech and transcription APIs; it shares its OAuth, HTTP hardening, logging and pipeline design with the
paperless-mcp and mailbox-mcp wrappers. Keep `src/oauth/*`, `src/log.ts` and the consent page in step with them.

- Never commit personal information, private infrastructure URLs, API keys, credentials or generated media. Use
  example.com, example.org and example.invalid. Deployment settings live in Gitea secrets or in the deployment
  platform, never in Git.
- Pin the Node base image by tag and digest and every npm dependency exactly. Call the OpenAI REST API with
  `fetch`; do not add the OpenAI SDK or other runtime dependencies without the owner's agreement.
- Every call costs money. Keep the spending limits on by default, refuse before calling when the estimate would
  cross a limit, and require a price for every allowed model (`src/budget.ts`). When adding a model or endpoint,
  add its price and its usage accounting.
- The server runs inside a private network. URL inputs go only through `src/fetchurl.ts`, which refuses
  non-public addresses at connection time and after redirects; never fetch a user-supplied URL any other way and
  never accept server-side file paths as input.
- Keep the default tool policy conservative: `delete_media` stays off unless the owner explicitly asks.
- Keep OAuth strict: public PKCE (S256) clients, exact redirect URIs, hashed opaque tokens, one-hour access tokens,
  rotating refresh tokens with replay revocation, constant-time access-key checks and Host/Origin validation.
  Media links are signed with `/data/link.key` and expire; never serve media without a valid signature.
- Logs are JSON lines. Never log tokens, keys, query strings, tool arguments, prompts, transcripts or media.
- Run as 1000:1000 with a read-only root filesystem, writable /tmp and persistent /data. Never delete or replace an
  existing /data volume; it holds the connections (`oauth.db`), the media library and the link key.
- Use Gitea Actions: lint, format, typecheck and hadolint before building once; parallel unit and container tests;
  publish-image pushes that exact tested artifact. Never rebuild for publishing.
- Deployment is manual at the owner's explicit request. Do not create deployment resources, configure deployment
  credentials or deploy automatically.
- Work on a branch after the initial repository setup. Use Conventional Commits. Wait for the pushed commit's
  pipeline and fix failures.
- Tests use the fake OpenAI API (`tests/support/fake-openai.mjs`), dummy keys and disposable volumes. Never call
  the real OpenAI API from tests or CI.
