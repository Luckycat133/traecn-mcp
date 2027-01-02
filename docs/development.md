# TraeCN MCP Development Guide

For agent-led changes, use the repository-local
[traecn-mcp-development Skill](../.agents/skills/traecn-mcp-development/SKILL.md).
It governs implementation, naming migration, and verification; the public
`skills/traecn-mcp` Skill instead teaches agents to operate the installed runtime.

## Architecture

TraeCN MCP is split into maintained components with explicit ownership:

- `src/shared`: reusable persistence, logging, security, metrics, and test utilities.
- `src/config`: `.env` loading and quickstart configuration.
- `src/cdp`: CDP discovery, WebSocket client, generic DOM driver, settings driver, and mock driver.
- `src/trae-adapters`: Trae product/version detection, adapter selection, versioned selectors, capability declarations, and sanitized fixture replay.
- `src/client`: the shared HTTP client and stable command catalog.
- `src/http`: REST routing and lifecycle, OpenAPI generation, Web Control Console,
  queue orchestration, and an isolated `CompletionSignal` for durable events,
  WebSocket delivery, OpenClaw messages, and webhooks.
- `src/mcp`: MCP tool schemas, authorization metadata, handlers, and stdio transport.
- `src/skill`: programmatic JavaScript and TypeScript-facing automation APIs.
- `integrations/openclaw-traecn-plugin`: OpenClaw tool and slash command registration.

`src/http/completion-checks.js` owns completion requirement normalization and
presence rules used by the gateway, task orchestrator, and CLI. Its validation
reads workspace files; it does not change task state or decide retries. Custom
orchestrator normalizers remain injectable, with the shared rules as defaults.

The production path is `MCP/CLI/web/OpenClaw -> HTTP gateway -> CDP WebSocket -> TraeCN DOM`.
The MCP Skill is the primary Agent entry point. The Web Control Console is the
single human control surface, with diagnostics in Advanced; `traecn-mcp` handles
operator setup and live validation, and OpenClaw remains an ecosystem adapter.

`mcp-server.js` remains a thin compatibility entry: no arguments start stdio;
arguments dispatch to `scripts/traecn-cli.js`. Keep protocol stdout free of CLI
banners and logs. Shared client behavior lives in `src/client`; clients must
not own separate queues, recovery loops, or desktop execution state.

MCP product contract v5 freezes the 20 names and their order in
`src/mcp/contract.js`; supported wire protocol eras live independently in
`src/mcp/protocol.js`. A branding change authorizes neither a tool-surface
change nor a protocol migration. Follow the
[naming and compatibility policy](../.agents/skills/traecn-mcp-development/references/naming-and-architecture.md)
before touching package identities, state paths, service labels, or aliases.

## Local Development

```sh
npm ci
cp .env.example .env
npm run lint
npm test
```

The locked development dependencies include the independent MCP client used by
conformance tests. `test-exclude` 8 still requests vulnerable glob/minimatch
versions, so `package.json` scopes patched-version overrides to that dependency.
Remove these overrides when its upstream ranges include the fixes. When changing
them, compare synchronous/asynchronous coverage file selection and negated patterns,
then run `npm run verify` and `npm audit`; do not narrow the instrumented source
set or lower thresholds to make an upgrade pass. Runtime dependencies are separate.

Use mock mode for gateway work that should not require TraeCN:

```sh
TRAECN_ENABLE_MOCK_BRIDGE=1 npm run start:gateway
```

For logging/audit boundary changes, run `node src/shared/logging-boundaries.test.js`
with isolated state and only a loopback mock gateway. The suite checks actual
JSONL bytes, retention and restart, private file modes and unsafe links,
credential projection, request attribution, and native-action success versus
diagnostic-write failure. It is also part of `npm run test:unit`.

For configuration changes, run `node src/shared/config-transactions.test.js`
in addition to the schema, persistence, manager, and atomic-file suites.
This suite uses isolated files, real file-watch/rename operations, and a
loopback-only HTTP/WebSocket gateway; it checks transaction ordering, stale
writer conflicts, environment precedence, encryption compatibility, recovery,
and refusal of unsafe live configuration changes. These suites are included
in `npm run test:unit`.

Run the doctor before debugging local setup issues:

```sh
npm run doctor
```

Validate MCP server discovery and render the primary client entry with:

