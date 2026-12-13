# Repository Guidelines

## Project Structure & Product Surfaces

traecn-mcp is a Node.js 22 CommonJS local runtime for controlling TraeCN on macOS. `src/config` owns runtime configuration, `src/cdp` owns CDP/DOM drivers, `src/http` owns the gateway and task lifecycle, `src/mcp` owns stdio protocol behavior, `src/shared` owns durable stores/utilities, and `src/skill` exposes the JavaScript compatibility API. OpenClaw is under `integrations/openclaw-traecn-plugin`; distribution templates live in `distribution/`.

MCP is the primary Agent interface, the web console is the human interface, and CLI is for setup, operations and scripts. They share the same gateway. Do not create a second task lifecycle in a client or expand platforms without actual test evidence.

Do not commit local output such as `audit-logs`, `demo-output`, `logs`, `.env`, `dist`, or `node_modules`.

## Skills
Use [maintainer guidance](.codex/skills/traecn-mcp-development/SKILL.md) and only the matching reference for development, audit, naming, recovery, workspace protection or distribution. Verify .agents and .claude links. Never ship this maintainer skill. Runtime [skills/traecn-mcp](skills/traecn-mcp/SKILL.md) and .codex/skills/traecn-mcp must match. Verify actual paths before changing both and the package together.

## Compatibility and Task Rules

- Preserve MCP contract v5 and its exact 20 ordered `traecn_*` tools. No wait, poll, proof, recovery or generic command tools.
- Preserve schemas, result parity, protocol negotiation, terminal replay and task identity.
- Distinguish accepted HTTP request identity from native UI submission. An uncertain post-send crash requires reconciliation, not a blind retry.
- Distinguish in-process locks, file-writer locks, short UI mutexes and long-lived runtime/workspace ownership.
- A task waiting in Trae's native queue still owns its execution context. Route all context mutation through the same application guard.
- Keep cancellation/persistence checkpoints and follow-up parent completion markers already implemented.
- Project renaming must not silently replace package IDs, installed bins, environment variables, service labels or state directories. Preserve or explicitly migrate compatibility aliases.

## Evidence
Follow [verification](docs/agent-verification.md). Reconcile local and remote revisions and credit supplied results. For docs check names, links and symlinks. Runtime changes start with a failing regression and owner tests. Add integration and repository checks for lifecycle/protocol changes and clean installation for releases. Separate mock, schema, readiness, real generation, observed queue and recovery evidence.

## Distribution
Public source is Luckycat133/traecn-mcp. Reconcile channels individually, preserve historical IDs and releases, avoid duplicate listings. Align README, llms.txt, setup, installed commands and actual paths. No marketing in task results or invented installs, model identity or queue outcomes.

## Coding Style & Change Evidence

Use CommonJS, `'use strict';`, two-space indentation and descriptive kebab-case filenames. Tests use Node `assert` and the existing runner. Prefer injected stores, clocks, drivers and process hooks for fault tests.

Preserve unrelated work. Characterize responses, persisted fields, events and native ownership before moving lifecycle logic. Delete migrated duplicate paths after callers switch. Report actual changes, actual validation, supplied evidence and outstanding findings separately.

## Configuration

Use canonical runtime-schema environment names and existing redaction helpers. Never commit credentials, raw profiles or unrelated private task contents. A documentation audit does not authorize paid model tasks, native cancellation, workspace changes or publication.
