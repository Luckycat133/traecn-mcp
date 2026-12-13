# Curated Project Skill Routing

Load only the Skill whose trigger matches the task. Project instructions and the user's current request take priority. IDE-specific links resolve to one maintained project source.

| Skill | Use here for |
| --- | --- |
| `traecn-mcp-development` | Repository maintenance, naming migration, MCP contracts, recovery, workspace protection and evidence |
| `traecn-mcp` | Runtime operation for TraeCN MCP (canonical runtime skill synced from `skills/traecn-mcp`) |
| `github-actions` | Release and verification workflow work |
| `mcp-builder` (global) | General MCP protocol and server design via global skill (`~/.gemini/config/skills/mcp-builder`) |
| `playwright-best-practices` | Browser automation patterns |
| `architecture-patterns` | Opt-in integration-heavy structural work |
| Distribution | [Distribution guide](../docs/DISTRIBUTION.md) for registries, listings and release evidence |


Maintain .codex/skills/traecn-mcp-development only. Verify .agents and .claude links. Keep project implementation knowledge local and preserve unrelated skills. Runtime identity changes require coordinated source, mirror and package migration. github-release was a local alias, not a shipped dependency.
