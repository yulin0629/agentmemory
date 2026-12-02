#!/bin/sh
# systemd Type=forking launcher for agentmemory 0.9.31+ (Worker Compose).
# The CLI starts the iii compose daemon detached, waits until REST is ready,
# then exits 0. systemd tracks the daemon through the PID file written here,
# so Restart=on-failure and store-check's SubState=running keep working.
# Usage: start-compose.sh <release>/dist/cli.mjs [CLI flags, e.g. --port N]
# (--instance N moves the engine state into the data dir; not supported here.)
set -eu
CLI="$1"
shift
STATE="$HOME/.agentmemory/engine-state.json"
PIDFILE="$HOME/.agentmemory/compose.pid"
rm -f "$PIDFILE"
/usr/bin/node "$CLI" "$@"
/usr/bin/node -e '
const fs = require("fs");
const [state, pidfile] = process.argv.slice(1);
const s = JSON.parse(fs.readFileSync(state, "utf8"));
if (s.kind !== "compose" || !Number.isSafeInteger(s.composePid)) {
  console.error(`engine state is not a compose daemon: kind=${s.kind} composePid=${s.composePid}`);
  process.exit(1);
}
fs.writeFileSync(`${pidfile}.tmp`, `${s.composePid}\n`);
fs.renameSync(`${pidfile}.tmp`, pidfile);
' "$STATE" "$PIDFILE"