```sh
npm run --silent setup:mcp
```

For a file artifact, use `npm run setup:mcp -- --output FILE`; the writer uses
mode 0600, publishes atomically, and refuses to overwrite an existing file.

The doctor reports PASS/WARN/FAIL checks for Node.js, npm, `.env`, gateway host and port, mock bridge mode, CDP remote debugging, `/api/status`, and the `/Applications/Trae CN.app` install path. Only critical setup failures, such as an unsupported Node.js version or invalid port configuration, return a non-zero exit code; missing live TraeCN/CDP state is a warning so mock-mode development can continue.

Verify live TraeCN selectors when TraeCN is running with a remote debugging port:

```sh
npm run inspect:verify
```

The verify mode loads `.env`, refuses CDP endpoints that do not look like
TraeCN, probes the product version without changing UI state, requires a
verified version adapter, checks composer/send/response/new-chat/mode
selectors, and exits non-zero when the current TraeCN UI no longer matches the
configured selector set. Deterministic adapter coverage is available without
a desktop instance:

```sh
npm run test:trae-adapters
```

If Trae CN is already open without remote debugging, prefer restarting it with
the existing logged-in profile and the debug port enabled:

```sh
TRAECN_QUICKSTART_PROFILE_MODE=existing npm run start:traecn -- --force-new --use-existing-profile
```

The default profile mode is `existing`, so `--force-new` does not add an
isolated `--user-data-dir` unless you explicitly pass `--use-isolated-profile`
or set `TRAECN_QUICKSTART_PROFILE_MODE=isolated`.

For disposable selector experiments, use an isolated profile deliberately:

```sh
TRAECN_QUICKSTART_PROFILE_MODE=isolated npm run start:traecn -- --force-new --use-isolated-profile
```

For unattended queue verification, keep the gateway under `launchd` so queued tasks survive terminal exits and gateway restarts:

```sh
TRAECN_ENABLE_MOCK_BRIDGE=0 TRAECN_REMOTE_DEBUGGING_PORT=9222 TRAECN_QUICKSTART_PROFILE_MODE=existing npm run service:start
```

LaunchAgent configuration, transaction and diagnostic regressions can be
exercised without a desktop or a real launchd domain:

```sh
node scripts/gateway-service.test.js
```

The fixture uses isolated HOME directories, synthetic platform commands and
Python 3's standard-library plist parser as an independent oracle. It does not
start, stop or query the real TraeCN or launchd service. Live macOS service
behavior still requires the operator's native verification.

With the current defaults the gateway will also:

- leave Trae CN closed when CDP disappears; opt in to relaunch with `TRAECN_AUTO_START_TRAE=1`
- keep active queue waits indefinitely by default; set
  `TRAECN_QUEUE_MAX_WAIT_MS` only when a local queue timeout is required
- persist active async queue state to `~/Library/Application Support/TRAECNclaw/active-queue.json` on macOS
- refuse to open an isolated unauthenticated Trae profile when the normal app is
  already running without CDP; use `restart_trae_debug` or
  `POST /api/trae/restart-debug` with explicit confirmation to restart the
  existing logged-in profile with remote debugging.

The legacy `TRAECNclaw` state-directory spelling above is a compatibility
location, not the current product name. Do not move, delete, or stop reading
existing state as part of a documentation rename.

## Testing Strategy

- Unit tests cover small utilities, environment parsing, error classes, CDP client behavior, and mock driver behavior.
- Integration tests cover CDP discovery scoring, DOM driver configuration, gateway utility behavior, and plugin client requests.
- `npm run test:mcp-conformance` spawns the published official MCP TypeScript
  client for the 2024, 2025, and 2026 protocol eras, plus an independent raw
  transcript client for Content-Length framing, JSON-RPC errors, and era
  pinning. It does not reuse the server decoder.
- `src/mcp/stdio-server.test.js` also covers Codex's legacy
  `_meta.progressToken`, first-connection event baselining, and durable
  missed-event replay for a returning client ID.
- System tests start a real local gateway in mock mode and verify authentication, session creation, delegation, response headers, and route compatibility.
- Contract audit checks verify release documentation, OpenAPI declarations,
  source-level requirements, and already-recorded evidence. They do not execute
  the claimed behavior.
