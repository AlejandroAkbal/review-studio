# Review Studio

**Hackable, local-first visual & voice review proxy for AI agents.**

Open one browser link on desktop or phone to review **anything an AI agent builds** — live dev servers, production comparisons, static builds, HTML emails, images, SVGs, or Markdown docs — while talking, clicking, circling issues, typing notes, and checking off items. Every review saves as a structured, agent-ready bundle accessible over **MCP**, **CLI**, **REST/SSE**, **webhooks**, or **plugins**.

## Why Review Studio?

- **Review anything, not just one dev server:** Reverse-proxy live HTTP/HTTPS apps, serve local directories, or render single HTML, Markdown, SVG, PNG/JPG/WebP, or inline HTML/Markdown artifacts with zero extra servers.
- **Real side-by-side comparison:** Compare a local branch against your live production site with synced routes and unified Back navigation.
- **High-bandwidth human feedback:** Continuous voice recording (native `MediaRecorder` with 16 kHz WAV fallback) **or** Silent click/draw/note mode, exact `@medv/finder` CSS selectors, smooth `perfect-freehand` ink annotations captured over the real rendered page via `@zumer/snapdom`, quick timestamped text notes, and optional per-target checklists.
- **Works with any AI agent:** Built-in **MCP server** (including image artifact blocks for drawings), **CLI** (`reviews wait` over SSE), **REST API**, **HMAC webhooks**, **`--on-review` shell hooks**, and **ESM plugins**.
- **100% MIT & local-first:** No accounts, no cloud uploads, no telemetry. Built by gluing maintained MIT libraries (`hono`, `@medv/finder`, `perfect-freehand`, `@zumer/snapdom`, `markdown-it`, `@modelcontextprotocol/sdk`).

## Quick Start

```bash
# Review a local dev server
npx review-studio serve http://localhost:5173

# Compare a local branch side-by-side with production
npx review-studio serve http://localhost:5173 --compare https://example.com

# Review a static build folder, HTML email, SVG, image, or Markdown doc
npx review-studio serve ./dist
npx review-studio serve ./draft-email.html --title "Launch Email"
npx review-studio serve ./copy-draft.md --title "Homepage Copy"
```

Open `http://127.0.0.1:19433` (or `/__review` for the multi-target Hub & Review Inbox).

> **Tip for iPhone / remote microphone access:** Browsers require HTTPS for `getUserMedia`. Review Studio isolates reviewed pages on dedicated preview origins (separate from the Control Plane API) so untrusted third-party scripts on a reviewed site can never touch your studio API. Expose all three ports privately on your tailnet with Tailscale Serve:
> ```bash
> tailscale serve --bg 19433
> tailscale serve --bg --https=8443 19434
> tailscale serve --bg --https=8444 19436
> ```

## Use With Any AI Agent

### 1. MCP Server (Claude Code, Cursor, OpenCode, OpenBot, etc.)

```json
{
  "mcpServers": {
    "review-studio": {
      "command": "npx",
      "args": ["-y", "review-studio", "mcp", "--data-dir", "./.review-studio", "--studio-url", "http://127.0.0.1:19433"]
    }
  }
}
```

Available MCP tools:
- `get_studio_info` — URLs, targets, and open review count
- `list_targets` / `upsert_target` / `remove_target` — dynamically mount URLs, files, dirs, inline HTML, Markdown, custom viewports, and checklists
- `list_reviews` / `get_review` — read `summary.md`, structured events, checklist states, and transcripts
- `get_review_artifact` — returns annotated `drawing-*.png` directly as MCP image content
- `resolve_review` — mark reviews `open`, `in_progress`, or `resolved` with notes

### 2. CLI & Live Event Stream (Any Terminal Agent)

```bash
# Block until the human clicks Finish & Send, then print the review JSON
npx review-studio reviews wait --server http://127.0.0.1:19433 --slug my-app

# Inspect or resolve reviews
npx review-studio reviews list --data-dir ./.review-studio --status open
npx review-studio reviews show <review-id> --data-dir ./.review-studio
npx review-studio reviews resolve <review-id> --note "Updated spacing and CTA"
```

### 3. Webhooks, Shell Hooks & Local Transcription

```bash
npx review-studio serve --data-dir ./.review-studio \
  --webhook-url https://your-agent.local/webhook \
  --webhook-secret-file ./webhook.secret \
  --on-review 'echo "New review in $REVIEW_DIR"' \
  --transcribe-cmd 'whisper-cli -m ggml-base.en.bin -f "$REVIEW_AUDIO_PATH" -nt'
```

Environment variables passed safely to `--on-review` and `--transcribe-cmd` (never shell-interpolated): `REVIEW_ID`, `REVIEW_DIR_NAME`, `REVIEW_SLUG`, `REVIEW_DIR`, `REVIEW_SUMMARY_PATH`, `REVIEW_AUDIO_PATH`, `REVIEW_EVENT_COUNT`, `REVIEW_DRAWING_COUNT`.

## Hackable Extension Points

1. **Dynamic Target API (`POST /__review/api/targets`, token-authenticated):** Register custom `viewports`, `pages`, `checklist`, `injectCss`, `injectJs`, `headers`, and arbitrary `meta` at runtime with zero server restart. (Privileged shell hooks and webhook secrets are configured via CLI flags or local config files only.)
2. **ESM Plugins (`--plugin ./my-plugin.mjs` or `<data-dir>/review-studio.config.mjs`):** Hook `onBeforeProxyResponse`, `transcribeAudio`, and `onReviewSaved` (see [`plugins/example-plugin.mjs`](./plugins/example-plugin.mjs)).
3. **In-Page Bridge API:** Any reviewed page or custom widget can emit structured events into the timeline via `window.ReviewStudioBridge.emitEvent(kind, detail)`.
4. **Portable Agent Skill:** Copy [`skills/review-studio/SKILL.md`](./skills/review-studio/SKILL.md) into your agent's skills folder.

## Review Bundle Output

Each submission writes a clean folder under `<data-dir>/reviews/<timestamp>-<id>-<slug>/`:

- `summary.md` — human & agent readable timeline (timestamps, selectors, coordinates, notes, checklist, transcript)
- `timeline.json` — full structured metadata and event stream
- `status.json` — workflow state (`open`, `in_progress`, `resolved`)
- `audio.<m4a|ogg|webm|wav>` — continuous voice recording (omitted in Silent mode)
- `drawing-01.png` ... — rendered page composited with freehand ink annotations
- `transcript.json` — optional transcript from `--transcribe-cmd` or plugin

## Keyboard Shortcuts

- `Space` — Pause / Resume recording
- `D` — Toggle Draw mode (`Ctrl/Cmd+Z` undoes last stroke)
- `N` — Add quick timestamped text note
- `S` — Toggle Side-by-side comparison
- `1`–`8` — Switch viewport presets
- `Esc` — Close active tool popover

## License

MIT — Copyright (c) 2026 Alejandro Akbal
