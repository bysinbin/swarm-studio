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
- **Multi-Swarm Switcher**: Discover and switch between all active and historical local swarms on disk.
- **Agent Hierarchy Tree (`added_by`)**: Recursive Coordinator → Worker → Helper tree, model/step/unread badges, shimmering live tool activity, and 1-click chat open.
- **Rich Message Board**: XSS-safe Markdown + lightweight syntax-highlighted code blocks with copy button, channel pills, search & filter drawer, clickable `@mention` chips, clickable `#seq` jump pills, unread divider, and lazy history pagination.
- **Interactive Graph & Swimlane Timeline + Replay**: Zoom/pan SVG communication & org graph (concentric anti-overlap layout for large swarms), horizontal per-agent activity swimlanes, and synchronized Replay controls.
- **Direct Messaging**: Send messages directly to any swarm agent from the pinned composer via `window.sidecar.agent.sendMessage`.

## Install

Because `plugin.json`, `assets/`, and `sidecars/` live at the repository root, you can clone directly into Antigravity's global plugins folder:

### Direct `git clone`
```bash
# macOS / Linux
git clone https://github.com/bysinbin/swarm-studio ~/.gemini/config/plugins/swarm-studio
```
```powershell
# Windows (PowerShell)
git clone https://github.com/bysinbin/swarm-studio "$env:USERPROFILE\.gemini\config\plugins\swarm-studio"
```

### Or install from a local clone
```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\install.ps1
```
```bash
# macOS / Linux
bash ./install.sh
```

## Standalone Preview (No Host Required)
```powershell
powershell -ExecutionPolicy Bypass -File .\dev.ps1
# Opens local server at http://127.0.0.1:4789
```

## Keyboard Shortcuts
- `1`–`5`: Switch views (`Overview`, `Hierarchy`, `Board`, `Graph`, `Timeline`)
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
