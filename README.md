<p align="center">
  <img src=".github/art/icon.png" width="96" height="96" alt="Review Studio icon" />
</p>

<h1 align="center">Review Studio</h1>

<p align="center">
  Local-first visual and voice review proxy for AI agents.<br />
  Compare live apps, static builds, HTML, images, SVGs, and Markdown side-by-side with synced voice, exact CSS selectors, and freehand drawings delivered straight over MCP, CLI, SSE, or webhooks.
</p>

<p align="center">
  <a href="https://github.com/AlejandroAkbal/review-studio/blob/main/package.json">
    <img src="https://img.shields.io/badge/Node-20%2B-339933?style=flat-square" alt="Node.js 20+" />
  </a>
  <a href="https://github.com/AlejandroAkbal/review-studio/blob/main/src/mcp/server.mjs">
    <img src="https://img.shields.io/badge/MCP-8%20Tools-2563EB?style=flat-square" alt="MCP Server with 8 Tools" />
  </a>
  <a href="https://github.com/AlejandroAkbal/review-studio/blob/main/src/server/app.mjs">
    <img src="https://img.shields.io/badge/Isolation-3--Origin-0F172A?style=flat-square" alt="3-Origin Preview Isolation" />
  </a>
  <a href="https://github.com/AlejandroAkbal/review-studio/blob/main/LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-15803D?style=flat-square" alt="License: MIT" />
  </a>
</p>

<p align="center">
  <img src=".github/art/preview.png" width="800" alt="Review Studio side-by-side browser review showing a baseline and redesigned page at 393px phone width, red freehand annotation circle, recording dock, and example summary.md agent bundle" />
</p>

## Quick start

Run directly from GitHub with Node 20+ (zero accounts or cloud uploads):

```bash
# Review a local dev server
npx github:AlejandroAkbal/review-studio serve http://127.0.0.1:5173

# Compare a local branch side-by-side against production
npx github:AlejandroAkbal/review-studio serve http://127.0.0.1:5173 --compare https://example.com

# Review a static build folder, HTML email, SVG, image, or Markdown file
npx github:AlejandroAkbal/review-studio serve ./dist
npx github:AlejandroAkbal/review-studio serve ./draft-email.html --title "Launch Email"
npx github:AlejandroAkbal/review-studio serve ./copy-draft.md --title "Homepage Copy"
```

Or clone and run locally:

```bash
git clone https://github.com/AlejandroAkbal/review-studio.git
cd review-studio
npm install
node ./src/cli.mjs serve http://127.0.0.1:5173
```

Open `http://127.0.0.1:19433` for the active target, or `http://127.0.0.1:19433/__review` for the multi-target Hub and Review Inbox.

### Remote phone and microphone access over HTTPS

Browsers require HTTPS for `getUserMedia` outside `localhost`. Because Review Studio isolates reviewed content on separate preview ports from the control plane, expose all three ports privately on your tailnet with Tailscale Serve:

```bash
tailscale serve --bg 19433
tailscale serve --bg --https=8443 19434
tailscale serve --bg --https=8444 19436
```

## What you can review

Review Studio mounts any target dynamically over CLI, MCP, or HTTP without restarting the server:

- **Live HTTP/HTTPS apps:** Reverse-proxy local dev servers or staging/production URLs with optional custom request headers, `data-theme`, CSS injection, and JS injection.
- **Side-by-side comparisons:** Place a baseline variant on the left and a candidate branch on the right with synced route jumps and unified Back navigation.
- **Static folders and single files:** Serve built directories (`./dist`), standalone HTML emails, Markdown files (rendered with `markdown-it` and raw HTML escaped), SVGs, and PNG/JPG/WebP images.
- **Zero-server inline artifacts:** Pass inline `html` or `markdown` strings directly to `upsert_target` (MCP) or `POST /__review/api/targets`.
- **Voice or Silent review mode:** Record continuous audio (`MediaRecorder` with 16 kHz WAV fallback) or use Silent mode for clicks, 4-color `perfect-freehand` ink drawings composited over real rendered pages (`@zumer/snapdom`), exact `@medv/finder` CSS selectors, timestamped text notes, custom viewports, and per-target checklists.

## Comparison with Jam, Loom, and Vercel Toolbar

