# Claudemar

Web workspace for AI agents using the Codex and Claude runtimes, with Telegram access for authentication tokens and updates. Manage projects, orchestrate AI agents, schedule tasks, and monitor everything through a web dashboard.

## Providers

Claudemar supports two agent CLIs behind a provider layer:

| | Codex CLI (default) | Claude CLI |
|---|---|---|
| Package | `@openai/codex` | `@anthropic-ai/claude-code` |
| Auth | `codex login` (ChatGPT account) | `claude auth` |
| Model selection | `codex` (account default) | `claude-*` models |
| Usage reporting | tokens | USD cost |
| Interactive questions | supported | supported |

The selected model and provider profile determine the runtime. Configure provider profiles in Settings; project, agent and session preferences retain the chosen model.

## Features

### Telegram Bot
- **Access token** — retrieve the current dashboard token with `/token`
- **Updates** — check for updates with `/update` and apply them from the confirmation message

### Web Dashboard
- **Overview** — active executions, agent/project status, activity feed, quick command
- **Agent management** — input/output files, context, configuration, subagents and schedules
- **Project management** — repository browser with branches, log, git operations, file browser
- **Code editor** — Monaco Editor with syntax highlighting, multi-file tabs, Ctrl+S save
- **File watching** — real-time updates when files change on disk
- **Execution logs** — search, filter by status/target, pagination
- **Command palette** — Ctrl+K to quickly navigate anywhere
- **Responsive layout** — collapsible sidebar, works on tablet
- **Authentication** — rotating tokens, passkeys and access permissions
- **Phone widgets** — one Claude app home-screen widget per agent or project, for admins and regular users

## Requirements