- `npm run contract:audit` reports that inventory as JSON. The old
  `acceptance:audit` name remains an alias. Add `-- --require-complete` to fail
  on missing evidence, but use unit/integration/system or Live tests to prove
  behavior.
- Legacy Solo submission (`POST /api/solo/chats/submit`) accepts its original task directly into a durable `executing` / `submissionPending` checkpoint before calling the native composer. A failed or interrupted acknowledgement never authorizes a second send. A 202 submission response means the native acknowledgement and original conversation binding were recorded; queue details are observations and can be temporarily unavailable after reconnect. Retry the same `Idempotency-Key` or inspect the retained task ID rather than sending another prompt. Solo conversation discovery, selection, creation, deletion, cleanup passes and managed native-context discovery share the gateway UI turn. Stable native identities are verified on selection, sending, collection and scoped stopping; a legacy deletion title must still match its observed row and cannot fall back to a stale index. No change to the 20-tool MCP surface or the existing deletion/approval permissions is implied.
- Managed work prepares its requested mode and exact workspace in the gateway UI turn, then selects a native conversation and revalidates the actual model, path and queue admission before the durable send checkpoint. Only a deliberately requested and verified mode/workspace transition may transfer that turn to a new attachment. A queue timeout, missing native controls or failed probe is unknown, not readiness; it does not renew the observed queue timestamp or permit dispatch. A model-selection wait releases the UI between probes and observes only the selected model/connection, without silently selecting it again if another turn changes the context. Separate-window launch receipts do not establish the gateway's selected workspace. A pending launch retains the UI turn until native settlement; transient approval observations cannot prove readiness. Task status uses its committed snapshot during another UI turn. Standalone Agent collection and late cancellation act only with a stable native conversation binding, while legacy Workbench recovery keeps its original compatibility. These protections keep the existing queue deadlines, legacy workspace guard-only compatibility and authorization boundaries.
- Interaction decisions keep the original connection and mounted conversation from the before/after dialog observation through native dispatch and receipt. An abandoned request may not enter a queued decision turn; a late or uncertain native receipt is retained for recovery, not committed against a replacement. Legacy modal trust/allow/dismiss permissions still require their existing confirmation and exact non-command observation, and command approvals still require exact command/risk/reason. Native review decisions use a unique, enabled, unobscured control in the same verified gate; a failed observation or an enabled new-chat button is not disappearance. Automatic review writes its original decision receipt before the click, retains ambiguous outcomes across restart, and observes the exact bound conversation without silently repeating the decision. Explicit human review remains available under the existing controls. The original queue/deadline thresholds and MCP tool surface are unchanged.

- Live UAT checks a real Trae CN CDP endpoint with safe read-only gateway calls when available. It reports `SKIP` by default if CDP is not reachable; use `node scripts/live-uat.js --strict` when a real desktop instance is required. Add `--require-ready` to fail unless the logged-in Trae CN UI is automation-ready, and `--require-verified-adapter` to reject an unknown product version/platform. Add `--cleanup-queue-probes` to stop/delete accidental `wait for Trae queue` Solo chats and verify `matched: 0`; strict runs fail if those chats remain. Add `--delegate` only when sending a real prompt is acceptable. Use `traecn-mcp cleanup-queue --status --json` to inspect the singleton cleanup watcher without contacting TraeCN.
- `npm run proof:long-queue` prepares the remaining GLM-5.2 queue-drain proof without sending a prompt. It writes the marker, evidence log path, final JSON path, and readiness summary. Add `-- --execute --detach --allow-quota-spend` only for an explicitly approved quota-consuming proof run; the runner switches to GLM-5.2, submits an owned marker task, waits unattended, keeps queue-probe cleanup in the wait loop, and automatically stop/deletes accidental queue-probe Solo chats before submission. Execute mode requires consecutive clean dry-runs before submitting; tune it with `-- --cleanup-stabilize-checks <n> --cleanup-stabilize-delay-ms <ms> --cleanup-max-attempts <n>`. Re-running with the same marker resumes the existing task from the evidence log instead of submitting again; add `-- --force-new` only for an intentional new submission. Use `npm run proof:status`, CLI `traecn-mcp proof status`, or OpenClaw `traecn_long_queue_proof_status` for detached proof inspection; use `npm run proof:cancel -- --marker <id>`, CLI `traecn-mcp proof cancel`, or OpenClaw `traecn_long_queue_proof_cancel` for cancellation. These proof operations are intentionally not part of the frozen MCP v5 tool surface.
- `skills/traecn-mcp/scripts/setup-mcp.test.js` executes config rendering,
  server validation, stdout JSON, help, safe file creation, overwrite refusal,
  and missing-server behavior.

