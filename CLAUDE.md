# Claudemar

Interface Telegram + Web para agentes de IA com dois runtimes — Claude Agent SDK (APIs Anthropic-compatible) e Codex SDK (OpenAI via assinatura do ChatGPT) — com memória de longo prazo via Qdrant+Voyage. Manages projects, agents, and AI executions.

## Stack

- **Backend**: Node.js 22, TypeScript (ES2022 modules), Express 5, Socket.IO, grammy (Telegram)
- **Frontend**: React 19, Vite 7, Tailwind CSS 4, Monaco Editor, xterm.js
- **Deploy**: systemd service, install.sh, auto-update via cron

## Build

```bash
npm run build          # backend (tsup → dist/main.js)
npm run build:all      # dashboard + backend
npm run dev            # dev mode (tsx watch)
npm start              # production
```

## Structure

```
src/                   # Backend
  main.ts              # Bootstrap: process title + shutdown signals, then loads app.ts
  app.ts               # Application wiring and graceful shutdown
  bot.ts               # Telegram bot setup, message handlers
  commands.ts          # All /commands and callback handlers
  config.ts            # Environment config (frozen object)
  execution-manager.ts # Agent SDK session lifecycle
  executor.ts          # Claude Agent SDK runner, output formatting
  providers/           # LLM profiles (llm.ts), result types, formatting helpers
  runtime/             # Runtime-agnostic session contract, base session, factory
  claude/              # Claude Agent SDK session/options/permissions; multi-account OAuth (accounts.ts: pool/dedicated, per-account CLAUDE_CONFIG_DIR)
  codex/               # Codex SDK session/options, local MCP host, ChatGPT device-auth
  connector/           # Claude app connector for phone widgets: OAuth, per-user grants, MCP tools (route in server/routes/connector.ts)
  obscura/             # Headless browser: pinned release installer (data/tools) + per-session MCP stdio, PATH, stealth
  memory/              # Long-term memory (Qdrant + Voyage)
  processor.ts         # Message → execution orchestration
  queue.ts             # Command queue (persisted, per-target)
  updater.ts           # Auto-update check and perform
  session.ts           # Per-chat state (project, agent, mode)
  telegram-format.ts   # Markdown→HTML, ANSI strip for Telegram
  agents/              # Agent management, scheduler, council, messenger
  server/              # Express routes, WebSocket, middleware, token manager
scripts/
  check-update.sh      # Cron script: fetch + notify Telegram
dashboard/src/         # React frontend
  pages/               # OverviewPage, ProjectDetailPage, AgentDetailPage
  components/          # UI components (overview, agent, project, shared, editor, terminal)
  hooks/               # useExecutions, useSocket, useOutput, etc.
  lib/                 # api client, socket, types, outputBuffer
install.sh             # Full installer (Node, repo, build, env, cron, systemd)
```

## Key Patterns

- Imports ALWAYS at top of file, `.js` extensions
- `config` is a frozen object from env vars
- Telegram handlers: `ctx.chat?.id` guard → early return if missing
- Inline keyboards: `bot.callbackQuery(/^prefix:/, handler)` pattern
- Persistence: JSON files in `config.basePath` with debounced writes
- Events: `executionManager` extends EventEmitter (output, complete, error, cancel)
- No comments unless critical. Code must be self-explanatory
- Production-ready only. No mocks, no hardcoded values
- The active LLM profile (`settingsManager.getActiveProfile().runtime`) picks the runtime: `claude` (Agent SDK; resolved model id comes from `system/init`) or `codex` (Codex SDK; GPT always via ChatGPT subscription, never API key). Agents run isolated; only the orchestrator on the claude runtime dispatches subagents
- Agent instructions live in AGENTS.md (CLAUDE.md is legacy, auto-migrated on startup)
- Termination signals: `main.ts` is a minimal bootstrap (names the systemd-started process `claudemar` and installs the signal handlers) that loads `app.ts`. Under systemd a SIGTERM/SIGINT/SIGHUP/SIGQUIT/SIGUSR2 only shuts the service down when the unit is being stopped (`service-signals.ts` asks systemd); anything else came from another process of the same user (a session's `pkill`/`kill`) and is ignored. An instance started by hand, even inside a session, is not the unit's MainPID and still obeys signals
- NUNCA reiniciar o serviço local do claudemar (systemctl restart claudemar). O deploy e restart são feitos externamente

## Pre-existing Issues

- `src/server/routes/agents.ts` and `src/server/routes/projects.ts` have TypeScript errors (`string | string[]` not assignable to `string`) — pre-existing, not blocking tsup build
