# TraeCN MCP Channel Ledger

Last checked: 2026-12-23 (Asia/Shanghai). Latest verified public GitHub Release & canonical Homebrew/Glama pin: `v0.7.1`. Current refactor mainline source version: `0.7.5` (unpublished source snapshot on `refactor/audit-20261220`).

Status meanings:

- `verified`: public surface inspected and its install/runtime path tested;
- `listed`: public discovery page is current, but the channel intentionally
  has no runnable install path;
- `preflight-failed`: the exact submission path was exercised but the external
  service did not accept it;
- `ready`: canonical payload is prepared but not yet published;
- `pending-review` or `pending-index`: an external site owns the next step;
- `blocked-external`: credentials, user confirmation, host state, or third-party
  availability is required;
- `stale`: a public page exists but does not describe the target release;
- `not-selected`: deliberately excluded from this product model.

No row below implies another row. In particular, a successful upload is not a
verified listing, and a directory scan is not a runtime test.

## Current 0.7.x repository and distribution surfaces (`Luckycat133/traecn-mcp`)

| Channel | Current public / source state | Evidence / boundary | Status |
| --- | --- | --- | --- |
| Public repository `main` | [`Luckycat133/traecn-mcp`](https://github.com/Luckycat133/traecn-mcp) `main` is at `0b022370b288a9e0324d2e2bee0faea1441d7353` | Consolidates GitHub Releases, canonical Homebrew tap formula, and Glama inspection recipe in one public repository | verified |
| Refactor mainline (`0.7.5`) | `package.json` version `0.7.5` on `refactor/audit-20261220` | Source-only refactor branch incorporating decomposed gateway/web-console modules, iterator-backed `src/http/task-lookup.js` short-circuit queue scans, and complete 4-file CLI packaging (`scripts/traecn-cli.js`, `traecn-cli-cleanup.js`, `traecn-cli-ops.js`, `traecn-cli-wait.js`) verified across npm tarball and MCPB bundle; no `v0.7.2`–`v0.7.5` GitHub Release tags, npm uploads, or formula bumps have been published | ready |
| Public GitHub Release (`v0.7.1`) | [`v0.7.1`](https://github.com/Luckycat133/traecn-mcp/releases/tag/v0.7.1) from source `42aa3c53daa9d4d4756e7ab4d5c3229d669c8067` ([release run 44979815913](https://github.com/Luckycat133/traecn-mcp/actions/runs/44979815913)) | Six public release assets verified against `distribution/homebrew/public-release.json`; server tarball SHA-256 is `c98e0e251487872604dc143464b3b647d94a44af5c30f4c5af0f5023650f7db8` | verified |
| Canonical in-repo Homebrew formula | [`Formula/traecnclaw.rb`](../Formula/traecnclaw.rb) updated in `fd3a497731d98f689d731873013703a2edd8894f` | Pins the verified `v0.7.1` GitHub Release tarball and exercises `brew test` 20-tool stdio discovery on macOS | verified |
| Glama inspection `Dockerfile` | [`Dockerfile`](../Dockerfile) aligned in `05872cba29984e97bb434580cbe007c158274468` | Pins the verified `v0.7.1` GitHub Release tarball and SHA-256 for Linux schema inspection only | ready |
| External registries (npm, Official MCP Registry, ClawHub, legacy `homebrew-tap`) | External registry publications remain at their historical `0.6.0` state recorded below until separately authorized and verified | Publishing `v0.7.1` on GitHub Releases does not imply npm, Registry, or legacy-tap updates | stale |

## Historical 0.6.0 external channel baseline (recorded 2026-08-25)

| Channel | Historical 0.6.0 public state | Target 0.6.0 state | Evidence / next exact step | Status |
| --- | --- | --- | --- | --- |
| Canonical source (0.6.0) | Immutable `v0.6.0` resolved to merge commit `40bcf7707ed9b0ff7938aea8e511d0b87d300705`; PR [#34](https://github.com/Luckycat133/TRAECNclaw/pull/34) merged | Keep the tagged source and generated release manifest immutable | Node 22 `test:release` passed from the exact clean merge result before tagging | verified |
| Local LaunchAgent gateway | `com.traecnclaw.gateway` loaded from the canonical checkout on `127.0.0.1:8788` | Keep the long-running local service aligned with the checked-out release | Confirmed final listener had PPID 1, then passed doctor and strict non-delegating live UAT | verified |
| Canonical GitHub Release (0.6.0) | Private [`v0.6.0`](https://github.com/Luckycat133/TRAECNclaw/releases/tag/v0.6.0) contained all six generated assets from tag `v0.6.0` | Preserve the verified immutable release | Release tarball SHA-256 `ae7c2a9170e4525bb2b0bab8f9009c8a19ce7b68ff298bbceccc9e6fbbeb9f33`; MCPB SHA-256 `437a8ff85c8ab377c709cf6446739809a0112ddf1731ea1b85dda1eb00480e00` | verified |
| Legacy public mirror (0.6.0) | Public [`v0.6.0`](https://github.com/Luckycat133/traecnclaw-mcp-skill/releases/tag/v0.6.0) resolved to mirror merge `2d7fc66dfc86cf6a0967b87d0e28f5be087ae308` | Superseded for 0.7.x by [`Luckycat133/traecn-mcp`](https://github.com/Luckycat133/traecn-mcp) | PR [#8](https://github.com/Luckycat133/traecnclaw-mcp-skill/pull/8) merged; public tarball SHA-256 matched canonical 0.6.0 Release | verified |
| Scoped npm | Public [`@luckycat133/traecnclaw@0.6.0`](https://www.npmjs.com/package/@luckycat133/traecnclaw/v/0.6.0) has integrity `sha512-4wCZmtskz5Cge/rF474OxsfAvTux1ln0Ry63V9JW3vLS8mcZMjivO69UZ4gHJ9rHy5rEJ9UeGzMrhdO4RC5DcA==` | Preserve scoped identity, Darwin restriction, exact `mcpName`, bins, and console assets | Registry-origin clean-prefix install passed CLI help, console assets, and exact 20-tool stdio discovery; 0.7.x npm publish not yet executed | verified |
| Historical npm | Unscoped `traecnclaw@0.3.1` is still `latest`; current account ownership is confirmed | Deprecation message points to `@luckycat133/traecnclaw`; never republish current code here | Exact deprecation request is blocked by npm's 2FA-or-bypass-token policy (`E403`) after the temporary publish token was revoked | blocked-external |
| MCPB artifact (0.6.0) | Public 0.6.0 MCPB SHA-256 is `437a8ff85c8ab377c709cf6446739809a0112ddf1731ea1b85dda1eb00480e00` | Preserve deterministic bundle generation (`v0.7.1` MCPB is published on `Luckycat133/traecn-mcp` Releases) | Official validation, deterministic rebuild, Release download comparison, and clean-room 20-tool discovery passed | verified |
| Claude Desktop MCPB host | Claude Desktop is installed but was logged out during verification | Exact bundle installed and 20 tools visible | Independent authenticated host check; not required for npm or core release | blocked-external |
| Smithery Local | [`xingmiao201081/traecnclaw-mcp`](https://smithery.ai/servers/xingmiao201081/traecnclaw-mcp) is published as `Local`; deployment `c8e5dbc8-6d19-4a96-a940-8354874c5373` is `SUCCESS` | Preserve local stdio semantics and verify Quick Start when Smithery repairs its keychain dependency | Quick Start failed at `keytar` with `setPassword is not a function` before a connection or tool list could be created | preflight-failed |
| Official MCP Registry | Active [`io.github.Luckycat133/traecnclaw@0.6.0`](https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.Luckycat133%2Ftraecnclaw) points to `@luckycat133/traecnclaw@0.6.0` over stdio | Keep the existing case-sensitive identity; 0.3.1 remains immutable historical data with `isLatest:false` | `mcp-publisher` 1.8.1 validation and publication passed for 0.6.0 | verified |
| PulseMCP | No verified current entry | Correct downstream entry | Wait for Official Registry ingestion, then inspect; do not duplicate early | pending-index |
| Legacy Homebrew tap (0.6.0) | [`Luckycat133/tap/traecnclaw`](https://github.com/Luckycat133/homebrew-tap) was pinned to 0.6.0 (`c168cbc` / `19b53bd`) | Canonical 0.7.x tap formula now lives in [`Luckycat133/traecn-mcp`](https://github.com/Luckycat133/traecn-mcp) at `Formula/traecnclaw.rb` (`v0.7.1`); do not edit legacy tap without explicit migration authorization | Historical 0.6.0 install and `brew test` passed on 2026-11-06 | stale |
| ClawHub | `traecnclaw-mcp` latest and all six tags were 0.6.0 (`2d7fc66`) | Preserve public provenance and CLEAN scanner results | Scan `w17ccxfxapp2vncexav4qpr84h8d22qf` reported static analysis clean and zero issues | verified |
| Skills CLI | Clean temporary project installed public Skill metadata version 0.6.0 for Codex | Current public install path is `Luckycat133/traecn-mcp` (`skills/traecn-mcp`) | `npx skills add` succeeded and installed expected Skill files | verified |
| skills.sh | [Detail page](https://www.skills.sh/luckycat133/traecnclaw-mcp-skill/traecnclaw-mcp) showed 0.6.0 mirror content | Keep source/install current and do not invent counts | Retain explicit macOS runtime boundary | stale |

## Directory and catalog channels

| Channel | Current public state | Next exact step | Status |
| --- | --- | --- | --- |
| Glama | [Existing listing](https://glama.ai/mcp/servers/Luckycat133/traecnclaw-mcp-skill) synced to 0.6.0 mirror (`2d7fc66`); in-repo `Dockerfile` in `Luckycat133/traecn-mcp` is aligned to `v0.7.1` (`05872cb`) | Sync Glama repository target to `Luckycat133/traecn-mcp` when authorized; keep schema-inspection-only boundary | listed |
| Glama Docker preflight | Private Build test `01a03357-3631-780a-96c7-f5bf7523886a` succeeded for 0.6.0 with exact 20-tool schema | Re-run private inspection build against `05872cb` (`v0.7.1` recipe) when syncing Glama | verified |
| MCP.Directory Skill | Submission sent; 2026-08-24 API inspection found no `traecn` match | Wait and inspect; reconcile if rejected, never duplicate | pending-review |
| MCP.Directory Server | Submission sent; 2026-08-24 API inspection found no `traecn` match | Wait and inspect the generated install path; reconcile if rejected | pending-review |
| AwesomeSkills.dev | Submission service returned `Network error. Please try again.` | Retry only after submission service recovers | preflight-failed |
| MCP Server Hub (`mcpserver.dev`) | [`TRAECNclaw MCP`](https://mcpserver.dev/s/traecnclaw-mcp_dflmqfc) listed with 0.6.0 metadata | Refresh repository URL and version after next external registry release | stale |
| mcp.so | Public issue [chatmcp/mcpso#3717](https://github.com/chatmcp/mcpso/issues/3717) open | Wait for directory maintainers rather than opening a duplicate | pending-review |
| mcpservers.org | [Existing page](https://mcpservers.org/servers/luckycat133/traecnclaw-mcp-skill) rendered 0.5.9 provenance; refresh requested | Wait for crawler and reconcile repository target | pending-review |
| Smithery legacy Skill page | Resolves to the Local/MCPB server listing | Keep published Local listing distinct from URL/cloud execution claims | listed |
| `punkpeye/awesome-mcp-servers` | PR [#10724](https://github.com/punkpeye/awesome-mcp-servers/pull/10724) open | Awaiting maintainer review on local-only exception | pending-review |
| GitHub MCP Registry | Not selected as an independent runtime | Use public repository and Official MCP Registry metadata only | not-selected |
| Smithery URL mode | No public Streamable HTTP product exists | Keep excluded; use Smithery Local/MCPB | not-selected |
| Glama hosted runtime | Unintended hosted `0.6.0` Release backed by 0.5.9 test `01a03353-5d23-7072-aec6-8338dd8b80db` | Removal requested from `support@glama.ai`; keep hosted Release absent | pending-review |
