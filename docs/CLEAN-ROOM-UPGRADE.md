# TraeCN MCP clean-room upgrade evidence

`npm run test:clean-room` verifies the fresh npm and Agent Skill install, then
replaces an installed `v0.7.0` npm artifact with the candidate package in the
same disposable npm prefix. It rebuilds the old artifact from the pinned Git
commit and verifies both archives against their SHA-256 digests.

The old installation starts a local mock gateway. Its generated host config
points to a symlinked launcher, and its stores use the existing `TRAE_*`
aliases. The fixture discards the initial MCP reply, observes the durable
completion through the task event stream, and acknowledges that stream's
cursor.

After stopping the old process, the fixture copies its valid queue snapshot
to `.bak` and leaves a truncated primary and temporary snapshot. The new
installed gateway uses the normal queue recovery path against that disposable
state. The fixture exposes only a local CDP endpoint and disables automatic
desktop launch, recovery, and check-in. The runtime quarantines the damaged
primary, restores a valid schema 3 snapshot, and removes the interrupted
temporary file. A separate unselected state directory keeps its original bytes.

On the upgrade and another full restart, the original host config and symlink
still load all 20 tools. `tasks/get` returns the original task ID, creation
time, and terminal outcome. Replaying the original MCP request returns the
same ID with no new task events, and the acknowledged cursor survives. The
test compares text and structured results and treats omitted optional false
flags as false, matching the persisted history representation. Each gateway
is stopped and its fixture port is checked before starting another process.

## Local run on 2026-11-15

macOS 27.2.1 and Node.js 26.13.1. The development Skill was read at
`6dbff59d4c226f87d6625578557a16c3ae85c33d`.

| Artifact | Source revision | Version | SHA-256 |
| --- | --- | --- | --- |
| Rebuilt `v0.7.0` tag | `5e3bdc69fc3cee30332add2d6a045b1cbf14d58f` | `0.7.0` | `30cce7dafc73f44dbdf8fed94f92a5fa1ace2ed548dcc47937a35fcf09fdac2a` |
| Candidate with local changes | `6d4f1cf0d10c4eb0665052308a8bfe35ab0f0597` | `0.7.0` | `fbda8778c7dc7d1249812b5372dcb6483fff21f289c60676115f9af38b9f4c33` |

- `NPM_CONFIG_CACHE=<disposable-public-cache> NPM_CONFIG_OFFLINE=true npm run test:clean-room` passed.
- `npm run verify:static` passed. `npm run test:cli` passed 52 checks, and `npm run test:mcp-stdio-smoke` discovered 20 tools.
- `node src/http/task-restart-retry.test.js` passed 36 source-level recovery checks.

The artifact test covers same-version forward recovery from the pinned tag.
Active queue, cancellation, interaction, review, and workflow recovery have
source-level evidence and still need their own artifact-level scenarios.
Cross-version downgrade, launchd, live TraeCN, and published-channel installs
remain outside this run's evidence.
