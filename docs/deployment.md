# TraeCN MCP Deployment Guide

## Deployment Model

Run the gateway on the same Mac as TraeCN. Use `127.0.0.1` for local access
and configure authentication for a deliberately networked deployment.

## Production Configuration

Use these settings for a local production profile:

```env
TRAECN_GATEWAY_HOST=127.0.0.1
TRAECN_GATEWAY_PORT=8788
TRAECN_GATEWAY_TOKEN=<generate-a-random-token>
TRAECN_ALLOWED_ORIGINS=http://127.0.0.1:8788
TRAECN_ENABLE_DEBUG_ENDPOINTS=0
TRAECN_ENABLE_MOCK_BRIDGE=0
TRAECN_REMOTE_DEBUGGING_PORT=9222
TRAECN_TERMINAL_IDEMPOTENCY_TTL_MS=86400000
```

Set selector overrides only after validating them with `npm run inspect:traecn`.

## Startup

Install dependencies:

```sh
npm ci --omit=dev
```

Start the gateway:

```sh
npm start
```

For the primary Agent path, validate the matching MCP server and generate the
host entry before reconnecting the host:

```sh
npm run --silent setup:mcp
```

For macOS and Windows desktop convenience, use `start-traecnapi.command` or `start-traecnapi.cmd` after reviewing the `.env` file.

For unattended local queue waiting on macOS, prefer the LaunchAgent wrapper so the
gateway survives the current terminal session:

```sh
npm run service:start
npm run service:status
```

This installs a user LaunchAgent at `~/Library/LaunchAgents/com.traecnclaw.gateway.plist`
and writes logs under `~/Library/Logs/TRAECNclaw/`. Stop it with:

```sh
npm run service:stop
```

### LaunchAgent configuration and recovery

The service wrapper is for the logged-in, non-root macOS user. It retains the
existing service label and paths; it does not change the gateway's task-store
identity or permissions. Use `npm run service:install` to update only the
installed plist, `service:start` to load the new configuration, and
`service:uninstall` to remove the plist **after** launchd confirms the named
job is absent. Stopping and uninstalling do not delete task history, queue
state, or log files.

Explicit shell settings outrank their stored LaunchAgent values (canonical
names win over aliases within the same source), then repository `.env`
settings and runtime defaults apply. Existing user-installed environment
variables, including previously configured gateway authentication and ports,
are retained. An explicit empty setting resets its alias family; automatic
launch/recovery safety flags reset to zero. Service-pinned settings such as
the CDP port, response timeout and profile respect `.env` on initial install
and can be changed on a subsequent start by explicitly supplying the
replacement environment value. For example, to set a custom gateway port:

```sh
TRAECN_GATEWAY_PORT=18877 npm run service:start
```

A non-loopback bind is validated for configured authentication before any
service replacement. A token provided only via `.env` or the gateway config
file is not duplicated into the LaunchAgent; explicitly installed credentials
remain in the owner-only mode-0600 plist. Reinstalling secures the older file
mode on success, but does not rotate credentials previously stored in a
readable file.

The wrapper validates and round-trips a private candidate before atomically
replacing the installed file. It does not forcibly restart a just-bootstrapped
gateway. If start fails after a confirmed stop, it attempts to restore the
previous installed plist bytes and service registration. If the job state or
rollback cannot be confirmed, no further destructive step is attempted; a
private `.recovery` copy may remain, with its path reported in the failure
and in `service:status`. Review such a recovery file locally before restoring
it. The operation lock prevents concurrent service changes; if an interrupted
command leaves a stale lock, inspect the reported owner PID and recovery files
and remove the lock only after confirming no service operation is active.
Customized launchd settings outside the managed template are not silently
discarded during install/start.

`service:status` distinguishes launchd registration, the running PID, the
installed configured port and the PID that owns each listener. A port occupied
by another process is not gateway readiness. `listeningOn8788` is a legacy
default-port field; use `configuredPort`, `listening`,
`listenerOwnedByGateway` and `serviceListeningPorts` for a custom port.
Registration and listening are not an authenticated HTTP readiness check.
Status never echoes launchctl's raw environment or arbitrary task/log text;
it returns bounded recognized operational log summaries and the local log
paths for inspecting details.