For a bounded local HTTP load measurement, run:

```sh
npm run bench:gateway -- 2000 --concurrency 8 --json
```

The benchmark starts a real loopback Gateway with the Mock driver, a local
CDP HTTP fixture, and disposable state directories. It validates every
response and reports successful requests, throughput, p50/p95/p99 latency,
sampled RSS/heap use, and event-loop delay. Repeat each workload in a fresh
process and compare the same request count and concurrency; these results
measure local HTTP behavior, not real TraeCN/model throughput. The existing
`startup_ms` and `status_req_avg_us` fields remain; startup now includes module
loading. Invalid counts, HTTP failures, incomplete responses and timeouts
fail the run. Large runs can hit the retained 10,000-request rate limit.

Executable non-quota release gate:

```sh
npm run verify
npm run test:mcp-conformance
npm run contract:audit -- --no-live
npm run proof:long-queue
npm run test:live
node scripts/live-uat.js --strict --require-ready --require-verified-adapter --cleanup-queue-probes
npm run audit:prod
npm run audit:all
```

`audit:prod` is the production dependency view. The release gate uses
`audit:all` and fails on high or critical advisories in either production or
development dependencies.

## Coding Standards

- Keep Node.js code in CommonJS to match the existing project.
- Use environment variables through `getEnvWithFallback` to preserve `TRAECN_*` and legacy `TRAE_*` compatibility.
- Use `parsePositiveInt` for numeric environment values so invalid config cannot become `NaN`.
- Keep the gateway local by default and add explicit tests for every public route change.
- Do not log raw tokens, authorization headers, passwords, secrets, credentials, or other sensitive values.

## Versioning And Releases

`package.json` is the canonical version source. For the normal compatible
release, run:

```sh
npm run version:patch
npm run check:versions
```

Use `npm run version:minor` or `npm run version:major` only when the release
meets the policy below. The version commands update `package.json` without
creating a Git tag, then copy the package version to `package-lock.json`, the
portable MCP Skill, and both OpenClaw plugin manifests, and regenerate the
complete project-local Skill copy. Do not hand-edit those copies during a
normal release.

The public MCP Skill source is `skills/traecn-mcp`. Its project-local
`.codex/skills/traecn-mcp` copy is generated as a complete package, including
UI metadata, references and helpers. Checks compare the filenames, contents
and executable bits. Launcher tests also exercise installation outside the
source checkout. After source changes, run
`npm run sync:skill-contracts` when MCP metadata changed, then
`npm run sync:local-skill`. `verify:static` checks both generated surfaces
without modifying them.

Until `1.0.0`, prefer the smallest meaningful increment:

- Patch (`0.4.0` → `0.4.1`): compatible fixes, additive non-breaking HTTP/API
  behavior, documentation, tests, and internal refactors. This does not permit
  adding MCP tools to the frozen v5 surface.
- Minor (`0.4.x` → `0.5.0`): an intentional compatibility milestone or a
  substantial new product surface that merits a distinct release line.
- Major: a deliberately breaking public API, MCP contract, persisted-data, or
  configuration change with migration notes.

Keep `CHANGELOG.md` under `Unreleased` during development. At release time,
move those entries under `## [X.Y.Z] - YYYY-MM-DD`; do not put commit-message
dumps or a hard-coded current version in usage guides.

For a public release, tag the verified commit, push the tag to GitHub, and
publish the canonical Skill directory to ClawHub with the same version and
source commit. Inspect the ClawHub version after publishing; a source version
alone is not evidence that a public package exists.

## Adding API Endpoints

1. Implement behavior in the owning handler or service under `src/http`; keep
   routing and lifecycle ownership in the gateway.
2. Add or update shared client behavior in `src/client/traecnapi-client.js`
   and the shared catalog in `src/client/command-set.js` when needed. OpenClaw's
   corresponding `lib` files are re-export shims; keep them thin and update
   adapter registration only when the integration needs the capability.