- Node.js >= 22
- [Codex CLI](https://github.com/openai/codex) installed and authenticated (`npm install -g @openai/codex && codex login`)
- [Claude CLI](https://github.com/anthropics/claude-code) installed and authenticated (`claude auth`) — optional, enables `claude-*` models
- Telegram bot token (from [@BotFather](https://t.me/BotFather))
- OpenAI API key (optional, for voice message transcription)

## Quick Install

```bash
curl -fsSL https://raw.githubusercontent.com/tdlage/claudemar/main/install.sh | bash
```

The installer handles everything: Node.js, cloning, building, `.env` setup, and systemd service (Linux) or run instructions (macOS).

### Stopping and restarting the service

Sessions run as the same system user as Claudemar, so a session's `pkill`/`killall`/`kill` could reach the service itself. To keep one project from taking the whole system down:

- The process started by systemd is named `claudemar` (not `node …/dist/main.js`), so generic patterns such as `pkill -f dist/main.js` or `killall node` do not match it. Look for it with `pgrep -x claudemar`. Instances started by hand keep their original command line.
- Under systemd, termination signals are obeyed only while systemd is stopping the unit. A direct `kill <pid>` or `systemctl kill claudemar` is logged, reported on Telegram and ignored. Use `sudo systemctl stop claudemar` or `sudo systemctl restart claudemar`; the stop still waits for running executions.
- `SIGKILL` cannot be intercepted: the unit uses `Restart=always`, so the service comes back, but running executions are lost. Avoid running the dashboard on a port that projects commonly use for their own servers (such as 3000), since "free the port" commands kill whatever is listening on it.

## Manual Install

```bash
git clone https://github.com/tdlage/claudemar.git
cd claudemar

npm ci
cd dashboard && npm ci && cd ..

cp .env.example .env   # edit with your credentials
npm run build:all
node dist/main.js
```

## Docker

```bash
git clone https://github.com/tdlage/claudemar.git
cd claudemar

cp .env.example .env   # edit with your credentials
docker compose up -d
```

The Dockerfile builds the dashboard and all backend entry points with `node:22-slim`. Data is persisted in `./data/` via volumes. This is an optional application deployment; agent execution no longer uses a separate Docker image or a rebuild action.

For installations running Claudemar through systemd, the supporting services can be started separately:

```bash
docker compose up -d mysql redis whatsapp-bridge
```

Configure the host application to use the published MySQL port (`MYSQL_PORT=3307` for this Compose file), Redis and WhatsApp bridge endpoints.

For HTTPS, a `Caddyfile` is included:

```bash
DOMAIN=claudemar.example.com docker compose up -d
# Then run Caddy pointing to the Caddyfile
```

## Configuration

Create a `.env` file in the project root:

```env
# Required
TELEGRAM_BOT_TOKEN=your-telegram-bot-token
ALLOWED_CHAT_ID=your-telegram-chat-id

# Optional
OPENAI_API_KEY=your-openai-key           # for voice message transcription
AGENT_TIMEOUT_MS=300000                   # agent execution timeout (0 = no timeout)
SESSION_INACTIVITY_TIMEOUT_MS=0           # optional cutoff without runner events; disabled by default
PENDING_TASKS_GRACE_MS=0                  # optional cutoff while waiting for background tasks; disabled by default
MAX_BUFFER_SIZE=10485760                  # max process buffer (10MB)
DASHBOARD_TOKEN=your-secret-token        # dashboard auth token (empty = localhost only)
DASHBOARD_PORT=3000                       # dashboard port (default: 3000)
BASE_PATH=/path/to/data                   # base directory for agents/projects/orchestrator
```

**Getting your chat ID:** send any message to the bot, check the logs for `ALLOWED_CHAT_ID`.

**Dashboard access:** the API requires authentication. Use `/token` in Telegram to obtain the rotating administrator token; `DASHBOARD_TOKEN` optionally provides a permanent master token. Users can also have individual access tokens, and administrators can register passkeys.

## Telegram Commands

| Command | Description |
|---------|-------------|
| `/token` | Get the current dashboard access token |
| `/update` | Check for updates and confirm installation |

Projects, conversations, agents and schedules are managed through the dashboard. Audio transcription is available in the conversation input.

## Dashboard API

All endpoints require `Authorization: Bearer <DASHBOARD_TOKEN>` header.

### System
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/system/status` | Session snapshot, uptime, active executions |
| GET | `/api/system/metrics` | Agent execution metrics |

### Agents
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/agents` | List all agents |
| GET | `/api/agents/:name` | Agent detail (input, output, context and schedules) |
| POST | `/api/agents` | Create agent (`{ name }`) |
| DELETE | `/api/agents/:name` | Delete agent |
| GET | `/api/agents/:name/output/:file` | Read output file |
| GET | `/api/agents/:name/context/:file` | Read context file |
| POST | `/api/agents/:name/context` | Add context (`{ filename, content }`) |
| DELETE | `/api/agents/:name/context/:file` | Delete context file |

### Projects
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/projects` | List all projects |
| GET | `/api/projects/:name` | Project detail with repos list |
| POST | `/api/projects` | Create project folder (`{ name }`) |
| DELETE | `/api/projects/:name` | Delete project |
| GET | `/api/projects/:name/repos` | List repos in project |
| POST | `/api/projects/:name/repos` | Clone repo (`{ url, name? }`) |
| DELETE | `/api/projects/:name/repos/:repo` | Remove repo |
| GET | `/api/projects/:name/repos/:repo/log` | Commit log |
| GET | `/api/projects/:name/repos/:repo/branches` | Branch list |
| POST | `/api/projects/:name/repos/:repo/checkout` | Checkout branch (`{ branch }`) |
| POST | `/api/projects/:name/repos/:repo/pull` | Git pull |
| POST | `/api/projects/:name/repos/:repo/stash` | Git stash (`{ pop?: boolean }`) |
| POST | `/api/projects/:name/repos/:repo/fetch` | Git fetch |

### Executions
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/executions` | List active + recent executions |
| POST | `/api/executions` | Start execution (`{ targetType, targetName, prompt }`) |
| POST | `/api/executions/:id/stop` | Cancel execution |

### Files
| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/files?base=...&path=...` | Read file or list directory |
| PUT | `/api/files?base=...&path=...` | Save file (`{ content }`) |
| DELETE | `/api/files?base=...&path=...` | Delete file |

`base` values: `orchestrator`, `agent:<name>`, `project:<name>`

### WebSocket Events

Connect via Socket.IO with `{ auth: { token } }`.

| Room | Event | Description |
|------|-------|-------------|
| `executions` | `execution:start` | Execution started |
| `executions` | `execution:complete` | Execution finished |
| `executions` | `execution:error` | Execution failed |
| `executions` | `execution:cancel` | Execution cancelled |
| `exec:<id>` | `execution:output` | Streaming output chunk |
| `files` | `file:changed` | File changed on disk (`{ event, base, path }`) |

Subscribe to rooms: emit `subscribe:execution <id>`, `subscribe:files`. Unsubscribe: `unsubscribe:execution <id>`, `unsubscribe:files`.

## Agent Directory Structure

```
agents/
  my-agent/
    AGENTS.md         # Agent persona/instructions
    context/          # Reference materials
    input/            # Files supplied to the agent
    output/           # Execution outputs and scheduled task results
    schedules/        # Generated cron scripts and logs
```

## Development

```bash
# Backend (with hot reload)
npm run dev

# Dashboard (Vite dev server with proxy)
npm run dev:dashboard

# Type check
npm run typecheck                        # backend, including unused locals
(cd dashboard && npx tsc -b)             # dashboard

# Unused files, exports and dependencies (backend + dashboard)
npm run check:unused

# Full build
npm run build:all
```

## Architecture

```
src/
  main.ts                  # Entry point: starts bot + dashboard server
  bot.ts                   # Grammy bot instance
  commands.ts              # All Telegram command handlers
  processor.ts             # Queue processing and execution orchestration
  executor.ts              # Agent CLI spawning, shell execution
  providers/               # Provider profiles and shared types
  runtime/                 # Shared session lifecycle
  claude/                  # Claude runtime
  codex/                   # Codex runtime
  execution-manager.ts     # Singleton execution manager (EventEmitter)
  repositories.ts          # Git repository discovery and operations
  session.ts               # Project names and workspace paths
  config.ts                # Environment configuration
  metrics.ts               # Agent execution metrics
  transcription.ts         # OpenAI Whisper voice transcription
  agents/
    manager.ts             # Agent CRUD operations
    subagents.ts           # Agent definitions for delegation
    scheduler.ts           # Scheduler tools, MySQL records and cron scripts
    types.ts               # Agent type definitions
  server/
    index.ts               # Express + Socket.IO setup
    middleware.ts           # Auth middleware
    websocket.ts            # Socket.IO events + file watching
    file-watcher.ts        # Chokidar file system watcher
    routes/
      agents.ts            # /api/agents
      projects.ts          # /api/projects
      executions.ts        # /api/executions
      files.ts             # /api/files
      system.ts            # /api/system

dashboard/                 # React + Vite + Tailwind
  src/
    pages/                 # Overview, AgentDetail, ProjectDetail, Editor, Logs, Login
    components/
      layout/              # Sidebar, Header, Layout
      editor/              # FileTree, MonacoEditor, EditorTabs
      overview/            # AgentStatusGrid, ProjectStatusGrid, ActivityFeed, etc
      terminal/            # xterm.js terminal component
      shared/              # Button, Card, Modal, Toast, Badge, Tabs
      CommandPalette.tsx   # Ctrl+K command palette
    hooks/                 # useAuth, useSocket, useExecution, useDebounce
    lib/                   # API client, socket client, types
```

## License

MIT

### Project repository availability

In Projects → Repositories, use **Hide from agent** or **Make available** to control which repositories are physically present in the project workspace. All repositories are available by default. Hiding moves the entire directory, including `.git` and uncommitted files, into `data/hidden-repositories/<project-path-hash>/` outside the project. Restoring moves it back. The directory location is the persistent state, so no startup migration or prompt-based repository list is needed.

Hidden repositories remain listed in the dashboard, but are excluded from normal repository discovery and pipeline repository selection. Restore a repository before using its Git actions. Deleting the project also deletes its hidden repositories. Visibility changes are rejected during active project executions, on destination conflicts, for symlink repositories, and for repositories with linked worktrees. The project root repository cannot be hidden. Moves require the storage and project to reside on the same filesystem; a failed move leaves the source intact.

This removes repositories from the executor workspace; it does not add an operating-system read sandbox. Runtimes with unrestricted filesystem access can still access paths outside the workspace. Existing conversation history is not erased by changing repository availability.

### Model selection across providers

Settings configures provider profiles and account credentials. There is no global provider switch: the model selector in project, agent, and orchestrator terminals lists models grouped by every authenticated provider. Native Claude uses the Claude accounts below (or configured Anthropic credentials when no account exists), native Codex uses its ChatGPT login, and custom profiles require their configured token environment variable. The catalog includes the native model list and each profile's primary, secondary, and light models.

### Phone widgets (Claude connector)

`/widgets` connects a user's own Claude app to this server so Claude can build one home-screen widget per agent or project. The connector is a remote MCP server at `<PUBLIC_BASE_URL>/api/connector/mcp`; Claude reaches it from Anthropic's cloud, so `PUBLIC_BASE_URL` must be a public https address on the default port, and the proxy must forward `/.well-known/`, `/connect/` and `/api/connector/`. Widgets need a Claude Pro, Max or Ultra plan and refresh every 15 to 60 minutes or on tap; new requests go through `/connect/request/<type>/<name>`, a public page that opens a prefilled chat in the Claude app (widgets may only open links on the connector's own domain), which forwards them with `send_request`; live progress opens in the dashboard, where the message field also accepts recorded audio (transcribed with `OPENAI_API_KEY`).

Each user signs in to Claudemar and picks which agents and projects to share and whether Claude may only follow them (`list_targets`, `target_status`) or also act (`send_request`, `answer_question`). Nothing else of the dashboard is exposed. The user's access is checked again on every call, so removing it, revoking the connection or deleting the user takes effect immediately. Requests run as that user, and a widget never writes into or answers another person's execution, not even for the admin. Tools that need permission wait for approval in the dashboard unless the user turned on "Executar sem pedir aprovação" for that connection; without it, requests also stay out of a running execution that skips approvals. A connection requested as read-only can never be raised to act.

Sign-in is OAuth 2.1 with PKCE and dynamic registration restricted to Claude's official callback. A connection lasts 90 days at most and also ends when the access token of whoever approved it changes (`DASHBOARD_TOKEN` for the admin). When an admin passkey is registered, approving a connection as admin requires it. Access tokens last one hour, refresh tokens rotate, only their hashes are stored, and they are not accepted by the dashboard API. Requests and answers sent by Claude are recorded for 90 days, and the latest ones are listed on the same page.

### Claude accounts

Settings → Contas Claude holds any number of Claude subscription logins, all usable at the same time. Each account has its own `CLAUDE_CONFIG_DIR` under `data/claude-accounts/<id>/` (credentials, `.claude.json`, organization policies); the login that already existed in `~/.claude` is adopted as "Conta principal". Transcripts, file checkpoints, plans, tasks, plugins and user extensions are symlinks to the default directory, so a conversation resumes on any account. Accounts are stored in `data/claude-accounts.json`.

An account is either in the shared pool or dedicated to chosen projects and agents. Dedicated targets use only their account and never fall back to the pool; everything else, including the orchestrator, uses the pool. For each execution the pool keeps the account of a live session while it is eligible, otherwise it picks the account with the lowest 5h/7d utilization. When a pool account hits its usage limit before any tool runs, the execution is retried on another free pool account. Rate-limit events from the Agent SDK and the OAuth usage endpoint feed the "Uso de recursos" panel, which lists every account.

Non-admin users can connect one personal Claude account each (key icon in the sidebar footer, `/api/claude-account`). It is used only for that user's own executions, including their schedules, on agents they have access to; it takes precedence over the agent's dedicated account and the pool, never falls back to them when disconnected or rate-limited, and unlocks that account's claude.ai connectors for those executions. Admins see personal accounts in Settings and can remove them, but cannot reconnect, pool or dedicate them. Deleting a user removes their personal account.

When opening a terminal, its initial model comes from the latest execution in that target’s Activity, including persisted history after a restart. If the exact model cannot be identified, Claude defaults to Opus 5.6 and Codex to GPT-6.2 Astra. A manual selection is retained for the next submission.

Choosing a model persists the provider and model together in `data/target-models.json`. Agent schedules use the agent's preference. Queued prompts retain the selection from when they were submitted. Each execution receives its own provider configuration; selecting a model does not change another project's or agent's provider. The selector is disabled while the terminal has an active execution.

Legacy project preferences are adopted when first resolved. Unavailable saved models require a new selection instead of silently switching providers. Provider identity is also stored for sessions, so switching providers starts a compatible session. The old Settings active-profile field is retained only for migration compatibility.