The LaunchAgent path is also the recommended production path for async queue work because it now:

- reloads persisted active tasks from `~/Library/Application Support/TRAECNclaw/active-queue.json`
- retains fingerprinted terminal idempotency responses in the same checksummed
  TaskStore for 24 hours by default, preventing duplicate work after uncertain
  retries and gateway restarts
- avoids opening a fresh unauthenticated Trae profile by default
  (`TRAECN_QUICKSTART_PROFILE_MODE=existing`,
  `TRAECN_TRAE_RECOVERY_NEW_INSTANCE=0`)
- auto-relaunches Trae CN when CDP disappears if `TRAECN_AUTO_START_TRAE=1` and
  Trae is not already running
- exposes `POST /api/trae/restart-debug` for confirmed recovery when Trae is
  already running without CDP; this reuses the existing logged-in profile instead
  of creating an isolated profile
- lets external TraeCN model queues wait indefinitely by default; set
  `TRAECN_QUEUE_MAX_WAIT_MS` only when you want a local queue timeout

### Confirmed restart and automatic recovery ownership

A confirmed `POST /api/trae/restart-debug` is an exclusive local desktop turn.
It does not queue a second restart behind one in progress. HTTP 409
`TRAE_TRANSITION_IN_PROGRESS` means an existing foreground/UI, project,
attachment, or recovery owner is still active; wait before retrying. Mock
bridge mode never dispatches a native restart or project launch. No new MCP
tools, permissions, or automatic restart flags are introduced.

The gateway validates the existing-profile launch configuration before
retiring CDP, stops the health watcher, and clears the entire old attachment
tuple while retaining the last owned workspace and durable task identity.
Manual and automatic recovery share one process owner. A timed-out or
cancelled caller cannot release an unsettled process operation to another
quit/launch; shutdown cancels its observation without killing a detached
Trae CN process.

The confirmed quit timeout now covers the process check, graceful quit
helper, and exit polling as one deadline. Launch CDP verification retains
its existing 20-second budget. The subsequent `cdpWaitMs` (manual) or
`TRAECN_TRAE_RECOVERY_WAIT_MS` (automatic) bounds the full post-launch
discovery/retry phase, including each HTTP/WS/page probe and retry delay.
Readiness must be observed on the requested local loopback port with a verified Trae CN
target, not a late response or a different application. Gateway shutdown
aborts discovery/recovery and bounds asynchronous resource retirement by
its existing HTTP shutdown grace.

### CDP discovery and attachment ownership

The gateway verifies the TraeCN product before probing page targets. It uses
the configured host/port and a bounded set of discovery ports; a debugger URL
advertised by a different endpoint is not dialled. Standard Chromium page
paths must match the native target ID, and loopback aliases are normalized
to the verified endpoint. HTTP metadata and the browser WebSocket
fallback share a 4 MiB response limit and five-second request deadlines; the
fallback translates browser-level CDP version and target identities into the
same page metadata used for ordinary HTTP discovery. The overall scan has a
30-second default budget and probes at most four pages concurrently.

Readiness, foreground operations and automatic CDP recovery share the
gateway's attachment owner, including its target, adapter, driver and UI
configuration. A lost transport is first reconciled against the existing
endpoint; process recovery is still subject to the existing opt-in and
cooldown policy. While tasks are active, reconnecting retains the last owned
workspace kind even across a failed connection retry, rather than switching to whichever window happens to be
visible. Native conversation and task ownership must still be verified by
the task lifecycle before any action.

Disconnecting a CDP browser client detaches its own sessions, not the user's
existing pages. DOM document IDs are scoped to the physical connection and
invalidated on native document updates. These safeguards are covered by
disposable loopback fixtures; they do not establish a new live TraeCN version
or host compatibility claim.

## Verification

Before release or local rollout, run:

```sh
npm run lint
npm test
npm run test:system
npm run test:uat
npm run audit:prod
npm run audit:all
```

`audit:prod` reports the shipped runtime dependency view. `audit:all` also
checks development tooling and is enforced by `npm run test:release` for a
public release.

Then verify with live TraeCN:

1. Start TraeCN with the configured remote debugging port.
2. Run `npm run inspect:traecn`.
3. Call `GET /api/status`.
4. Run `npm run --silent setup:mcp`, merge the entry into the intended host,
   and reconnect it.
5. Confirm the host discovers exactly 20 tools, then send one short task only
   when model quota and UI effects are acceptable.
6. Confirm a fresh `TRAECN_MCP_CLIENT_ID` does not receive retained historical
   task notifications, while its cursor is durably established for later
   reconnects.

## Security Controls

- Bind to `127.0.0.1` by default.
- Use `TRAECN_GATEWAY_TOKEN` for all protected endpoints.
- Restrict `TRAECN_ALLOWED_ORIGINS` instead of using `*` when browser clients are involved.
- Keep `TRAECN_ENABLE_DEBUG_ENDPOINTS=0` outside local diagnostics.
- Store `.env` outside version control and rotate tokens after sharing logs or screenshots.

## Runtime Configuration Transactions

`TRAECN_CONFIG_FILE` optionally selects an ordinary local JSON file.
A missing file on first startup is allowed; an existing invalid, unsafe,
unreadable, or undecryptable file is not silently replaced by defaults.
The gateway refuses that startup. During an external reload it retains the
last valid running configuration and blocks writes until a valid file is
loaded. Recovery status is available in the authenticated `/api/config`
response. Repair the file (and passphrase if required), then reload with
`TRAECN_CONFIG_WATCH=1`, use the programmatic manager's `reload()`, or restart.

Defaults plus the file form the persisted configuration. Nonempty canonical
environment settings (or their legacy aliases) override it on startup,
external reload, and reset; empty `.env` placeholders do not erase existing
file values. An explicit API update can change a runtime setting until the
next external reload/reset/restart. Unrelated updates do not copy environment
credentials or environment-only settings into the configuration file.
With `TRAECN_CONFIG_ENCRYPTION_KEY`, the gateway token and every named entry
in `secrets` are encrypted in the existing v1 format, regardless of the entry's
name. Keep that passphrase separate from the file.

Updates, resets and rollbacks validate the complete proposed snapshot before
writing. They publish in-memory state, audit records and notifications only
after the private atomic file replacement succeeds. A failed write returns
an explicit error; stale editors or concurrent writers receive a conflict
instead of overwriting a newer file. The short-lived `.write.lock` beside
the file protects cooperating writers; a malformed or unverified abandoned
lock requires operator inspection. Reload history and rollback history are
process-local; the committed file, not that history, survives restart.

Server bind host/port and the active queue persistence path cannot be changed
while a gateway owns them. Stop the gateway and edit its startup
configuration to change these settings. Reset preserves active restart-only
paths, and changing mock/native mode after the gateway is running also
requires a restart. Configuration cannot remove authentication from a
non-loopback gateway, and a config file must not collide with a task store
or its snapshot/lock sidecars. Committed authentication or origin-policy
changes disconnect existing WebSocket subscribers so they must authenticate
again. The HTTP authorization and MCP tool contracts remain unchanged.

### WebSocket resource limits and reconciliation

The gateway admits only `/ws/events` and the exact
`/ws/tasks/<percent-encoded-task-id>` route. Authentication and the origin
policy still apply. Upgrades use a separate bounded rate limiter keyed by the
direct socket peer; forwarding headers cannot create extra identities.
Pending handshakes and closing sockets count toward the connection limit.
Uncompleted handshakes expire after five seconds by default, and shutdown
waits up to one second for a closing socket before terminating it.