3. Update `src/http/openapi.js`.
4. Add unit, integration, or system coverage depending on behavior.
5. Update `README.md`, the relevant maintained guide under `docs/`, and `CHANGELOG.md` when user-visible behavior changes.

## DOM Selector Updates

Run:

```sh
npm run inspect:traecn
```

For maintained support, add selectors and capability declarations to the
matching versioned adapter under `src/trae-adapters`, with sanitized fixtures
and focused driver tests. Verify the target product/version rather than
silently broadening generic selectors or declaring an unknown version supported.

The `TRAECN_COMPOSER_SELECTORS`, `TRAECN_SEND_BUTTON_SELECTORS`,
`TRAECN_RESPONSE_SELECTORS`, `TRAECN_NEW_CHAT_SELECTORS`, and
`TRAECN_MODE_TAB_SELECTORS` environment overrides remain available for explicit
local diagnosis. An uncommitted `.env` override is not a shipped adapter fix.
Prefer specific selectors before generic fallbacks.

### Existing native request recovery (adopt-current)

The gateway is the sole owner of `/api/task/adopt-current`. Adoption is
**collection-only**, not delegation. The first active-queue snapshot already
contains `executing`, `submittedToTrae`, the observed conversation binding, and
an internal versioned adoption record. There is no intermediate unsent task.
A lost response, model failure, incomplete result, or recovered adoption
checkpoint does not authorize resending the optional `task` display label.
Explicitly requested follow-up work retains its existing review policy. The
prior no-resubmit compatibility bit is retained for snapshot readers that do
not understand the new binding; finish or cancel adopted tasks before
running an older gateway lacking exact adoption-context verification.

Adoption observes the active native context before and after the queue probe
under one UI turn. For the standalone Agent, the exact selected session and
latest submitted user-message body must both be verified; only a digest of
that body is retained as internal evidence. The collector rereads it and
requires the corresponding native finish receipt before publishing success.
`force=true` permits a confirmed pending turn without a queue banner, not a
failed observation, completed/interrupted turn, or ambiguous identity. An
existing active owner returns the original task ID; a pending acceptance
storage failure is reconfirmed on the same record, not replaced. Identical
prompt text repeated manually in the same native conversation does not imply
an independently identified turn: the adapter has no verified durable native
turn-ID field.

Older Workbench surfaces retain native-session or existing legacy row/current
composer compatibility. Where no stable native session is available, that
legacy adoption is limited to its originally observed live attachment and
cannot be switched/recovered by guessing a conversation after reconnect or
restart. Cancellation of such tracking does not stop an unknown native turn.
A new local submission targeting an actively adopted composer must wait (or
return `ADOPTED_TASK_ACTIVE`) until original collection/cancellation releases
it; independent stable native targets retain normal admission.

### Standalone Agent native submission receipts

A newly submitted standalone Agent task is accepted locally before native
work, but transport return alone is not native acknowledgement. The native
send transaction verifies a unique real composer, its selected conversation
or prepared empty draft, exact inserted user text, focus, and the enabled,
unobscured send control. It never erases an existing human draft or silently
keeps an unrelated file-review gate. The configured trusted CDP input action
is dispatched at most once; its 5-second/200-ms acknowledgement window requires
the actual latest native user-message body and exact selected session, not a
sidebar title, assistant echo, or cleared composer. A repeated identical
prompt needs additional observed mounted-turn evidence; the supported adapter
has no verified durable native turn-ID field, so ambiguous receipt is not
success and is never automatically resent.

Managed execution, legacy immediate Solo submission and synchronous delegate
persist the original receipt's session and prompt digest with the first
submitted checkpoint. The dispatch marker remains conservative if receipt or
storage is unconfirmed. Collection, cancellation, approval, review decisions,
and queue refresh reread that exact original turn; a later prompt in the same
session cannot inherit its action. A stable native finish receipt is required
for completion. Textual provider failures alone do not authorize resubmission
of a native acknowledged request; explicitly requested completion checks may
still schedule feedback after a verified completed result, clearing the old
attempt receipt before a new dispatch. Legacy Workbench behavior and old
snapshots without the new evidence retain their existing compatibility policy;
do not run an older gateway on active new receipt-bound work. The unchanged
MCP v5 surface uses the same task identity and pending-state semantics.

### Read-only task history and replay