| Capability | Review Studio | Jam | Loom | Vercel Toolbar |
| :--- | :--- | :--- | :--- | :--- |
| **Storage and privacy** | Local-first on your disk | Cloud SaaS | Cloud SaaS | Cloud (Vercel) |
| **Side-by-side live vs. local** | Built in (synced routes) | No | No | No |
| **Exact CSS selectors + ink drawings** | Yes (`@medv/finder` + `@zumer/snapdom`) | Partial (console/network + video) | Video only | Comments on DOM nodes |
| **Non-web artifacts (HTML, MD, SVG, PNG)** | Built in (zero extra servers) | Browser tabs only | Screen recording | Deployed web apps only |
| **Direct AI agent loop (MCP + CLI + SSE)** | Built in (8 MCP tools + image blocks) | MCP via cloud | Transcript export | Vercel MCP tools, webhooks, GitHub comments |
| **License and pricing** | MIT, free self-hosted | Proprietary, paid tiers | Proprietary, paid tiers | Proprietary, platform-tied |

## Connect to AI agents

### 1. MCP server (Claude Code, Cursor, OpenCode, OpenBot)

Add Review Studio to your agent's MCP configuration:

```json
{
  "mcpServers": {
    "review-studio": {
      "command": "npx",
      "args": [
        "-y",
        "github:AlejandroAkbal/review-studio",
        "mcp",
        "--data-dir",
        "./.review-studio",
        "--studio-url",
        "http://127.0.0.1:19433"
      ]
    }
  }
}
```

| MCP tool | Purpose |
| :--- | :--- |
| `get_studio_info` | Return studio URLs, target slugs, default target, and open review count. |
| `list_targets` | List configured targets, variants (redacted headers), pages, checklists, and review URLs. |
| `upsert_target` | Mount or update a URL, dir, file, inline HTML, or Markdown target with viewports and checklists. |
| `remove_target` | Remove a target by slug. |
| `list_reviews` | List saved reviews newest-first, filtered by `slug`, `status`, or `limit`. |
| `get_review` | Read `summary.md`, structured timeline events, checklist states, transcript, and artifact list. |
| `get_review_artifact` | Return `drawing-*.png` as an MCP image block, Markdown/text/JSON/SVG inline, or binary audio as file path metadata. |
| `resolve_review` | Update review status (`open`, `in_progress`, or `resolved`) with an agent note. |

A portable agent skill is included at [`skills/review-studio/SKILL.md`](./skills/review-studio/SKILL.md).

### 2. CLI and live SSE wait loop

```bash
# Block over SSE until the reviewer clicks Finish & Send, then print review JSON
node ./src/cli.mjs reviews wait --server http://127.0.0.1:19433 --slug my-app

# Inspect and close reviews from any terminal agent
node ./src/cli.mjs reviews list --data-dir ./.review-studio --status open
node ./src/cli.mjs reviews show <review-id> --data-dir ./.review-studio --json
node ./src/cli.mjs reviews resolve <review-id> --note "Fixed CTA spacing and contrast"
```

### 3. Webhooks, shell hooks, and ESM plugins

```bash
node ./src/cli.mjs serve --data-dir ./.review-studio \
  --webhook-url https://your-agent.local/webhook \
  --webhook-secret-file ./webhook.secret \
  --on-review 'echo "New review in $REVIEW_DIR"' \
  --transcribe-cmd 'whisper-cli -m ggml-base.en.bin -f "$REVIEW_AUDIO_PATH" -nt'
```

Environment variables passed via process env (never shell-interpolated):
- `--on-review` receives `REVIEW_ID`, `REVIEW_DIR_NAME`, `REVIEW_SLUG`, `REVIEW_DIR`, `REVIEW_SUMMARY_PATH`, `REVIEW_AUDIO_PATH`, `REVIEW_EVENT_COUNT`, and `REVIEW_DRAWING_COUNT`.
- `--transcribe-cmd` receives `REVIEW_ID`, `REVIEW_SLUG`, `REVIEW_DIR`, and `REVIEW_AUDIO_PATH`.

Load ESM plugins via `--plugin ./my-plugin.mjs` or save `<data-dir>/review-studio.config.mjs` to hook `onBeforeProxyResponse`, `transcribeAudio`, and `onReviewSaved` (see [`plugins/example-plugin.mjs`](./plugins/example-plugin.mjs)).

`<data-dir>/webhook.json` can keep the flat webhook settings or route reviews by target slug and channel ID. Each route accepts `url` and optional `secret`, `secretPath`, `format`, and `eventType` fields. A slug route takes precedence over a channel route.

