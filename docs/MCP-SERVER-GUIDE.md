# TraeCN MCP server guide

TraeCN MCP exposes a local stdio MCP server for operating TraeCN. The Agent
contract contains 20 focused tools; lower-level HTTP, CLI, proof, waiting, and
maintenance operations remain gateway or operator facilities.

## Protocol compatibility

The server supports both protocol eras:

| MCP revision | Lifecycle | TraeCN MCP behavior |
| --- | --- | --- |
| `2026-07-28` | Stateless requests with `_meta` | `server/discover`, strict per-request version checks, `resultType`, cache hints, server identity metadata, and an optional Tasks extension |
| `2025-11-25` | `initialize` handshake | Focused tools plus legacy logging notifications |
| `2024-11-05` | `initialize` handshake | Compatibility mode for existing clients |

Standard stdio framing is newline-delimited JSON-RPC. The server can still
decode and answer the `Content-Length` framing used by older TraeCN MCP
clients, but new integrations should send one compact JSON object per line.
Metadata such as `_meta.progressToken` on a legacy request does not switch the
connection to the modern era; only the explicit MCP protocol-version
metadata does so.
MCP contract version 5 names the frozen TraeCN MCP tool surface; it is separate
from the date-based MCP protocol revision.

### Stdio request lifetime and limits

- Each frame must contain valid UTF-8 JSON; the maximum inbound frame payload is
  16 MiB and a `Content-Length` header is limited to 8 KiB. A malformed
  length that cannot identify a safe next frame closes the input rather
  than interpreting arbitrary body bytes as another request.
- A process accepts up to 8 active ordinary requests, 64 queued requests,
  and 32 MiB of retained request payloads. Requests over these limits
  receive the retryable JSON-RPC error data code `STDIO_REQUEST_CAPACITY`.
  It serializes stdout writes and bounds the pending output to 128 frames
  and 64 MiB; an individual response exceeding that budget returns an
  internal error instead of blocking subsequent requests.
- Request IDs must be safe integers or strings of at most 1,024 UTF-8
  bytes. A request ID remains reserved until its response has been sent
  or its cancelled handler has settled. Never reuse a still-active ID;
  a duplicate receives an uncorrelated error instead of settling the original.
  Send side-effecting tool requests with IDs, not as notifications.
  A legacy connection waits for its first initialize response before
  running later requests; a second initialize cannot change its identity.
- At most 16 live task subscriptions, each with up to 128 task IDs of
  at most 1,024 UTF-8 bytes, are accepted by one stdio process.
  Closing a subscription holds its request ID until the final response
  has been written.
- An ordinary `notifications/cancelled` aborts local HTTP and suppresses
  a response not yet dispatched to stdout. It is not a durable task
  cancellation: a gateway task already accepted may continue. Query the
  original task, and use the existing task cancellation method when
  termination is intended; do not blindly submit a new task. For a modern
  Tasks-extension submission, retry with the same request identity and arguments
  to preserve its idempotency key.
- On stdin EOF the server attempts to finish decoded ordinary requests
  and flush their responses within five seconds. Explicit stop or broken
  transport retires queued requests, aborts running requests and drains
  bounded output for up to two seconds. A transport interrupted before
  a response is observed cannot prove a native mutation was rolled back.

## Configure

From a source checkout, validate server discovery and render a resolved Skill
launcher entry:

```sh
npm run --silent setup:mcp
```

Use `npm run setup:mcp -- --output ./traecn-mcp.json` to atomically create
a new mode-0600 file; it refuses to replace an existing configuration. A
standalone Skill installation can run `node scripts/setup-mcp.js`. For hosts
using `mcpServers` JSON, merge the resulting `traecn` entry and reconnect.
Other formats need the same absolute command, arguments and environment in
that client's native configuration. The direct
server entry below remains a fallback:

```json
{
  "mcpServers": {
    "traecn": {
      "command": "node",
      "args": ["/absolute/path/to/checkout/mcp-server.js"],
      "env": {
        "TRAECN_GATEWAY_HOST": "127.0.0.1",
        "TRAECN_GATEWAY_PORT": "8788",
        "TRAECN_GATEWAY_TOKEN": ""
      }
    }
  }
}
```

Start the gateway separately with `npm run quickstart`. Installed builds
also expose the same stdio server through `traecn-mcp`.

## Tool groups