The durable archive owns historical rows; the web console derives its recently
completed cards from the loaded archive plus exact live task observations. A
historical summary fills missing presentation fields only: it cannot overwrite
a live task's lifecycle, result or interaction. Refresh replaces the loaded
archive, while background completion marks an expanded archive as having newer
records instead of collapsing the user's pages.

Existing `GET /api/tasks/history?page=1&limit=20` clients retain offset pagination
and the stored status aliases. The console opts into keyset pagination with
`cursor=` on the first request and passes `pagination.nextCursor` on the next,
with the same filters. The opaque continuation identifies a creation position
(timestamp, full-precision monotonic key and task ID), not a storage lock or
authorization. It remains usable if the anchor row expires or the gateway
restarts; newer rows are read on refresh. The matching total is current, not a
frozen database count; a newly inserted older row can appear after the anchor.
Invalid or mismatched continuations return 400. Older gateways omit the cursor
field, in which case the console continues with the original page API.

List and replay expose the coarse persisted status as before, with a more
specific display-only outcome when the latest matching terminal step proves it
(e.g. queue timeout or review rejected). Read projections preserve measured
zero duration, distinguish unknown measurements and retain recorded text and
replay steps verbatim. The cursor and summary do not change the archive schema,
persistence, retention, execution status, or authorization.

### Gateway metrics and diagnostics

The metrics collector is an observer, never a task or transport owner.
Prometheus and JSON metrics use the same accepted finite numeric samples.
Durations are measured with a monotonic clock; uptime is refreshed on each
scrape rather than by a background timer. Histograms use sorted, unique finite
bucket bounds and a cumulative overflow bucket. The percentile helper returns a
bucket upper bound (including `Infinity` for overflow), never an average
substituted for an unobserved tail.

Gateway HTTP metrics record one outcome on response `finish`, or 499 if the
connection closes before finishing. Instrumentation does not change callbacks,
requested status, or error handling. It uses the matched route template;
existing dynamic session/task `:id` labels are preserved, while static routes
remain distinct. Requests without a matched template use the existing
unmatched label. Positive body-size samples measure bytes observed by the
request parser (or a fully read declared body) and bytes handed to the HTTP
response, not advertised unread lengths, suppressed HEAD/no-content bodies, or
a guarantee that the remote peer received the bytes. Zero measured latency is
valid; an unavailable or invalid measurement is not a zero sample.

Terminal task counters count newly committed, consistent terminal receipts in
this process, not a reconstruction from retained history. The read-only commit
observer cannot turn a pending event into a sample and never receives task
prompt/result text; recorded execution duration is sampled only when the
existing task result provides a finite nonnegative measurement. Startup does
not replay old archive entries, and shutdown detaches the observer. Metrics
reset clears observations while preserving current gauges; active batches
exclude retained terminal groups, and unsettled terminal task projections
remain active until their persistence is confirmed.

Both existing scrape endpoints retain their routes, authorization and rate
limits. JSON adds matching request/response-size and task-duration summaries
plus an explicit collection-enabled flag. The Advanced console displays
aggregate measured requests, errors, average latency, active tasks and batches,
terminal receipts and uptime, with unknown or disabled states identified
explicitly rather than inferred from an object field count.

### Diagnostic observations and preflight

Status, queue, dialog and readiness summaries distinguish an observed negative
from an unavailable, failed or contradictory observation. The Skill retains the
legacy fields for confirmed values and reports `observationConfirmed` plus
failure details when available. An unknown queue or dialog has a nullable
`queued`/`running`/`hasDialog` value; the protective queue placeholder blocks
admission without claiming an actual native queue. Missing legacy fields do not
become measured zeroes, ready controls, or a confirmed absence. The CLI's text
view labels unknown queue/dialog observations accordingly (JSON output remains
the received response). The Advanced console similarly separates unavailable
readiness from an observed false readiness and shows an in-progress restart.

The existing preflight route still owns the native UI turn. Its compact view
preserves observed controls, selected mode, bounded available dialog choices
and risk information, and counts active or unsettled local work separately
from retained completed batches. `observationsConfirmed` indicates whether all
diagnostic observations were confirmed. A positive `canDelegate` is advice,
not authorization: it additionally requires consistent ready/queue/dialog and
surface evidence and the dispatch recommendation. Legacy successful Skill
receipts without optional summaries remain readable, but missing evidence is
not upgraded to confirmed observations. These read-only projections neither
change actual admission/confirmation policy nor perform native actions.

