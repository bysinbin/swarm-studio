# Swarm Studio — Multi-Theme Antigravity Swarm UI Plugin

A zero-dependency, multi-theme Antigravity UI sidecar plugin (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) for monitoring, exploring, and messaging native agent swarms.

*(Türkçe özet aşağıdadır.)*

---

## Themes (Instant Switch via Top-Right Palette Icon or `T`)

| Theme | Style | Highlights |
|---|---|---|
| **Obsidian Linear** | Minimalist Studio | Crisp hairlines, violet accent, balanced 2-column Overview |
| **Aegis Control** | Pro Telemetry Cockpit | Cyan accents, micro-grid graph canvas, 3-zone Overview (Hierarchy + Graph + Swimlane Timeline) |
| **Pulse Stream** | Feed & Code First | Warm graphite, live agent status strip, role-colored message cards & checklist goals |
| **Prism Bento** | Frosted Glass Grid | Subtle aurora glow, translucent glass cards, glowing progress rings, smooth wave sparkline, visual Org Tree, orb constellation + integrated Replay Scrubber, inline Quick Dispatch |

Every theme supports **Dark**, **Light**, and **Auto (Host)** color polarity, persisted in `localStorage` (with sandboxed-iframe memory fallback).

## Features
- **Multi-Swarm Switcher**: Discover and switch between all active and historical local swarms and normal conversations on disk (with opt-in `Normal conversations & steps` tick).
- **Normal Conversations, Projects, `/btw` & Step Tracker (`Steps` tab)**:
  - Groups conversations by real workspace project name (collapsed by default, auto-expands on search/`Running`/`BTW`), with `+ New` conversation creation (`N`).
  - Tracks **`/btw` Side Questions** (`CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION`) grouped in their real project AND linked under their parent conversation (`BTW Side Questions` strip).
  - Live KPIs (steps, tool calls, errors, token & cache usage, model), expandable tool call arguments, collapsible thinking blocks, clickable **Artifacts** preview (Markdown & images), and live **Background Task Log** viewer (`task-*.log`).
  - Bubbles active swarm worker status (`a-qa-verifier` etc.) up to the parent conversation with 1-click drill-down and `← Back` breadcrumb.
- **Agent Hierarchy Tree (`added_by`)**: Recursive Coordinator → Worker → Helper tree, model/step/unread badges, shimmering live tool activity, 1-click `Live steps` inspection, and chat open.
- **Rich Message Board**: XSS-safe cached Markdown + syntax-highlighted code blocks with copy button, channel pills, debounced search & filter drawer, clickable `@mention` chips, `#seq` jump pills, windowed feed, and lazy history pagination.
- **Interactive Graph & Swimlane Timeline + Replay**: Zoom/pan SVG communication & org graph with live animated sender→recipient beams & traveling signal packets, single-playhead swimlane timeline, and synchronized Replay controls.
- **Direct Messaging**: Send messages directly to any swarm agent, conversation, or subagent from the pinned composer.

## Standalone Web App & PWA (Outside Antigravity)
Swarm Studio also runs as a standalone, installable Web App (Chrome/Edge "Install App"):
```powershell
# Windows (opens http://127.0.0.1:4789 automatically)
powershell -ExecutionPolicy Bypass -File .\start-web.ps1

# LAN / phone access (auto-generates a secure access token!)
powershell -ExecutionPolicy Bypass -File .\start-web.ps1 -Lan
```
```bash
# macOS / Linux / npm
npm run web
# LAN mode
npm run web:lan
```

## Install as Antigravity Plugin
```powershell
# Windows (PowerShell)
git clone https://github.com/bysinbin/swarm-studio "$env:USERPROFILE\.gemini\config\plugins\swarm-studio"
# or from local clone:
powershell -ExecutionPolicy Bypass -File .\install.ps1
```
```bash
# macOS / Linux
git clone https://github.com/bysinbin/swarm-studio ~/.gemini/config/plugins/swarm-studio
# or from local clone:
bash ./install.sh
```

## Keyboard Shortcuts
- `1`–`6`: Switch views (`Overview`, `Hierarchy`, `Board`, `Graph`, `Timeline`, `Steps`)
- `N`: Open New Conversation modal
- `T`: Toggle Theme picker popover
- `/`: Focus Board search
- `Esc`: Close open popovers / modals

## Architecture
- **Zero npm dependencies / zero build step** — pure Node.js ESM (`sidecars/swarm_studio/main.mjs`, `swarm_store.mjs`) + classic iframe-safe frontend scripts (`sidecars/swarm_studio/web/js/*.js`) + isolated `--ss-*` CSS custom properties (`styles/themes.css`, `styles/base.css`).
- **Dual-mode backend** — uses Antigravity's `sidecar_sdk` inside the app, and gracefully falls back to a standalone HTTP server with `--standalone`.
- **Safe & read-only** — validates IDs and enforces `realpath` containment inside `<appData>/brain/`.

---

## Türkçe Özet
**Swarm Studio**, Antigravity'nin yerleşik Swarm arayüzüne alternatif olarak geliştirilmiş **4 temalı** (**Obsidian Linear**, **Aegis Control**, **Pulse Stream**, **Prism Bento**) ve **Dark / Light / Auto** destekli sıfır bağımlılıklı bir yan panel (`Aux Pane`) eklentisidir.

- **Kurulum (Windows):** `git clone https://github.com/bysinbin/swarm-studio "$env:USERPROFILE\.gemini\config\plugins\swarm-studio"` veya `.\install.ps1`
- **Kurulum (macOS/Linux):** `git clone https://github.com/bysinbin/swarm-studio ~/.gemini/config/plugins/swarm-studio` veya `bash ./install.sh`
- **Yerel Önizleme:** `.\dev.ps1` → `http://127.0.0.1:4789`
