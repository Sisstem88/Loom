# Changelog

All notable changes to **Loom** are documented in this file.

The format loosely follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [1.1.0] — 2026-12-23

### Added
- **Multi-Agent Swarm Mode (`lib/swarm.mjs`, `runSwarmTurn`)**: Run 2–4 equal sandboxed worker agents concurrently on a shared asynchronous message board (`message_board_post`, `message_board_read`, `message_board_wait` with deadlock detection).
- **Model-Gated Swarm UI & Toggleable Message Board (`public/index.html`, `public/js/hud.js`, `public/js/nodes.js`)**: Automatically detects multi-agent swarm models (`capabilities.swarm` + `parallelSlots` via `llama-server` `/slots`) and reveals the Swarm worker selector and a live, toggleable **Swarm Message Board** panel (only shown for swarm models such as [`HuggingFaceSwarms/SmolSwarm-9B`](https://huggingface.co/HuggingFaceSwarms/SmolSwarm-9B)).
- **Isolated All-Equal Worker Sandboxes (`/api/swarm/file`, `/api/swarm/apply`)**: Gives every swarm worker an isolated workspace snapshot with equal read/write/shell tools so peers never clobber one another, lets you inspect each worker's `workspace_tree` preview independently, and adds one-click **Apply** to promote a chosen worker's diff back to the workspace.
- **SmolSwarm Preset Generation (`lib/models.mjs`)**: Recognises `HuggingFaceSwarms/SmolSwarm-9B` / `SmolSwarm-9B-GGUF` models, configures recommended sampling defaults, and emits a 4-slot parallel swarm preset (`np = 4`) alongside single-slot presets.
- **Tests (`test/swarm.test.mjs`, `test/server-security.test.mjs`)**: Added unit and HTTP/SSE integration tests covering SmolSwarm preset detection, message-board deadlock prevention, sandbox isolation and diff application, multi-worker SSE streaming, and 40 MiB chat/compaction payload limits.
- **Live Testing & Credits**: Specifically tested locally with **[`HuggingFaceSwarms/SmolSwarm-9B`](https://huggingface.co/HuggingFaceSwarms/SmolSwarm-9B)** (`SmolSwarm-9B-Mixed-Q5_K_XL.gguf`, 4 parallel slots via `llama-server`). Full credit to the **Hugging Face** team behind SmolSwarm — see the [SmolSwarm blog post](https://huggingface.co/blog/smolswarm), [`huggingface/smol-swarm`](https://github.com/huggingface/smol-swarm), [`huggingface/legion`](https://github.com/huggingface/legion), [`huggingface/pi-swarm`](https://github.com/huggingface/pi-swarm), [`HuggingFaceSwarms/SmolSwarm-9B-GGUF`](https://huggingface.co/HuggingFaceSwarms/SmolSwarm-9B-GGUF), and [`HuggingFaceSwarms/FineSwarms-Math`](https://huggingface.co/datasets/HuggingFaceSwarms/FineSwarms-Math).

### Fixed
- **Model Switching on `--models-max 1` (`server.mjs`)**: `/api/llama/load` now unloads any currently loaded preset and waits for completion before loading the target preset, preventing `model limit reached` 500 errors when switching between single-slot and `-swarm` presets.
- **Large Chat & Compaction Payloads (`server.mjs`, `public/js/hud.js`)**: Applied the 40 MiB body limit to `/api/chat` and `/api/chat/compact` for image-bearing turns and surfaced structured server error messages in `sendPrompt`.

---

## [1.0.1] — 2026-12-19

### Security
- Hardened `server.mjs` (`lib/server-security.mjs`) against cross-site request forgery and DNS-rebinding attacks: added strict `Host` header allowlisting, strict `Origin` header validation, `Content-Type: application/json` enforcement on all mutating `/api/*` routes (`POST`, `PUT`, `PATCH`, `DELETE`), security response headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`), and a per-session `X-Loom-Token` injected into `index.html` for `public/js/api.js` and `public/js/hud.js`.
- Added unit and HTTP integration security tests in `test/server-security.test.mjs`.

### Added
- Built-in default [`sculta`](https://github.com/wrong-nebula/sculta) 3D CAD MCP server (`npx -y -p sculta-3d sculta-mcp`), `/sculta-3d` starter skill, workspace `cwd` routing for stdio MCP servers, and inline base64 image payload filtering.

### Fixed
- Grouped split GGUF shards in local model inventory and deleted all shards, `.part` leftovers, unreferenced `mmproj` files, and stale `defaultModel` entries during full model removal; filtered standalone `mtp-*` sidecars from Hugging Face inspection.

---

## [1.0.0] — 2026-12-17

### Added
- **Infinite Spatial DAG Canvas**: Hardware-accelerated pan/zoom canvas with branchable Prompt, Reasoning, Workspace File Tree sidecar, and Artifact cards, stepped orthogonal SVG wires, active ancestor-path highlighting, live minimap, and subtree pruning.
- **Auto-Organise & Card Stacking**: Four canvas layout modes (`Tidy Tree`, `Vertical Thread`, `Outputs Gallery`, `Freeform`), configurable density, manual and automatic card decks (sidecars, inactive branches, old turns), and one-click layout undo.
- **Live Sandboxed Artifacts**: Inline extraction and sandboxed rendering for `html`, `svg`, offline `mermaid` diagrams (with CDN-to-local `/vendor/mermaid.min.js` rewrite), `markdown`, and syntax-highlighted `code` with `Preview | Code` toggles and fullscreen pop-out.
- **Theme Studio**: Curated monochrome, cosmic, and Omarchy-inspired presets, per-window colour and text-colour customisation, plus Omarchy `colors.toml` and Apogee/Parallax JSON import/export.
- **Workspace Tools, Attachments, Skills & MCP**: Scoped workspace file CRUD and shell commands, PDF/DOCX/document/image attachments, project folder memory, `SKILL.md` slash-command workflows, and stdio/HTTP/SSE MCP server management.
- **Local GGUF & Hardware Manager**: AMD/Intel DRM, NVIDIA (`nvidia-smi`), and Apple Silicon memory telemetry, Hugging Face GGUF search, split-shard model inspection and downloads, and `model-configs.ini` preset optimisation.
- **Release Readiness & Test Suite**: Automated Node test suites covering DAG resolution and layouts, workspace path-traversal containment, artifact sanitisation and Theme Studio, neutral defaults, and isolated blank-slate server startup (`npm test`).

### Fixed
- Hardened static file serving, chat ID sanitisation, request body size limits, and symlink-aware `realpath` workspace containment.
- Deduplicated shared DAG normalisation and ancestor resolution between backend and frontend via `lib/dag.mjs` (`/shared/dag.mjs`).
- Added neutral blank-slate defaults and non-systemd fallback handling for `llama-server` controls.
