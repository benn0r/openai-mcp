# openai-mcp

> [!IMPORTANT]
> **This entire repository, including the application, design, tests, documentation, and deployment setup was made with AI.**

OpenAI's image generation and editing, text-to-speech and transcription for assistants and for people: a remote
MCP server (Streamable HTTP with OAuth 2.1, so that claude.ai can add it as a custom connector) and a web app with
the same tools. Everyone signs in with the OpenID provider (PocketID); everything made through either way lands in
the user's own media library with its prompt, model, parameters, token usage, cost, duration and time, under one
shared spending limit. The tools call the OpenAI REST API directly (no upstream server, no OpenAI SDK); sign-in,
sessions and consent follow wayfinder, the hardening and pipeline follow the paperless-mcp and mailbox-mcp wrappers.

## How it works

```
claude.ai ─┐                            ┌─ /app: web app (React) and sign-in, consent pages
browser  ──┴─HTTPS─▶ reverse proxy ─▶ :8080 openai-mcp (Node 24)
                                       ├─ /api: JSON API for the web app (session cookie + CSRF token)
                                       ├─ /mcp: stateless Streamable HTTP, OAuth 2.1 bearer tokens
                                       ├─ /media/<id>: signed, expiring download links
                                       ├─ /upload/<id>: signed, single-use direct uploads
                                       ├─ SQLite and files in /data (users, grants, media, usage)
                                       ├─ fetch ─▶ OpenID provider (PocketID): sign-in
                                       └─ fetch ─▶ OpenAI API (images, audio/speech, audio/transcriptions)
```

- Each `POST /mcp` builds a short-lived MCP server with the enabled tools. No session state is kept; `GET`/`DELETE
/mcp` answer 405.
- MCP tools and the web API call the same service (`src/service.ts`), so both record the same metadata.
- Generated, edited and uploaded images, speech, recordings and transcripts are stored in `/data/media` with
  metadata in `/data/media.db`. Results carry the item's id and a signed link (`/media/<id>.<ext>?exp=…&sig=…`,
  HMAC-SHA-256 with `/data/link.key`) that works in a browser without a token until it expires. Items are removed
  after the retention period (checked hourly).
- `/health` is unauthenticated and never contacts OpenAI.

## Web app

`<PUBLIC_URL>/app/` (the root redirects there) signs in with the OpenID provider and offers:

- **Create:** generate an image, edit or combine images (upload, drop or pick from the library; optional mask),
  text to speech, and transcription of an uploaded or library recording, with the same options as the tools.
