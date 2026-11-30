#!/usr/bin/env python3
"""Validate npm run commands in executable Markdown code fences.

Historical evidence is intentionally excluded: exact retired commands are valid
provenance there. Current documentation fences, however, must name a script that
exists in the root manifest or every explicitly selected workspace manifest.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path


REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
NPM_RUN = re.compile(r"\bnpm(?:\.cmd)?\s+run\s+([A-Za-z0-9:_-]+)([^;&|]*)")
WORKSPACE = re.compile(r"(?:^|\s)(?:-w|--workspace)(?:=|\s+)([^\s]+)")
INTERNAL_DOC_COMMANDS = {"docs:check-links", "docs:check-commands"}
HISTORICAL_PREFIXES = (
    "doc/30-implementation/",
    "doc/history/",
    "doc/decisions/",
)
HISTORICAL_HEADER = re.compile(
    r"(?:状态|status)\s*[：:]\s*[^\n]*(?:historical|历史)",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class MissingCommand:
    source: Path
    line: int
    command: str
    workspace: str


def markdown_files() -> list[Path]:
    result = subprocess.run(
        [
            "git",
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
            "*.md",
        ],
        cwd=REPOSITORY_ROOT,
        check=True,
        capture_output=True,
    )
    return sorted(
        REPOSITORY_ROOT / relative.decode("utf-8", errors="surrogateescape")
        for relative in result.stdout.split(b"\0")
        if relative
    )


def load_manifests() -> tuple[set[str], dict[str, set[str]]]:
    root_manifest = json.loads((REPOSITORY_ROOT / "package.json").read_text(encoding="utf-8"))
    root_scripts = set(root_manifest.get("scripts", {}))
    workspace_scripts: dict[str, set[str]] = {}

    for pattern in root_manifest.get("workspaces", []):
        for manifest_path in REPOSITORY_ROOT.glob(f"{pattern}/package.json"):
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            name = manifest.get("name")
            if isinstance(name, str):
                workspace_scripts[name] = set(manifest.get("scripts", {}))

    return root_scripts, workspace_scripts


def is_historical(path: Path, text: str) -> bool:
    relative = path.relative_to(REPOSITORY_ROOT).as_posix()
    if relative.startswith(HISTORICAL_PREFIXES):
        return True
    header = "\n".join(text.splitlines()[:16])
    return bool(HISTORICAL_HEADER.search(header)) or header.startswith("# Historical-only:")


def fenced_commands(path: Path, text: str):
    in_fence = False
    marker = ""
    executable = False
    executable_languages = {"", "bash", "console", "powershell", "ps1", "sh", "shell", "text"}
    for line_number, line in enumerate(text.splitlines(), start=1):
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            current = stripped[:3]
            if not in_fence:
                in_fence = True
                marker = current
                language = stripped[3:].strip().lower().split(maxsplit=1)
                executable = (language[0] if language else "") in executable_languages
            elif current == marker:
                in_fence = False
                marker = ""
                executable = False
            continue
        if not in_fence or not executable:
            continue
        for match in NPM_RUN.finditer(line):
            yield line_number, match.group(1), match.group(2)


def main() -> int:
    root_scripts, workspace_scripts = load_manifests()
    missing: list[MissingCommand] = []
    checked = 0

    for source in markdown_files():
        text = source.read_text(encoding="utf-8")
        if is_historical(source, text):
            continue
        for line_number, command, arguments in fenced_commands(source, text):
            checked += 1
            if command in INTERNAL_DOC_COMMANDS:
                missing.append(MissingCommand(source, line_number, command, "<use docs:check>"))
                continue
            selected = [value.strip("'\"") for value in WORKSPACE.findall(arguments)]
            if not selected:
                if command not in root_scripts:
                    missing.append(MissingCommand(source, line_number, command, "<root>"))
                continue
            for workspace in selected:
                scripts = workspace_scripts.get(workspace)
                if scripts is None or command not in scripts:
                    missing.append(MissingCommand(source, line_number, command, workspace))

    if missing:
        print("Invalid documented npm commands:", file=sys.stderr)
        for item in missing:
            relative = item.source.relative_to(REPOSITORY_ROOT)
            print(
                f"- {relative}:{item.line}: npm run {item.command} "
                f"(workspace {item.workspace})",
                file=sys.stderr,
            )
        return 1

    print(f"Documented npm commands OK: {checked} executable command(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