| Group | Tools |
| --- | --- |
| Work | `traecn_send_message`, `traecn_get_task`, `traecn_cancel_task`, `traecn_stop_generation` |
| Context | `traecn_open_workspace`, `traecn_list_models`, `traecn_select_model`, `traecn_select_mode` |
| Settings | `traecn_list_setting_sections`, `traecn_list_settings`, `traecn_list_setting_options`, `traecn_set_setting_toggle`, `traecn_select_setting_option`, `traecn_set_setting_text` |
| Conversations | `traecn_list_conversations`, `traecn_create_conversation`, `traecn_select_conversation`, `traecn_delete_conversation` |
| Exceptional interactions | `traecn_answer_question`, `traecn_decide_approval` |

Each tool performs one operation. For example, open a workspace, select a
model, and send a message as separate calls only when those context changes are
needed:

```json
{"path":"/absolute/path/to/repository"}
{"model":"GLM-5.2"}
{"message":"Review the repository and report findings first."}
```

`traecn_send_message` accepts only `message` and optional `conversationId`.
Workspace paths are never inserted into the model prompt. New conversations
are explicit; sending without a conversation ID uses the selected conversation.

Settings use progressive discovery rather than one generic command: list the
visible sections, inspect one section, and list a dropdown's choices only when
needed. Use the mutation tool matching the returned `controlType`. The gateway
opens Trae settings, performs the UI operation, serializes concurrent UI work,
and returns to chat automatically.

`traecn_cancel_task` targets one gateway task. `traecn_stop_generation` is a
separate direct UI action for untracked work: supply the active Solo
`conversationId`, acknowledge that it may belong to another origin, and give a
short audit reason. The gateway verifies that the ID is still active before it
clicks stop.

Conversation deletion is permanent and cannot target the active conversation.
It requires the exact listed title and `acknowledgePermanentDeletion:true`.
Unsafe-command approval requires the exact visible command,
`acknowledgeRisk:true`, and an audit reason; the gateway rechecks the card to
prevent stale approval. These high-impact operations use `delegate` permission
and are recorded in the local append-only security audit log.

## Gateway ownership

The Agent does not preflight, choose sync versus background execution, wait,
poll, acknowledge events, recover tasks, clean queues, or operate keep/revert
controls. The gateway persists accepted tasks, maintains queues, resumes work,
returns every command card for explicit review, and resolves file-review gates.

HTTP task submissions may carry a stable `Idempotency-Key`. Active retries
reuse the durable task, and terminal retries replay the original terminal
status/result across restart for a configurable 24-hour default TTL. Reusing a
key for different meaningful input is rejected before TraeCN is contacted.
The compatibility delegate aliases and direct Solo submission bind a retry
key to their exact operation, target and canonical JSON payload. Tracked
legacy tasks keep the same durable key; synchronous results, direct sends
before tracked acceptance and session creation have a bounded
five-minute retry registry in the running gateway. Concurrent
equivalent requests cannot enter the native operation twice. An advisory
queue response without a task ID does not mean work was accepted, and a
lost response after native submission must be retried with the same key,
not a new one. Without a durable tracked task, the process-local registry
cannot guarantee replay after a gateway restart. Prefer managed
`/api/tasks/submit` for restart-safe ownership. Old task records without a
verifiable fingerprint expose their original task ID as a conflict instead
of returning a different request's result.
The compatibility REST batch endpoint also accepts a stable retry key.
The full group, including items outside the initial concurrency window, is
written before acceptance. Each original item has a reserved child identity
that is committed with the queue record before native work begins. A valid
primary snapshot restores the same batch and pending items; a backup or
temporary recovery cannot prove which later items were dispatched and freezes
that group for inspection instead of resending. Batch cancellation writes the
group intention before stopping any child, distinguishes a logically cancelled
task from an unconfirmed native stop, and retains terminal groups for 24 hours.
Completion callbacks use a durable dispatch checkpoint and stable idempotency
header; uncertain delivery is not repeated. Older v3 task-store readers can
still read ordinary task records, but do not downgrade while a durable batch
is active because old writers do not preserve the batch extension. A damaged
extension blocks batch recovery/new uncertain keyed acceptance without
discarding valid ordinary task records.

A retry header on a read, cancellation, approval or an unrelated operation
cannot substitute a cached submission response for that operation.

