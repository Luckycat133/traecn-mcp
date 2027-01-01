#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Read-only SessionStart context; malformed or out-of-scope input fails open."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CONTEXT = '先读 AGENTS.md；保持 MCP Skill、Web 控制台、CLI 与本地网关职责清晰分离；distribution/public-mirror/ 与 Formula/ 等公开发布模板禁止混入本机私有路径、账号或本地路由配置。'


def in_project(raw) -> bool:
    if not isinstance(raw, str) or not raw or not Path(raw).is_absolute():
        return False
    current = Path(raw).resolve(strict=True)
    if not current.is_dir() or (current != ROOT and ROOT not in current.parents):
        return False
    while current != ROOT:
        if any((current / marker).exists() for marker in ('.git', 'AGENTS.md', 'AGENTS.override.md', '.codex/config.toml', '.codex/hooks.json')):
            return False
        current = current.parent
    return True


def main() -> None:
    result = {}
    try:
        raw = sys.stdin.buffer.read(65537)
        if len(raw) <= 65536:
            data = json.loads(raw)
            if (
                isinstance(data, dict)
                and data.get("hook_event_name") == "SessionStart"
                and data.get("source") in ("startup", "resume", "compact", "clear")
                and in_project(data.get("cwd"))
                and in_project(str(Path.cwd()))
            ):
                result = {
                    "hookSpecificOutput": {
                        "hookEventName": "SessionStart",
                        "additionalContext": CONTEXT,
                    }
                }
    except (ValueError, TypeError, OSError, RuntimeError):
        pass
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    main()
