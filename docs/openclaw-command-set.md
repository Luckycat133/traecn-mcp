# OpenClaw TraeCN Command Set

This document describes the production command surface exposed by
`integrations/openclaw-traecn-plugin`.

## Recommended Tools

Use these two tools first when integrating OpenClaw with TraeCN:

- `capabilities`: returns a compact agent-facing catalog of commands, HTTP
  endpoints, MCP surfaces, known models, settings sections, and token-saving
  call order.
- `preflight`: returns status, readiness, queue, dialog, and optional command
  confirmation state in one compact response.
- `traecn_command_set`: returns the supported preset commands and their required
  parameters.
- `traecn_command`: executes one preset command through the local TraeCN MCP
  gateway.

The command router keeps OpenClaw prompts stable while gateway routes evolve.
Prefer it over hard-coding HTTP paths in OpenClaw-side prompts or workflows.
For `delegate` and `delegate_async`, the router applies the structured layered
prompt mechanism by default. Pass `useLayeredPrompt: false` only when the caller
needs to send the raw task text unchanged.

## Core Commands

| Command | Purpose | Required params |
| --- | --- | --- |
| `capabilities` | Return compact agent capability catalog | none |
| `preflight` | Return compact live preflight state and optional command plan | none |
| `confirm_plan` | Build side-effect, risk, and preflight plan without operating TraeCN | `command` |
| `restart_trae_debug` | Confirmed restart of Trae CN with existing logged-in profile and CDP enabled | none |
| `status` | Check gateway and automation status | none |
| `readiness` | Check whether TraeCN UI automation targets are ready | none |
| `new_chat` | Create and switch to a new TraeCN chat | none |
| `delegate` | Send a task and wait for the final response | `task` |
| `delegate_async` | Submit an async task and manage polling externally | `task` |
| `task_status` | Query an async task | `taskId` |
| `cancel_task` | Cancel a queued async task | `taskId` |
| `switch_mode` | Switch between `solo` and `ide` modes | `mode` |
| `switch_model` | Switch the active model | `model` |
| `queue_status` | Check if the model is queued or busy | none |
| `open_project` | Open a project in TraeCN; use optional `newInstance: true` when TraeCN is already running | `projectPath` |
| `settings_read` | Read current or selected settings section | none |
| `settings_read_all` | Read all settings sections | none |
| `settings_set` | Change a setting by label | `label`, `value` |
| `settings_navigate` | Navigate to a settings section | `section` |
| `settings_back` | Return from settings to chat | none |
| `dialog_status` | Inspect pending dialogs | none |
| `approve_dialog` | Approve, deny, or auto-handle a dialog | none |
| `dismiss_dialog` | Dismiss the current dialog | none |
| `batch_submit` | Submit a group of tasks | `tasks` |
| `batch_status` | Check batch progress | `batchId` |
| `batch_cancel` | Cancel a batch | `batchId` |

## Examples

```json
{
  "command": "preflight",
  "params": {
    "command": "delegate_async",
    "params": {
      "task": "分析当前项目并提出三个可执行改进建议"
    }
  }
}
```

When `preflight.nextAction` is
`restart_traecn_with_debug_existing_profile`, first plan or call the confirmed
recovery command:

```json
{
  "command": "restart_trae_debug",
  "params": {
    "confirmationPhrase": "restart-trae-cn-with-debug-existing-profile"
  }
}
```

```json
{
  "command": "delegate",
  "params": {
    "task": "分析当前项目并提出三个可执行改进建议",
    "includeProcessText": false,
    "waitForQueue": true,
    "autoModelFallback": true,
    "modelProbeIntervalMs": 60000
  }
}
```

```json
{
  "command": "delegate_async",
  "params": {
    "task": "全面审查当前仓库并输出 findings-first 结果",
    "reviewRequired": true,
    "waitForQueue": true,
    "fallbackModels": ["GLM-5.2", "Kimi-K2.6", "DeepSeek-V4-Flash"]
  }
}
```

```json
{
  "command": "settings_set",
  "params": {
    "section": "模型",
    "label": "默认模型",
    "value": "GLM-5.2"
  }
}
```

```json
{
  "command": "batch_submit",
  "params": {
    "strategy": "sequential",
    "maxConcurrency": 1,
    "tasks": [
      { "task": "检查 README 是否过期" },
      { "task": "总结 src/http/gateway.js 的公开接口" }
    ]
  }
}
```

## Production Notes

- Start with `preflight` before sending tasks to a live TraeCN UI; fall back to
  `status` and `readiness` only when debugging a specific probe.
- Use `delegate_async` plus `wait_task` for long-running or queued work; use
  `task_status` only for one-off checks.
- Add `fallbackModels` or `autoModelFallback=true` when OpenClaw should let the
  gateway probe alternate models in the background instead of keeping the caller
  in a token-consuming wait loop.