### Editor diagnostic snapshots

The existing authenticated diagnostics driver keeps the same actions and
renderer sources. `readModelMarkers` returns at most `max` projected
Monaco markers (default 500); `readAll` returns at most `max` logical visible
Problems-panel rows, not marker descendants, resource headers, hidden rows or
editor decorations. Both retain the original `count` of returned items and
add `observedTotal`, `truncated`, and `scope` (`model-markers` or
`visible-panel`). A non-truncated visible-panel snapshot is still only a
snapshot of rendered rows, not proof that the whole workspace is clean;
collapsed/virtualized rows may not be represented. A zero cap returns no
items, while retaining the observation count. Invalid caps or unavailable
snapshots return `ok:false` rather than a successful empty diagnostic list.

`count` aggregates all severities of the existing Monaco array inside the
renderer (including `unknown` when present), not the previous 5000-item
sample. It retains the existing `total`, `error`, `warning`, `info` and
`hint` fields, without transferring marker messages or paths. Both list
views keep their 300 UTF-16-unit message limits at complete grapheme
boundaries; marker codes use the actual string or numeric value, including
zero, and do not include a structured code's link target. Existing file
and range fields remain intact.

`hover` reads the current cursor's word and line by default. Explicit
coordinates must both be positive one-based integers within the model;
the response uses Monaco's `lineNumber` and retains the explicit `line`
alias. None of these projections moves the cursor, opens additional files,
or changes action routing or gateway permissions.

### Extension inventory observations

The existing `readVisible` extension action reads logical, currently rendered
cards in the visible Extensions view. Decorative child nodes, hidden cards and
empty placeholders do not become extra entries. Names/identifiers, authors,
versions and the original 200 UTF-16-unit description budget are preserved;
description clipping stops at complete display graphemes. `count` remains the
number returned; `observedTotal`, `truncated` and `scope: "visible-extensions"`
describe the bounded renderer observation, not a complete installed inventory.
The default maximum is still 50, with zero a valid cap. An absent view or an
invalid snapshot is unavailable, not an observed empty list.

Install-state fields remain read-only. Exact visible positive/negative state
badges produce `installed: true/false` and `installationStatus:
"installed"/"not-installed"`. Missing or contradictory badge evidence produces
`installed: null` and `installationStatus: "unknown"`; a class containing the
substring "installed" alone is not evidence. The same bounded projection is
used by existing marketplace-result display, without changing its query
entry, connection, or action routing.

The optional, injected CLI inventory operation retains its existing invocation
and string `items` array. It recognizes reported extension identifiers with
optional version, removes blank lines/line terminators and repeated equivalent
identifier/version entries, and preserves first spelling/order and distinct
versions. A zero exit code with recognized inventory (including an empty list)
produces `complete:true`. A nonzero/signal exit or unrecognized output produces
`ok:false` and `complete:false`; any validated partial rows remain labeled
incomplete, with counts of unrecognized and duplicate lines (not raw diagnostic
text). An unavailable executor or malformed receipt cannot produce a successful
empty inventory. These display changes neither enable the optional executor
nor change installation, removal, enablement or authorization behavior.

### Batch status and progress presentation

The CLI's existing batch status read and post-submission observation share a
read-only batch receipt projection. The server's batch ID, lifecycle status
and original item IDs are unchanged. A complete list of unique item IDs must
agree with its reported total, done and failed counts. Optional legacy
cancelled, pending, outstanding and unconfirmed-stop counts can be derived from
the full list when absent; supplied counts must agree. A terminal group cannot
contain an unsettled item. Contradictory/malformed receipts are reported as
unavailable instead of displaying misleading completion.

The status view distinguishes executing slots (including a reserved or queued
child) from approvals/reviews and reports pending, cancelled, settled and
unconfirmed native stops separately. It retains the actual gateway state on
each item when available, labels confirmation-pending/recovery/cancellation
evidence, and distinguishes notification state from task execution. A group
reported `completed` means settled; only all-done, confirmed, consistent
receipts receive the successful Completed label. An unconfirmed item result
is labeled provisional. Short result text is not padded with an ellipsis;
long display snippets keep their 100-unit UTF-16 budget at grapheme boundaries,
zero priority is visible and structured error messages are rendered as text.