Each socket may watch up to 128 task IDs by default, including requests to
watch a task that does not yet exist. Subscriptions beyond that capacity are
explicitly rejected with `WS_SUBSCRIPTION_LIMIT`; the initial global
`connected` message advertises the capacity. The Web Console honors the
advertised limit and continues authoritative HTTP reconciliation for tasks
without a dedicated subscription.

WebSocket events are notifications, not durable delivery. Inbound messages
are bounded (64 KiB each, 256 messages/control frames per second), and each
socket has a 1 MiB default outbound frame and queued-byte budget. A slow
consumer is disconnected with close code 1013; an oversized outbound snapshot
uses 1009 rather than truncating a task result. Reconnect with normal backoff
and obtain the complete current task state from `GET /api/task/<task-id>`
before treating a notification as final. After a 1009 close, the Web Console
keeps its global event connection and HTTP reconciliation but suppresses
dedicated snapshots for the remainder of that realtime session to avoid a
deterministic reconnect loop. All WebSocket settings listed in
`.env.example` are startup-only, use finite positive integers, and are
independent of the production HTTP rate limit.

## Logging and Operations

Gateway errors are returned as JSON. Request and security-audit diagnostics
redact structured credential keys, recognized credential syntax, sensitive
URL query names (including encoded names and the configured authentication
header name), and sufficiently long known gateway credentials. This is not a
general detector of arbitrary private content in a conversation title, reason,
or unstructured native error. Review logs before sharing them; historical log
contents are not rewritten. Check terminal output for startup errors, CDP
connection failures, selector failures, queue polling errors, and forced shutdown notices.

The reusable application logger writes under its configured
`TRAECN_LOG_DIR` (default: `./logs`) unless `TRAECN_LOG_FILE=0` is set.
`TRAECN_LOG_CONSOLE=0` disables its console sink; gateway operational
console output is separate. Application logs retain five date/size segments
by default (10 MiB per segment). Security actions retain the existing
`audit-YYYY-MM-DD.jsonl` initial filename under `TRAECN_AUDIT_LOG_DIR`
(default: `./audit-logs`); subsequent segments have numbered suffixes, never
overwrite existing audit records, and use `TRAECN_AUDIT_MAX_SIZE_MB` as the
per-segment rotation threshold. The audit age limit is applied on startup
and subsequent file writes (zero disables age pruning). A complete record
is not split across files. Independent processes should use separate log
directories if they need strict ordering or size limits across writers.

New log directories and owned log files are created with modes 0700 and
0600, respectively. Unsafe file destinations are refused. Security audit
writes are synchronous; a write failure is reported without misreporting
an already-completed native action as failed. The in-process audit query is
a bounded recent-history view, not a replay of older JSONL files. Audit
records use the actual network peer address and distinguish a verified
shared-token call from an anonymous call; arbitrary forwarding or user-ID
headers do not establish an authenticated actor.

When using `delegate-async`:

- `waitForQueue=true` means the gateway keeps the task in its own local background
  queue while TraeCN is visibly queued or busy. This is the preferred mode for
  unattended waiting.
- `waitForQueue=false` means the caller keeps ownership of the wait and receives
  immediate queue/running feedback instead of background persistence.
- `fallbackModels=[...]` or `autoModelFallback=true` lets the gateway actively
  probe alternate TraeCN models while the task waits. Probe results are persisted
  on the task as `modelProbeResults` with `lastModelProbeAt` and
  `nextModelProbeAt`, so callers can inspect progress without resending task
  context.
- `reviewRequired=true` with `autoContinue=false` stops the workflow at a
  gateway task checkpoint so a user can audit the result and explicitly
  continue via `traecn_resolve_task_review` (or the HTTP task-review route).

## Rollback

Stop the gateway, restore the previous repository revision, run `npm ci --omit=dev`, and restart with the previous `.env`. If selector changes caused the issue, remove selector overrides and rerun `npm run inspect:traecn`.

---

## Cloud Deployment (Render / Railway)

TraeCN MCP can be deployed to cloud platforms like **Render** or **Railway**. Since the core function relies on CDP (Chrome DevTools Protocol) to control a local Trae instance, cloud deployment requires additional network configuration to bridge the CDP connection.