- Use `dialog_status` before `approve_dialog` when OpenClaw needs to explain a
  pending confirmation to the user.
- Use `settings_navigate`, `settings_read`, and `settings_set` instead of the
  older unimplemented `/api/settings/action` path.
- Keep the gateway bound to `127.0.0.1` and configure
  `TRAECN_GATEWAY_TOKEN` when OpenClaw or browsers can reach the gateway.

### Legacy delegate and session ownership

The three legacy delegate aliases and the session-scoped delegate route use the
same gateway UI turn and durable task owner. A direct native send checkpoints
its task before touching the composer. The compatible 200 result includes its
task ID; after 180 seconds, a 202 receipt ends only the client's synchronous
observation, not the original native execution. Retry the same key or observe
that task ID, never send another prompt because an acknowledgement was lost.
Queue advice without a task ID does not accept work.

When a logical gateway session is specified, it must already exist. A path-bound session
inherits its project even when the request omits it; an explicit different
project or conflicting body session ID is rejected. Session transcripts keep
one accepted user message and one evolving authoritative result per task.
Logical sessions are gateway-local; accepted task identities and results remain
durable independently of the session map. Advanced driver operations share
the same UI turn, and a changed desktop connection cannot produce a confirmed
result for the original operation.

### Confirmation plans (v2)

`confirm_plan` and `preflight.commandPlan` return a versioned, deterministic
`confirmationId` for the complete JSON intent, including nested objects and
ordered arrays. This is an **intent correlation identifier**, not a secret,
authentication credential, one-time token, or proof that a human approved
an operation. Keep using the existing gateway token and approval policy.

Upgrade the gateway and MCP/command clients together. Older truncated IDs
are not accepted by v2 enforcement: a 409
`OPERATION_CONFIRMATION_REQUIRED` includes a fresh plan and migration
message. Review the exact current intent with the user again before using its
new ID. The client does not silently substitute local planning for a server's
validation or authorization error.

The existing operation-confirmation enforcement setting remains off by default.
With `TRAECN_ENFORCE_OPERATION_CONFIRMATION=1`, or an explicit
`requireConfirmation: true` / `forceConfirm: true`, the legacy settings and
dialog write endpoints enforce the matching plan. Classifying another command
as high risk is advisory and does not add a new authorization path. The
20-tool MCP surface and task-specific interaction authorization are unchanged.

- For confirmed `settings_set`, specify the exact `section`, `label`,
  `value`, `kind`, and `restoreChat` intent. Omitted kind means `auto`;
  for booleans, auto and toggle represent the same successful operation.
  Omitted `restoreChat` means false. The three MCP setting tools bind their
  exact control kind and chat-restoration behavior automatically. Settings
  operations serialize through one UI turn, confirm the selected native section
  and unique visible control, and verify the result against the same connection
  and section. A timed-out read-all is not allowed to navigate after its queue
  deadline. Duplicate visible labels/options are not writable choices.
  If `SETTINGS_RESTORE_FAILED` follows a write, inspect its `verified`,
  `value`, and `restoredChat` fields before deciding: the write can have
  succeeded even if returning to chat failed. Do not automatically repeat it.
  `SETTINGS_CONTEXT_CHANGED` means the original section or connection was
  lost; list/read the exact visible setting again before deciding on a write.
- For `approve_dialog` or `dismiss_dialog`, bind the intended action, answer,
  exact expected command, risk acknowledgement, audit reason, and any explicit
  `taskId` + `interactionRequestId` together. For tracked work, prefer the
  exact task checkpoint; a stale explicit scope never falls back to a generic
  visible dialog. Current-dialog actions without IDs remain legacy-scoped.
  A plan does not replace the existing command-risk and native checkpoint
  checks. Answer aliases must agree if more than one is supplied.
- For `restart_trae_debug`, the plan binds `projectPath`, existing profile,
  `quitTimeoutMs` (default 15000), `pollMs` (500), and post-launch
  `cdpWaitMs` (60000). The documented explicit restart phrase is still
  accepted alone; if both phrase and ID are supplied, both must agree.
  Omitted project means no additional configured project is opened. The
  explicit existing-profile restart does not inherit an isolated-profile
  default; conflicting user-data/profile/debug-port extra arguments are
  rejected before quitting TraeCN.

The HTTP body `confirmationId` and `X-TRAECN-Confirmation-Id` header may
carry the same ID; if both are present they must agree.

The direct OpenClaw settings tools accept the same confirmation options as
`traecn_command`. In the SDK, use `planOperation` or `preflight` on the
same skill instance, then pass the approved confirmation metadata as the
optional final argument to `setSetting(label, value, section, options)` or
`approveDialog(action, wait, options)`. A refused or stale operation returns
`ok: false` with the gateway error/code and its replacement plan, instead of
reporting a successful write.