```json
{
  "url": "https://example.invalid/reviews",
  "bySlug": {
    "marketing": {
      "url": "https://example.invalid/marketing",
      "format": "generic"
    }
  },
  "byChannelId": {
    "channel-123": {
      "url": "https://example.invalid/channel",
      "eventType": "review.received"
    }
  }
}
```

`bySlug` matches the review slug. `byChannelId` matches `payload.channelId` or the target's `channelId`. Omitted route fields inherit the top-level defaults. Secrets inherit only when the route uses a matching default URL. A route with a different URL must provide its own secret or it is sent without an HMAC signature.

### 4. In-page bridge and HTTP API

Any reviewed page or custom widget can emit structured events into the active timeline:

```js
window.ReviewStudioBridge?.emitEvent('state-change', 'Switched billing toggle to annual');
```

Verified Control Plane HTTP endpoints:

| Endpoint | Auth | Description |
| :--- | :--- | :--- |
| `GET /health` | Host allowlist | Returns `ok`, `version`, `targets`, `defaultTarget`, and `reviewCount`. |
| `GET /__review`, `GET /__review/p/:slug` | Host allowlist | Multi-target Hub and Studio shell UI (embeds session CSRF token). |
| `GET /__review/api/targets` | Host allowlist | List configured targets (headers redacted). |
| `POST /__review/api/targets` | API token | Upsert a target dynamically. |
| `DELETE /__review/api/targets/:slug` | API token | Remove a target by slug. |
| `POST /__review/api/targets/:slug/default` | API token | Set the default root redirect target. |
| `GET /__review/api/reviews`, `GET /__review/api/reviews/:id` | Host allowlist | List saved reviews or fetch one review bundle. |
| `PATCH /__review/api/reviews/:id` | CSRF or API token | Update review status (`open`, `in_progress`, `resolved`) and note. |
| `GET /__review/api/reviews/:id/files/:name` | Host allowlist | Download audio, drawings, or markdown artifacts (supports byte ranges). |
| `POST /__review/api/reviews` | CSRF or API token | Submit a completed review bundle from the Studio UI. |
| `GET /__review/api/events` | Host allowlist | Live Server-Sent Events stream (`connected`, `review_saved`, `review_status`, `target_updated`). |

## Review bundle output

Each submission writes a self-contained directory under `<data-dir>/reviews/<timestamp>-<id>-<slug>/`:

- `summary.md`: Agent-readable timeline with timestamps, exact CSS selectors, coordinates, notes, checklist states, drawing references, and optional transcript.
- `timeline.json`: Complete structured metadata and ordered event array.
- `status.json`: Workflow status (`open`, `in_progress`, `resolved`) and resolution notes.
- `audio.<m4a|ogg|webm|wav>`: Continuous voice recording (omitted in Silent mode).
- `drawing-01.png` ...: Rendered page composited with freehand ink strokes.
- `transcript.json`: Optional transcript returned by `--transcribe-cmd` or a plugin's `transcribeAudio` hook.

## CLI and environment reference

Every flag and default below matches [`src/cli.mjs`](./src/cli.mjs), [`src/server/app.mjs`](./src/server/app.mjs), and [`src/core/hooks.mjs`](./src/core/hooks.mjs):

| Flag | Env var | Default | Description |
| :--- | :--- | :--- | :--- |
| `--data-dir <dir>` | | `./.review-studio` | Storage directory for `targets.json`, `webhook.json`, `.review-studio-token`, and `reviews/`. |
| `--host <host>` | `REVIEW_HOST` | `127.0.0.1` | Bind address for all three HTTP listeners. |
| `--port <port>` | `REVIEW_PORT` | `19433` | Control plane UI and API port. |
| `--preview-port <port>` | `REVIEW_PREVIEW_PORT` | `19434` | Isolated primary preview proxy port. |
| `--compare-port <port>` | `REVIEW_COMPARE_PORT` | `19436` | Isolated side-by-side compare proxy port. |
| `--preview-https-port <n>` | `REVIEW_PREVIEW_HTTPS_PORT` | `8443` | External HTTPS preview port behind TLS proxy. |
| `--compare-https-port <n>` | `REVIEW_COMPARE_HTTPS_PORT` | `8444` | External HTTPS compare port behind TLS proxy. |
| `--allowed-hosts <csv>` | `REVIEW_ALLOWED_HOSTS` | `localhost, 127.0.0.1, ::1, *.ts.net, 100.64.0.0/10` | Extra allowed `Host` headers. |
| `--api-token <token>` | `REVIEW_API_TOKEN` | Auto-generated in `<data-dir>/.review-studio-token` | Explicit Bearer / `X-Review-Studio-Token` secret. |
| | `REVIEW_SHELL_ORIGIN` | Derived from request | Explicit allowed parent origin for the iframe bridge. |
| `--slug <slug>` | | Derived from source or `preview` | Target slug for positional quick-start target. |
| `--title <title>` | | Positional source | Display title for positional quick-start target. |
| `--compare <src>` | | | Baseline URL, file, or directory for side-by-side mode. |
| `--plugin <path>` | | | Load an ESM plugin file (repeatable). |
| `--webhook-url <url>` | `REVIEW_WEBHOOK_URL` | | Webhook endpoint called asynchronously after review save. |
| `--webhook-secret-file <p>` | `REVIEW_WEBHOOK_SECRET_FILE` | | File path holding the HMAC-SHA256 webhook secret (`REVIEW_WEBHOOK_SECRET` also supported). |
| `--webhook-format <fmt>` | `REVIEW_WEBHOOK_FORMAT` | `generic` | Payload and signature format (`generic` or `openbot`). |
| `--on-review <cmd>` | `REVIEW_ON_REVIEW_CMD` | | Shell command executed on review submit. |
| `--transcribe-cmd <cmd>` | `REVIEW_TRANSCRIBE_CMD` | | Local transcription command (stdout parsed as JSON or plain text, 60s timeout). |
| `--no-remote` | | `false` | Restrict reverse-proxying to `localhost` / `127.0.0.1` targets only. |

