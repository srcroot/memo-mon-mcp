# memo-mon-mcp

Host-level memory & storage watchdog MCP server — monitors RAM, disk, Docker; takes automatic action
(drop page cache, prune Docker, kill hogs, vacuum journal, remove old backups)
to keep the host — and opencode's long docker builds — responsive.

## Quick start

```bash
cd /run/media/khan/Studio/Projects/memo-mon-mcp
npm install
npm run build

# One-shot status snapshot
./bin/memo-mon-mcp status

# Single check + action cycle
./bin/memo-mon-mcp tick

# Force a full cleanup right now
./bin/memo-mon-mcp cleanup --all

# Start as background daemon (writes pid file)
./bin/memo-mon-mcp start --daemon

# Stop the daemon
./bin/memo-mon-mcp stop

# Start in foreground (cron-driven per config interval)
./bin/memo-mon-mcp start

# Auto-start on login (systemd user service)
bash scripts/install-systemd.sh
```

## opencode integration — notify running sessions

When memory hits 80%+, the monitor writes a notification to a queue.
**Every running opencode session can pick it up** via one of three channels:

### 1. MCP stdio (recommended, native to opencode)

Configured automatically in `~/.config/opencode/opencode.jsonc`:

```json
{
  "mcp": {
    "memo-mon-mcp": {
      "type": "local",
      "command": ["/run/media/khan/Studio/Projects/memo-mon-mcp/bin/memo-mon-mcp", "mcp"],
      "enabled": true
    }
  }
}
```

After restarting opencode, the LLM gets two new tools:

- `check_system_notifications` — call on every turn to see unread alerts
- `get_system_status` — peek current mem/disk/docker snapshot

The notification body includes `→ Run /compact in this opencode session to free context window` when memory ≥ 80%.

### 2. HTTP API (port 9876)

For non-MCP clients (curl, scripts, other tools):

```bash
# Drain all pending notifications for a session
curl http://127.0.0.1:9876/notifications?session=opencode-1

# Peek without marking as read
curl 'http://127.0.0.1:9876/notifications?session=opencode-1&drain=false'

# Health
curl http://127.0.0.1:9876/health
```

`session` query param identifies which opencode session is asking. Each session
gets its own copy and only sees a notification once.

### 3. Queue file

`run/notification-queue.json` — readable by any tool that has FS access.

```bash
./bin/memo-mon-mcp queue                  # show all pending
./bin/memo-mon-mcp queue --drain my-sess  # drain as my-sess
./bin/memo-mon-mcp queue --clear          # clear
```

### Multi-session semantics

The queue is a **broadcast with per-session ack**. A notification:
- stays in the queue until 10 minutes (TTL) pass
- is marked `ackedBy: ["sessionId"]` for each session that drains it
- is removed once expired
- if a new session connects, it sees all still-valid notifications

So a notification pushed at memory-85% will reach every opencode session
that calls `check_system_notifications` within the next 10 minutes — no
matter when each session started.

## What it monitors

| Resource | Warn | Critical | Auto-action |
|---|---|---|---|
| Memory (RAM) | 80% | 92% | drop page caches, kill top hogs (≥1500 MiB, max 3) |
| Swap | 60% | 85% | drop page caches |
| Disk (/) | 80% | 92% | docker prune, journal vacuum, /tmp clean, rotate backups |
| Load average | 1.5/cpu | 3.0/cpu | (no auto-action; logged + desktop notify) |

Docker reclaim is reported and acted on (prune stopped containers, then
images, then build cache at critical).

## Config

Edit `config/monitor.config.json`:

- `interval` — cron expression (default: every 30s)
- `memory.actions.protectedCommands` — never killed
- `disk.actions.backupGlob` + `removeOldBackupsKeep` — old backup rotation
- `notify.cooldownSeconds` — avoid notification spam
- `notify.webhookUrl` — optional Slack/Discord webhook
- `daemon.pidFile` / `logFile` — daemon paths

## State

Last cleanups and last notify times are persisted in `run/`:
- `run/monitor.pid` (daemon)
- `run/monitor.state.json` (last cleanups)
- `run/last-notify.json` (cooldown map)
- `logs/monitor.log` (rotated by host logrotate or manually)

## Files

```
memo-mon-mcp/
├── bin/memo-mon-mcp            # CLI entrypoint
├── config/monitor.config.json   # tunable thresholds + actions
├── src/
│   ├── cli.ts                  # commander setup
│   ├── monitor.ts              # main monitor class
│   ├── collectors/             # memory.ts, disk.ts
│   ├── actions/                # cleanup.ts, docker.ts
│   ├── notify.ts               # log + desktop + webhook
│   ├── state.ts                # persist state
│   ├── logger.ts               # pino
│   └── config.ts               # config loader
└── scripts/install-systemd.sh
```