- **Library:** the user's images, audio and transcripts from the web and from MCP, newest first, filtered by kind,
  by where they were made (web or MCP) and by prompt text. Each item shows its prompt (and revised prompt), tool,
  where it was made (web, or MCP with the client's name such as Claude), model, parameters, input and output tokens,
  the time the OpenAI call took, cost, file type and size, creation time and retention, what it was made from and
  what was made from it, with download, copy link, edit, transcribe and delete.
- **Usage:** today's and this month's spend against the shared limits, the user's own spend, and the month by tool
  and by user.
- **Connections:** the MCP address to add to Claude, and the MCP clients the user connected, with disconnect.

The library is private: users see, reuse and delete only their own items, on the web and through MCP. The tool
policy applies to both; deleting items in the web app is always allowed for their owner, while the `delete_media`
tool stays off by default.

## Tools

| Tool               | Default | Group     | What it does                                                                        |
| ------------------ | ------- | --------- | ----------------------------------------------------------------------------------- |
| `generate_image`   | on      | `IMAGE`   | Text to image: model, size, quality, background, format, compression, 1–4 images    |
| `edit_image`       | on      | `IMAGE`   | Edit or combine 1–16 images (library id, link, public URL or base64), optional mask |
| `text_to_speech`   | on      | `AUDIO`   | Speech with voice, style instructions, format and speed; saved to the library       |
| `transcribe_audio` | on      | `AUDIO`   | Audio or video file (URL, library id or base64, ≤ 25 MB) to text, srt, vtt or JSON  |
| `create_upload`    | on      | `LIBRARY` | Signed single-use URL to send a local file with curl; returns a media id            |
| `list_media`       | on      | `LIBRARY` | The user's items newest first, filtered by kind or prompt text, with fresh links    |
| `get_media`        | on      | `LIBRARY` | One item with a fresh link; images inline                                           |
| `get_usage`        | on      | `LIBRARY` | Estimated spend today and this month, limits, breakdown by tool                     |
| `delete_media`     | off     | `DELETE`  | Delete one library item and its file                                                |

Images are returned inline (up to `OPENAI_MCP_INLINE_MAX_BYTES` each) so the assistant can see them, plus a link.
Speech is returned as a link only. Flags are `OPENAI_MCP_ENABLE_<TOOL>=true|false` (e.g.
`OPENAI_MCP_ENABLE_DELETE_MEDIA=true`); group switches `OPENAI_MCP_ENABLE_IMAGE`, `_AUDIO`, `_LIBRARY` and
`_DELETE` apply below tool flags.

### Sending local files

Avoid base64 `data` for anything but tiny files: the assistant has to write the encoded file out as output
tokens, so a 1 MB photo is roughly a million tokens and takes far too long. Instead:

- **Assistants with a shell (Claude Code):** call `create_upload`, then run the returned command, e.g.
  `curl -sS --fail-with-body -T photo.jpg '<upload_url>'`. The server answers
  `{"media_id": "img_…", "kind": "image", …}`; pass that id to `edit_image` or `transcribe_audio`. The URL is valid
  for `OPENAI_MCP_UPLOAD_TTL_MINUTES` (default 15), accepts one file of up to `OPENAI_MCP_MAX_INPUT_MB` (PUT or POST,
  raw body), and only PNG, JPEG and WebP images and mp3, mp4, m4a, wav, webm, ogg and flac files (detected from the
  content). A rejected file does not use up the URL. A reverse proxy in front of the server must allow request
  bodies of that size.
- **Files that are online:** pass a public `url`.

claude.ai cannot hand files the user attached in a chat to a connector. To edit a user's photo or transcribe a
recording, give the assistant a public URL (for example a share link) or use an item already in the library.

## Costs and limits

Every image, speech and transcription call is priced from the usage OpenAI reports (tokens or seconds; speech by
input characters) with the price table in `src/budget.ts`, and recorded in `/data/media.db`. Before each call the
server estimates its cost and refuses it if today's or this month's total would exceed
`OPENAI_MCP_DAILY_LIMIT_USD` (default 5) or `OPENAI_MCP_MONTHLY_LIMIT_USD` (default 50). Days and months follow
the container's `TZ`.

- The figures are estimates; OpenAI's billing page is authoritative. Also set a hard budget on the OpenAI project
  the key belongs to.
- The default for `gpt-image-2` assumes gpt-image-1's token prices. Check <https://openai.com/api/pricing> and
  override any price with `OPENAI_MCP_PRICES`, e.g.
  `{"gpt-image-2": {"input_text": 5, "input_image": 8, "output_image": 30}}` (USD per 1M tokens; `per_minute` and
  `per_1k_chars` for audio).
- Only models with a price can be configured. Transcriptions in `srt`/`vtt` format report no usage; they are
  recorded as unpriced and counted in `get_usage`.
- gpt-image models need a verified OpenAI organization; until then OpenAI answers 403, which the tool reports.

## Security model

**API key.** Use a dedicated OpenAI project with its own key, only the models you need and a monthly budget. The
key is sent only to `OPENAI_BASE_URL`, never logged or returned. Rotate it in the OpenAI dashboard to cut off
access immediately.

**URL inputs.** The server sits in a private network, so downloads of user-supplied URLs (`edit_image`,
`transcribe_audio`) refuse loopback, private, link-local, CGNAT, multicast, documentation and IPv4-mapped
addresses. The check runs in the DNS lookup of the connection itself, so DNS rebinding cannot slip past it, and is
repeated for each of at most three redirects. Downloads are limited to `OPENAI_MCP_MAX_INPUT_MB` and a 30-second
idle timeout. Links of this server are resolved to library items without a request. Set
`OPENAI_MCP_ALLOW_URL_INPUT=false` to accept only library ids and base64 data. There are no server-side file path
inputs.

**Media links** are signed with a random key in `/data/link.key` (created on first start, mode 0600) and expire
after `OPENAI_MCP_LINK_TTL_HOURS` (default 24) or with the item. Anyone holding a link can download that one item
until it expires. Deleting `link.key` while the server is stopped invalidates every link. Downloads are served
with their stored type, `nosniff` and a sandboxing CSP.

**Upload URLs** from `create_upload` are signed with the same key (with a separate purpose, so an upload signature
is never a valid media link), expire after `OPENAI_MCP_UPLOAD_TTL_MINUTES` and are used up by the first stored
file. The signature is checked before the body is read; the body is limited to `OPENAI_MCP_MAX_INPUT_MB` and must
sniff as a supported image or audio type. The query string is never logged.

**Sign-in.** The web app is an OpenID Connect relying party: authorization code flow with PKCE `S256`, `state` and
`nonce`, a confidential client (`OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`) and validation of the ID token's issuer,
audience, expiry and nonce. `OIDC_ALLOWED_EMAILS` limits who may sign in. Sessions are opaque random cookies
(`__Host-openai_session`, HttpOnly, Secure, SameSite=Lax, 30 days); only their SHA-256 hashes are stored. Every
changing API request needs the session's CSRF token in `X-CSRF-Token` and a same-origin or absent `Origin`; the
pages send a strict CSP (`script-src 'self'`, no inline styles or scripts) and `X-Frame-Options: DENY`.

**OAuth.** The server is its own authorization server for its signed-in users:

- Dynamic client registration for public clients only: every client is registered with
  `token_endpoint_auth_method: none` and without a secret; 1–10 redirect URIs, HTTPS or `http://localhost` /
  `127.0.0.1` / `[::1]` loopback, no credentials or fragments. At most 1000 live registrations, one year each.
- Authorization code flow with mandatory PKCE `S256`. The `resource` parameter, when sent, must name
  `<PUBLIC_URL>/mcp`. The only scope is `openai`.
- The consent page (`/app/oauth/consent`) requires a signed-in user (it sends the browser through the OpenID
  sign-in first), shows the client name, the callback and the user it will act as, and binds the grant to that
  user. It is CSRF-protected (session token, Origin check) and sends a strict CSP and `no-store`.
- Opaque tokens: access tokens last one hour, refresh tokens 30 days and rotate on every use. Reusing a consumed
  refresh token or authorization code revokes the whole grant. `/revoke` is supported.
- Only SHA-256 hashes of client IDs, codes and tokens are stored, in `/data/oauth.db` (mode 0600), next to the
  users, sessions and the owner of each grant. Disconnecting a client in the web app revokes its tokens at once.
- There is no static access key: every MCP call acts for the user who approved the connection.
- Unauthenticated requests get `401` with
  `WWW-Authenticate: Bearer resource_metadata="<PUBLIC_URL>/.well-known/oauth-protected-resource/mcp"`.
- DNS-rebinding protection: the `Host` header must be the `PUBLIC_URL` host, a loopback name or one of
  `EXTRA_ALLOWED_HOSTS`; a browser `Origin` on `/mcp` must be `PUBLIC_URL` or loopback.

**Logs** are JSON lines on stdout: method, path without query, status and duration, tool names, outcomes and
OpenAI status codes. They never contain tokens, keys, query strings, tool arguments, prompts, transcripts or media.

**Container.** Node 24 on Alpine, pinned by digest; npm, npx and corepack are removed from the runtime image. It
runs as `1000:1000` with a read-only root filesystem, a tmpfs `/tmp` and the `/data` volume, without capabilities.

## Configuration

| Variable                         | Default                                             | Purpose                                                         |
| -------------------------------- | --------------------------------------------------- | --------------------------------------------------------------- |
| `PUBLIC_URL`                     | required                                            | Exact external HTTPS origin of this server, no path             |
| `OIDC_ISSUER`                    | required                                            | Issuer URL of the OpenID provider (PocketID)                    |
| `OIDC_CLIENT_ID`                 | required                                            | Confidential client; callback `PUBLIC_URL/app/auth/callback`    |
| `OIDC_CLIENT_SECRET`             | required                                            | Its secret                                                      |
| `OIDC_SCOPES`                    | `openid email profile`                              | Requested scopes                                                |
| `OIDC_ALLOWED_EMAILS`            |                                                     | Comma-separated addresses or `@domains`; empty allows everyone  |
| `LEGACY_OWNER_EMAIL`             |                                                     | Verified e-mail that receives media and usage from before users |
| `OPENAI_API_KEY`                 | required                                            | OpenAI project API key                                          |
| `OPENAI_ORG_ID`, `_PROJECT_ID`   |                                                     | Optional `OpenAI-Organization` / `OpenAI-Project` headers       |
| `OPENAI_BASE_URL`                | `https://api.openai.com/v1`                         | API base URL (tests use a fake)                                 |
| `OPENAI_IMAGE_MODEL(S)`          | `gpt-image-2`; `gpt-image-2,gpt-image-1,…-1-mini`   | Default and allowed image models                                |
| `OPENAI_SPEECH_MODEL(S)`         | `gpt-4o-mini-tts`; `gpt-4o-mini-tts,tts-1,tts-1-hd` | Default and allowed speech models                               |
| `OPENAI_TRANSCRIPTION_MODEL(S)`  | `gpt-4o-transcribe`; `…,gpt-4o-mini-…,whisper-1`    | Default and allowed transcription models                        |
| `OPENAI_IMAGE_QUALITY`           | `medium`                                            | Default image quality (`low`, `medium`, `high`, `auto`)         |
| `OPENAI_MCP_MAX_IMAGES`          | `4`                                                 | Maximum images per call                                         |
| `OPENAI_MCP_DAILY_LIMIT_USD`     | `5`                                                 | Daily spending limit                                            |
| `OPENAI_MCP_MONTHLY_LIMIT_USD`   | `50`                                                | Monthly spending limit                                          |
| `OPENAI_MCP_PRICES`              |                                                     | JSON price overrides per model                                  |
| `OPENAI_MCP_RETENTION_DAYS`      | `30`                                                | Days to keep media; `0` keeps them forever                      |
| `OPENAI_MCP_LINK_TTL_HOURS`      | `24`                                                | Lifetime of download links                                      |
| `OPENAI_MCP_INLINE_MAX_BYTES`    | `3500000`                                           | Largest image returned inline; `0` returns links only           |
| `OPENAI_MCP_MAX_INPUT_MB`        | `25`                                                | Largest input file                                              |
| `OPENAI_MCP_ALLOW_URL_INPUT`     | `true`                                              | Allow public URLs as inputs                                     |
| `OPENAI_MCP_UPLOAD_TTL_MINUTES`  | `15`                                                | Lifetime of `create_upload` URLs                                |
| `OPENAI_MCP_ENABLE_<TOOL/GROUP>` | see tool table                                      | Tool policy                                                     |
| `EXTRA_ALLOWED_HOSTS`            |                                                     | Comma-separated extra `Host` names (proxy rewriting Host)       |
| `TRUST_PROXY`                    | `loopback, linklocal, uniquelocal`                  | Express `trust proxy` for client IPs                            |
| `TZ`                             | `UTC`                                               | Time zone for daily and monthly limits                          |
| `LOG_LEVEL`                      | `info`                                              | `debug`, `info`, `warn`, `error`                                |
| `PORT`                           | `8080`                                              | Listen port (all interfaces)                                    |

## Set up the OpenID provider

In PocketID, create an OIDC client named for this server, mark it confidential, and set its callback URL to
`<PUBLIC_URL>/app/auth/callback`. Put its client ID and secret into `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`, and
PocketID's URL into `OIDC_ISSUER`. Restrict access with PocketID's user groups or with `OIDC_ALLOWED_EMAILS`.

## Connect to claude.ai

1. Deploy the image behind HTTPS and set `PUBLIC_URL` to that origin.
2. In claude.ai open **Settings → Connectors → Add custom connector**, enter `<PUBLIC_URL>/mcp` and add it.
3. claude.ai registers itself and opens the consent page; sign in with PocketID if asked. Check that the callback
   is `https://claude.ai/api/mcp/auth_callback` and choose **Allow access**.
4. Enable the connector in a chat. Disconnect it under **Connections** in the web app, or remove it in claude.ai.

## Claude Code

```sh
claude mcp add --scope user --transport http openai "$OPENAI_MCP_URL/mcp"
```

Claude Code runs the OAuth flow with a loopback callback and opens the browser for sign-in and consent.

## Upgrading from the single-owner version

The access key is gone; set the `OIDC_*` variables instead. Existing claude.ai connections stop working and must be
connected again once (their tokens belong to no user). Set `LEGACY_OWNER_EMAIL` to your PocketID e-mail address:
on your first sign-in, all media and usage recorded before the upgrade move into your library. The databases in
`/data` are upgraded in place.

## Gitea pipeline

`.gitea/workflows/pipeline.yaml` runs on every push, pull request and manual dispatch:

1. **build:** `npm ci`, typecheck, Prettier, `node --check`, `sh -n` and hadolint, then build the image once with
   its revision and source labels and upload it as a gzipped artifact kept for two days.
2. **test** and **test-e2e**, in parallel: vitest unit tests (price table and limits, media library and signed
   links, URL fetching and address blocking, configuration and tool policy, OAuth provider, and the HTTP app with
   every tool, the web API, sign-in and consent against a fake OpenAI API and a mock OpenID provider), and
   `scripts/test-container.sh`, which starts the fake API and the mock provider on loopback and the built image
   read-only, as 1000:1000, without capabilities, with dummy keys, then runs `scripts/e2e.mjs`: 401 challenge,
   discovery, registration, authorize with sign-in, consent and denial, PKCE token exchange, refresh rotation and
   replay revocation, `initialize`, `tools/list`, an image generation and its signed link, a direct upload, refused
   loopback URLs and `delete_media`, the web app's page and API with MCP and web items in one library, a browser
   sign-in and consent check in Chromium, and persistence of grants and media across a restart. It also checks file
   modes in `/data` and that the client secret, the API key and a prompt never appear in the log.
3. **publish-image** (pushes only): loads the tested artifact, never rebuilds, and pushes
   `<registry>/<owner>/<repo>:<full commit SHA>`, plus `:latest` on `main`.

Repository settings, outside Git:

| Setting          | Type   | Purpose                                                                        |
| ---------------- | ------ | ------------------------------------------------------------------------------ |
| `REGISTRY_USER`  | Secret | Gitea account that publishes the package                                       |
| `REGISTRY_TOKEN` | Secret | Personal access token with `write:package`; job tokens cannot publish packages |

## Manual deployment in Dockhand

Create a stack from a Compose file like this one and keep the secrets in Dockhand's environment settings:

```yaml
services:
  openai-mcp:
    image: registry.example.com/owner/openai-mcp:latest
    pull_policy: always
    user: "1000:1000"
    read_only: true
    restart: unless-stopped
    environment:
      PUBLIC_URL: https://openai-mcp.example.com
      OIDC_ISSUER: https://id.example.com
      OIDC_CLIENT_ID: ${OIDC_CLIENT_ID}
      OIDC_CLIENT_SECRET: ${OIDC_CLIENT_SECRET}
      LEGACY_OWNER_EMAIL: you@example.com
      OPENAI_API_KEY: ${OPENAI_API_KEY}
      OPENAI_MCP_DAILY_LIMIT_USD: "5"
      OPENAI_MCP_MONTHLY_LIMIT_USD: "50"
      TZ: Europe/Zurich
    tmpfs:
      - /tmp:uid=1000,gid=1000,mode=1777
    volumes:
      - data:/data
    mem_limit: 512m
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    networks:
      - proxy
networks:
  proxy:
    external: true
volumes:
  data:
```

Route your HTTPS reverse proxy to port 8080 and pass the original `Host` header (or list the internal name in
`EXTRA_ALLOWED_HOSTS`). The `/media/` and `/upload/` paths must be reachable without authentication at the proxy,
since the signature is their credential, and request bodies up to `OPENAI_MCP_MAX_INPUT_MB` must be allowed. Back up the `data` volume to keep the
media library and connections across rebuilds.

## Local development

```sh
npm ci --ignore-scripts
npm run lint
npm run format:check
npm test
npm run build
```

For the web app with live reload, run the mock OpenID provider (`node scripts/mock-oidc.mjs 9090`), the server
with `OIDC_ISSUER=http://127.0.0.1:9090 OIDC_CLIENT_ID=openai-dev OIDC_CLIENT_SECRET=dev-secret
PUBLIC_URL=http://localhost:8080 npm start`, and `npm run dev:web`, which proxies to it on port 5173.

`docker-compose.yml` builds and runs the image locally on `127.0.0.1:8080` (set the `OIDC_*` variables and
`OPENAI_API_KEY` in an untracked `.env`). To run the container test locally, build the image as `openai-mcp-ci:test`
and run `TEST_IMAGE=openai-mcp-ci:test TEST_CONTAINER=openai-mcp-ci-local sh scripts/test-container.sh` inside a
container that has Docker access (the script joins the current container's network namespace).

## Maintenance and license

- New models: add a price to `DEFAULT_PRICES` (or `OPENAI_MCP_PRICES`) and to the allowed list; check that the
  endpoint parameters still match.
- Upgrading Node: update the base image tag and digest together.
- Not verified against the real OpenAI API in CI.

[MIT licensed](LICENSE).