The submission-follow display counts done, failed and cancelled rows as
settled, and keeps confirmation-pending/recovery distinct from success. The
existing progress bar remains 30 units, with impossible or unavailable
measurements not converted to fake percentages. The existing polling interval,
gateway submission and cancellation actions, durable task logic and permissions
are unchanged; the CLI does not claim success from an invalid or unconfirmed
terminal receipt.

### Public discovery catalog snapshots

Static command, prompt, OpenAPI and MCP descriptors are module-owned catalog
data. Their nested definition objects and arrays are read-only, while callers
of list, discovery, prompt-profile and document APIs receive owned copies.
Editing one response in process cannot change another consumer's catalog or the
underlying tool definitions. A generated OpenAPI document still preserves the
existing aliases within that document, and the MCP wire schemas, names, order,
annotations and protocol cache metadata are unchanged.

The compact capability catalog keeps the existing HTTP `accepts` field as
JSON request-body property names and the existing `required` list. When the
published OpenAPI operation has a request body, `bodyRequired` distinguishes
whether the body itself is mandatory. Operations with inline parameters add a
`parameters` list of exact `name`, location (`in`) and `required` values,
including optional query and header parameters that are not body fields.
Operation-level entries override the corresponding inherited path-level
description; path metadata is not reported as another HTTP operation.
These are read-only discovery descriptions, not new routes, permissions or
confirmation rules; the full OpenAPI document remains the schema reference.

### Assistant result presentation and comparison

The legacy response collector observes two views of a response. The existing
compact comparison view retains its whitespace normalization and previous
control heuristics for stale/echo detection, review observation, polling,
retry/completion classification and legacy ownership checks. It must not be
used as a display transform. The presentation view preserves line breaks,
indentation and literal text in the observed result. A selected structured
finish-card or final markdown block is returned as captured, including role
words and status-like labels appearing in its content; standalone native
finish receipts and original trace evidence are unchanged.

Unstructured legacy transcript cleanup is conservative: explicit role/thought
envelopes and the known flat UI wrapper can be removed, but ordinary document
length, general mentions of tools or thoughts, later report headings and
quoted/fenced/indented examples do not prove a new final-report boundary.
Interruption, cancellation, timeout and pending-interaction paths carry the
presentation belonging to the same observed response, not the previous
comparison string or a later poll.

When presentation and comparison differ, the internal result stores the
legacy comparison string alongside the formatted `text`, including in the
active queue snapshot so a restart uses the same established decisions.
Existing records without that field retain their earlier interpretation.
User-facing result projections remove the internal comparison field (and
ordinary responses still do not include the full execution trace). An
explicit trace read returns the original stored trace. Historical read
projection recognizes the known complete workbench-only placeholders without
hiding an ordinary answer that quotes a welcome label; a separately captured
final summary is not compacted again. None of these presentation changes
grants a new native ownership or interaction receipt.

### Compact task previews

Task event summaries, message previews, delegate-result previews and Console
display excerpts use the same presentation-only text helpers. The existing
UTF-16 unit budgets (200/240/500 and the Console's existing title/diagnostic
limits) remain bounds, rather than becoming character counts that could
increase bytes unexpectedly. Prefixes stop before the next complete
grapheme. Human completion/review previews reserve room for a truncation
ellipsis; compact wire prefixes retain their existing no-suffix shape.
Malformed isolated UTF-16 surrogates are replaced only in the preview.
Modern runtimes use grapheme segmentation; the older-browser fallback keeps
code points and common combining, flag and joined emoji sequences intact.

Attention event summaries display the observed question or an explicit
missing-question indication, not an earlier partial result. Failed events
prefer their recorded error message; ordinary completion summaries retain
the existing result-first projection. Blank/non-text candidates do not mask a
usable next candidate. Formatting failure belongs to its own notification
channel and cannot interrupt delivery to an independently configured channel.
The full result, full webhook payload, action/confirmation rules, identity
fields, event IDs, ACK/cursor semantics and notification order are unchanged.

Existing event snapshots remain checksummed over the original stored data.
Reading an older already-malformed excerpt repairs its display copy without
rewriting the retained event or altering acknowledgements. New bounded
summaries use the same v2 event schema and checksum. The Console's existing
state asset includes the exact shared preview implementation; the asset
allowlist, CSP and routes are unchanged.