Legacy initialization-based clients receive compact MCP logging notifications.
The first connection for a client ID durably baselines the log's captured
high-water (including an empty log), without discarding events appended after
that read. Reconnecting with a previously registered ID resumes only its
undelivered retained events. Delivery precedes acknowledgement; an unavailable
ACK is retried without repeating a successful stdio write in the same
process. A process crash before durable acknowledgement may replay an event,
so hosts can deduplicate by `eventId`. Use a stable, unique
`TRAECN_MCP_CLIENT_ID` when the host's derived name could collide with another
connection. These compact events are not authorization to act on an old
interaction or a substitute for the latest authoritative task snapshot.
Empty-client registration is a checksummed extension of the existing v2
event file; previous readers can still read its original event records and
positive acknowledgements. If the registration extension is damaged, valid
events and known cursors remain readable, while uncertain clients are
blocked from automatically baselining or replaying until registration
recovery. The gateway reports this degraded condition in its durability
health.
The `2026-07-28` protocol does not allow those free-floating notifications;
modern clients use the separately negotiated Tasks extension described below,
or make an intentional `traecn_get_task` read when their host does not support
extensions. Do not use a tight Agent polling loop.

`traecn_get_task` exists for explicit progress/result reads and modern clients
that cannot receive legacy logging notifications. It is not a required
immediate post-send step. The optional `detailLevel` is `result` by default,
which returns only the final answer. Set it to `trace` when detailed visible
execution steps are needed to investigate an unexpected result.

## Modern Tasks extension

`server/discover` advertises `io.modelcontextprotocol/tasks`. The upstream
extension is independently versioned and still published as a draft; the core
`2026-07-28` revision and TraeCN MCP contract version 5 remain separate.

A client opts in on each request through
`_meta.io.modelcontextprotocol/clientCapabilities.extensions`. For an opted-in
`traecn_send_message`, the server returns the same durable gateway identity as
a `resultType: "task"` handle. The extension adds protocol methods, not tools:

| Method | Behavior |
| --- | --- |
| `tasks/get` | Returns the complete current task state and final `CallToolResult` when terminal. |
| `tasks/update` | Supplies a response to an outstanding `input_required` approval or review request. |
| `tasks/cancel` | Cooperatively cancels the corresponding gateway task. |
| `subscriptions/listen` | Subscribes to exact task IDs and streams full `notifications/tasks` snapshots over stdio. |

An input request is created only for a confirmed gateway
`interactionRequestId`; its key is not synthesized from task text. Modern
`tasks/update` submits the exact task ID and interaction ID to
`/api/task/:taskId/interaction` or the review checkpoint endpoint. The legacy
current-dialog routes remain available for explicit, uniquely verified
interactions, but do not replace task ownership. Command approval still
requires the exact full command, risk acknowledgement, and audit reason;
unattended actions never approve command execution.

For tracked native interactions the gateway writes an intent before dispatch,
then confirms the outcome and task continuation before announcing success.
If storage fails after a known native outcome, recovery commits that same
outcome without another click. If the process or native acknowledgement was
lost, the pending checkpoint is not replayed; the original bound conversation
must be inspected, and confirmed disappearance of the prompt permits observation
to resume. `interactionResolutionPending` suppresses stale input controls in
HTTP, Tasks, Web Console, batch, and WebSocket projections. A verified Next
question generates a new durable checkpoint rather than reusing the old
answer ID. A `409 INTERACTION_RECOVERY_REQUIRED` is not authorization to retry
a command, and a `503` is a storage-recovery signal, not a fresh click request.

Respect `pollIntervalMs` when polling. Prefer a task-ID subscription when the
host implements it: the acknowledgement and every notification carry
`io.modelcontextprotocol/subscriptionId`. Each listen request has its own
in-memory cursor and starts with fresh snapshots for exactly its task IDs.
Events invalidate those snapshots; periodic status reconciliation also
recovers missed updates or terminal persistence confirmation when no further
event is emitted. On deliberate server shutdown, the listen request receives
the standard empty, correlated result after already-started notification
writes, so official SDK
clients classify the close as graceful. A client that does not opt in always
receives the ordinary complete tool result shape and can continue using the
focused `traecn_get_task` tool. Streamable HTTP transport is not exposed.

## Validation

```sh
npm run test:mcp-stdio-smoke
npm run test:mcp-conformance
npm run check:skill-contracts
npm test
```

The conformance command uses `@modelcontextprotocol/client` 2.x for independent
2024, 2025, and pinned `2026-07-28` sessions. A separate transcript peer covers
the legacy Content-Length compatibility path, malformed JSON recovery,
JSON-RPC error codes, argument rejection, and connection-era pinning.

Generated schemas live in
`skills/traecn-mcp/references/mcp-tool-contracts.json`.
