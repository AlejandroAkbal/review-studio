---
name: review-studio
description: "Mount any web app, static build, HTML mockup, email, image, SVG, or Markdown doc in Review Studio so a human can review it with voice, clicks, drawings, notes, and side-by-side comparison — then read the structured review bundle and apply changes."
---

# Review Studio Agent Skill

Use Review Studio whenever you want fast, high-bandwidth human feedback on anything visual or interactive (web apps, redesigns, components, emails, SVGs, images, or Markdown copy) before shipping.

## Quick Setup (Any Agent)

1. Start the Review Studio server (once per workspace/machine):
   ```bash
   npx github:AlejandroAkbal/review-studio serve --data-dir ./.review-studio --port 19433
   ```
   For phone/remote microphone support over HTTPS, expose the control plane (`19433`), primary preview (`19434` -> `8443`), and compare preview (`19436` -> `8444`) privately via Tailscale Serve (`tailscale serve --bg 19433`, `tailscale serve --bg --https=8443 19434`, `tailscale serve --bg --https=8444 19436`).

2. Connect via **MCP** (recommended for Claude Code, Cursor, OpenCode, OpenBot):
   ```json
   {
     "mcpServers": {
       "review-studio": {
         "command": "npx",
         "args": ["-y", "github:AlejandroAkbal/review-studio", "mcp", "--data-dir", "./.review-studio", "--studio-url", "http://127.0.0.1:19433"]
       }
     }
   }
   ```

## Agent Loop

1. **Mount what you want reviewed** using `upsert_target` (MCP) or `POST /__review/api/targets`:
   - Live dev server + baseline comparison:
     ```json
     {
       "slug": "my-app",
       "title": "My App Redesign",
       "pages": [{ "label": "Home", "path": "/" }, { "label": "Pricing", "path": "/pricing" }],
       "checklist": ["Hero fits above the fold on 393px phone", "CTA contrast looks crisp"],
       "variants": [
         { "id": "branch", "label": "New Branch", "url": "http://127.0.0.1:5173" },
         { "id": "live", "label": "Live Site", "url": "https://example.com", "baseline": true }
       ]
     }
     ```
   - Or review an **inline HTML/Markdown artifact**, **local image/SVG**, or **static build folder** (`html`, `markdown`, `file`, or `dir`) with zero extra server needed.
   - Custom viewports are supported per target (e.g. `[{ "label": "Email", "width": 600 }, { "label": "Phone", "width": 393 }]`).

2. **Share the returned `reviewUrl`** with the human.
   - For CLI-only agents, block until the human submits with:
     ```bash
     npx github:AlejandroAkbal/review-studio reviews wait --server http://127.0.0.1:19433 --slug my-app
     ```
   - Or attach `--webhook-url` / `--on-review` to wake your agent automatically.

3. **Consume the finished review:**
   - Call `list_reviews` (`status: "open"`) and `get_review(reviewId)`.
   - Read `summary.md` (timestamps, exact `@medv/finder` CSS selectors, click coordinates, text notes, checklist pass/flag states, and optional transcript).
   - Listen to `audio.*` (if multimodal) or read `transcript.json`.
   - Call `get_review_artifact(reviewId, "drawing-01.png")` to inspect every annotated screenshot directly.

4. **Apply fixes, verify visually, and close the loop:**
   - Mark the review `resolved` via `resolve_review(reviewId, { status: "resolved", note: "..." })`.
   - Reload or rebuild the target so the human can immediately verify the updated preview at the same link.

## Hackable Target Bridge

Any custom HTML page or preview widget can emit custom structured events into the active review timeline:
```js
window.ReviewStudioBridge?.emitEvent('state-change', 'Switched to dark billing toggle');
```