> **Note**: The repository does not ship a `render.yaml` or `railway.json`
> blueprint. The instructions below describe the manual setup; create the
> blueprint file in your fork if you want one-click deploys.

### Architecture Overview

```
┌─────────────────┐         ┌──────────────────┐         ┌─────────────┐
│   Cloud Host    │  HTTP   │  Local Machine   │   CDP   │   Trae CN   │
│  (Render/Railway)│◄───────►│  (Tunnel/Proxy)  │◄────────►│  (Desktop)  │
│   TraeCN MCP    │         │  ngrok/localtunnel│        │             │
└─────────────────┘         └──────────────────┘         └─────────────┘
```

**Key Point**: The gateway runs in the cloud, but CDP must connect back to your local machine where Trae is running.

### Prerequisites

1. A local Trae instance running with remote debugging enabled:
   ```sh
   trae-cn --remote-debugging-port=9222
   ```
2. A tunnel service exposing your local port to the internet:
   ```sh
   npx localtunnel --port 9222
   # or
   ngrok http 9222
   ```

### Render Deployment

1. Fork or push this repository to GitHub.
2. In Render Dashboard, click **New +** → **Web Service**.
3. Connect your GitHub repository.
4. Set the build command to `npm ci --omit=dev` and the start command to `npm start`.
5. Set the following environment variables in Render Dashboard:
   - `TRAECN_GATEWAY_HOST`: `0.0.0.0`
   - `TRAECN_CDP_HOST`: Your tunnel URL (e.g., `https://abc123.loca.lt`)
   - `TRAECN_REMOTE_DEBUGGING_PORT`: `80` or `443` (depending on tunnel)
   - `TRAECN_GATEWAY_TOKEN`: A secure random token (required for a non-loopback bind)
6. Deploy and verify with `GET https://<your-service>.onrender.com/api/status`.

### Railway Deployment

1. Fork or push this repository to GitHub.
2. In Railway Dashboard, click **New Project** → **Deploy from GitHub repo**.
3. Select your repository.
4. Set environment variables in Railway Dashboard → Variables:
   - `TRAECN_GATEWAY_HOST`: `0.0.0.0`
   - `TRAECN_CDP_HOST`: Your tunnel URL
   - `TRAECN_REMOTE_DEBUGGING_PORT`: Tunnel port
   - `TRAECN_GATEWAY_TOKEN`: Secure random token
5. Deploy and verify health checks pass.

### Cloud Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `TRAECN_GATEWAY_HOST` | Yes | Set to `0.0.0.0` to accept external connections |
| `TRAECN_GATEWAY_PORT` / platform `PORT` | Yes | Gateway port; Render/Railway may inject the compatibility alias `PORT` |
| `TRAECN_GATEWAY_TOKEN` | Yes | Authentication token; startup fails closed without one on a non-loopback bind |
| `TRAECN_ALLOWED_ORIGINS` | No | CORS origins. Use `*` for development only |
| `TRAECN_CDP_HOST` | Yes (cloud) | Tunnel URL pointing to your local Trae CDP port |
| `TRAECN_REMOTE_DEBUGGING_PORT` | Yes (cloud) | Port of the tunnel (usually 80 or 443) |
| `TRAECN_ENABLE_MOCK_BRIDGE` | No | Set to `1` to run without a real Trae connection |

### Security Notes for Cloud

- **Never** expose your local Trae port directly to the internet. Always use a tunnel with authentication.
- Always set `TRAECN_GATEWAY_TOKEN` in production.
- Restrict `TRAECN_ALLOWED_ORIGINS` to your frontend domain.
- The `/api/status` endpoint is public (no auth required) for health checks.
- Enable HTTPS on your tunnel endpoint to encrypt CDP traffic.

### Mock Bridge Mode (No Trae Required)

For testing the gateway without a live Trae instance:

```env
TRAECN_ENABLE_MOCK_BRIDGE=1
```

This returns simulated responses for all CDP operations, useful for CI/CD or frontend development.