## Security model

- **3-origin preview isolation:** Control Plane (`:19433`), Primary Preview (`:19434`), and Compare Preview (`:19436`) run on separate origins so scripts inside a reviewed site cannot read or mutate Studio API endpoints or tokens.
- **Host allowlist and CSRF/token boundaries:** Every request checks the `Host` header against local/tailnet defaults and `--allowed-hosts`. Read endpoints (`GET` targets, reviews, files, and SSE events) and the Studio UI are open to any client allowed to reach the port, and `/__review` embeds the HMAC-derived `X-Review-Studio-Csrf` token used for `POST /__review/api/reviews` and `PATCH /__review/api/reviews/:id`. Target mutations (`POST`/`DELETE` on `/__review/api/targets*`) require `X-Review-Studio-Token` or `Authorization: Bearer`. Keep the control plane private to `localhost` or a trusted private tailnet.
- **SSRF and path-traversal guards:** Upstream proxy URLs reject cloud metadata endpoints (`169.254.169.254`, `metadata.google.internal`, `metadata.goog`, `100.100.100.200`, `fd00:ec2::254`, IPv4-mapped IPv6 forms, and trailing dots) and `//host` protocol-relative bypasses. Static directory serving blocks dotfiles and lexical or symlink traversal outside the mounted root.
- **CLI-only privileged hooks:** `--on-review`, `--transcribe-cmd`, and webhook secrets can only be set via CLI flags, environment variables, or local config files, never via the HTTP API.

## Keyboard shortcuts

- `Space`: Pause or resume recording (active session)
- `D`: Toggle Draw mode (`Ctrl+Z` / `Cmd+Z` undoes last stroke; active session)
- `N`: Add a timestamped text note (active session)
- `S`: Toggle Side-by-side comparison
- `1`-`8`: Switch viewport presets
- `Esc`: Close active tool popover

## Development

```bash
npm install
npm test
```

`npm test` runs 17 tests across 5 suites using Node's built-in `node:test` runner covering config/security guards, MCP image artifacts, renderer URL/MIME/range safety, `ReviewStore` persistence, and 3-origin HTTP end-to-end isolation.

## Known limits

- **Not yet published on npm:** Use `npx github:AlejandroAkbal/review-studio ...` or a local clone until a registry release is cut.
- **Side-by-side requires a wider screen:** Side-by-side mode is hidden at `740px` viewport width and below (`shell.css`); phone reviewers switch between variants via the top tabs.
- **Microphone capture requires HTTPS remotely:** Plain HTTP works on `127.0.0.1` / `localhost`, while phone or remote desktop microphone access requires TLS (for example Tailscale Serve or a reverse proxy). Silent mode works over plain HTTP anywhere.
- **No built-in speech-to-text model:** Audio files are saved directly (`audio.ogg` / `audio.m4a` / `audio.webm` / `audio.wav`) for multimodal agents; attach `--transcribe-cmd` (such as `whisper-cli`) or a `transcribeAudio` plugin if your agent requires text transcripts.

## License

MIT. Copyright (c) 2026 Alejandro Akbal.
