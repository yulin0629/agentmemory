#!/usr/bin/python3
"""Oracle session summaries: ChatGPT subscription pool, then Claude Code subscription."""
import http.client
import json
import os
from pathlib import Path
import sys
import tempfile
import urllib.request
import xml.etree.ElementTree as ET

HOME = Path.home()
CONFIG = HOME / ".config/agentmemory"
MODEL = "gpt-6.1-terra"


def terra(system, prompt):
    key = (CONFIG / "summary-codex-key").read_text().strip()
    request = urllib.request.Request(
        "http://127.0.0.1:18662/v1/chat/completions",
        data=json.dumps({
            "model": MODEL, "reasoning_effort": "low", "service_tier": "default",
            "max_tokens": 4096, "stream": False,
            "messages": [{"role": "developer", "content": system}, {"role": "user", "content": prompt}],
        }).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + key},
    )
    # Leave time in the session deadline for the fallback.
    with urllib.request.urlopen(request, timeout=38) as response:
        result = json.load(response)
    if result["model"] != MODEL:
        raise ValueError("unexpected model")
    choice = result["choices"][0]
    text = choice["message"]["content"].strip()
    summary = ET.fromstring(text)
    if choice["finish_reason"] != "stop" or summary.tag != "summary" or not summary.findtext("title") or not summary.findtext("narrative"):
        raise ValueError("incomplete summary")
    return text


def haiku(system, prompt):
    token = (CONFIG / "summary-claude-token").read_text().strip()
    if not token.startswith("sk-ant-oat01-"):
        raise ValueError("Claude subscription token required")
    work = CONFIG / "summary-claude"
    work.mkdir(mode=0o700, exist_ok=True)
    os.chdir(work)
    env = {
        "HOME": str(HOME), "PATH": "/usr/bin:/bin", "AGENTMEMORY_SDK_CHILD": "1",
        "CLAUDE_CONFIG_DIR": str(work), "CLAUDE_CODE_OAUTH_TOKEN": token,
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    }
    cli = str(HOME / ".local/bin/claude")
    args = [
        cli, "-p", "--setting-sources", "", "--settings", '{"disableAllHooks":true}',
        "--strict-mcp-config", "--tools", "", "--disable-slash-commands", "--no-session-persistence",
        "--model", "claude-haiku-5-5", "--effort", "xhigh", "--system-prompt", system,
    ]
    # exec keeps the worker deadline attached to the inference process.
    with tempfile.TemporaryFile() as payload:
        payload.write(prompt.encode())
        payload.seek(0)
        os.dup2(payload.fileno(), 0)
        os.execve(cli, args, env)


def main():
    job = json.load(sys.stdin)
    system, prompt = job["system"], job["prompt"]
    try:
        text = terra(system, prompt)
    except (http.client.HTTPException, OSError, ValueError, KeyError, IndexError, TypeError, ET.ParseError, AttributeError):
        haiku(system, prompt)
    else:
        print(text)


if __name__ == "__main__":
    main()
