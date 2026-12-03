# Tenant instances: one private agentmemory per person on one host

`am-tenant` runs a separate agentmemory instance for each person. Memories are private to that person. There is no sharing between tenants.

Nothing under `src/` changes. A tenant is an ordinary instance of the same release, started with its own Linux account, port, data directory and API secret.

## Operator usage

Run as the operator account on the host. Privileged steps use `sudo`.

```sh
am-tenant add alice        # create the tenant, start it, print its URL and credential
am-tenant list             # name, slot, port, state, memory, disk, sessions
am-tenant invite alice     # print the URL and credential again
am-tenant check            # verify every tenant; exit 3 on any problem
am-tenant apply            # converge the host to tenants.json (safe to repeat)
am-tenant remove alice     # stop it, move its data aside, retire the name (repeat it to finish an interrupted remove)
am-tenant backup           # archive and upload every tenant (stops each one briefly)
am-tenant release <dir>    # install a new release for tenants and restart them one by one
am-tenant tunnel-init <domain>   # once: create the tenants' Cloudflare Tunnel
```

First install on a host: `deploy/tenants/am-tenant release <release-dir> --iii <iii binary> --state-worker <state> --http-worker <http>`, write `/etc/agentmemory-tenants/tenant.env`, then `am-tenant tunnel-init <domain>`.

After every deploy of the operator's own instance, run `am-tenant release <release-dir>` so tenants run the same release. Pass `--iii`, `--state-worker` and `--http-worker` when the release pins new versions.

## Tenants on another machine

Use this when the tenants run on a machine that must hold no fleet credentials. `am-tenant-remote` is installed on the fleet host as `am-tenant`, so every operator command above is still typed on the fleet host. It reaches the tenant host through the command prefix `TENANT_HOST_SH` in `~/.config/agentmemory/tenant-host.env` (for example `ssh user@mac limactl shell --workdir / vm`).

| Need | How it is met |
| --- | --- |
| Cloudflare token for `add`, `remove`, `apply`, `tunnel-init` | Read on the fleet host and handed over through stdin for that run. It is not stored on the tenant host. |
| `release <dir>` | Ships the release directory, any `--iii`/`--state-worker`/`--http-worker` binaries and the tool from the fleet host's copy of this directory. To update only the tool, run it again with the current release directory. |
| `notify` | On the tenant host the operator's `~/.local/bin/notify` is `notify-outbox`, which only records calls. `am-tenant-remote-check.timer` (every 10 minutes) runs `check` there and passes the last state of each key to the real `notify`. |
| Host or network down | The same timer reports `am-tenant-host` when the tenant host does not answer, and `am-tenant-public-<name>` when a tenant does not answer on its public hostname. |
| Backups | `config.json` on the tenant host sets `"backup_remote": "/var/backups/am-tenants"`. `am-tenant-remote-backup.timer` fetches the archives of the last two days, uploads them to `oci:agentmemory-backup/tenants/<name>/` and deletes that tenant's uploads older than 30 days. |
| LLM pool | Tenants may only open loopback connections, so `llm-forward.Caddyfile` forwards `127.0.0.1:18662` to the pool's public address. |

Tenant host setup: Ubuntu with systemd; packages `nodejs` 22 (at `/usr/bin/node`), `nftables`, `caddy`, `rclone`; `cloudflared` at `/usr/local/bin`; an operator account with passwordless `sudo`; `notify-outbox` as its `~/.local/bin/notify`; `/var/backups/am-tenants` owned by it (mode 700); `/etc/agentmemory-tenants/` with `config.json`, `tunnel.json`, `tenants.json` and `tenant.env`. Then run `release` from the fleet host.

Fleet host setup: copy this directory to `/opt/agentmemory/tenants`, link `/usr/local/bin/am-tenant` to `am-tenant-remote` there, and install the four `am-tenant-remote-*` units with `@OPERATOR@` and `@OPERATOR_HOME@` filled in. Only one host may run the tunnel: stop `agentmemory-tenants-tunnel.service` on the old host before `apply` on the new one.

Nothing reports a problem while the fleet host itself is down.

Verified on 2026-12-03 with a Lima VM (Ubuntu 24.04, arm64) on a Mac: `add` with DNS, the checks in "How it works" between two tenants, capture, compression and `memory_save`/`memory_smart_search` from the Claude Code plugin, a VM stop and start, `backup` through to the bucket, relayed notices for a stopped tenant, and an unreachable host. Not verified: a power loss or macOS restart of the Mac.

## Claim page (GitHub sign-in)

A member of one GitHub organization opens the page, signs in with GitHub and sees their URL and secret. The first visit creates the tenant; a later visit shows the same credential. The operator does not run `add` or hand out secrets.

- `am-claim` (`am-claim.service`, account `am-claim`) serves the page on loopback. It asks GitHub for no permissions and learns only the visitor's id and login. It holds the OAuth client secret and a cookie key. The one thing it can do on the host is write `<id> <login>` to `/run/am-claim/worker.sock`.
- Behind the socket, `am-tenant-remote claim-stdin` runs as the operator (`am-claim-worker@.service`). It asks GitHub again whether that id has that login and is a member of the organization. Then it prints the invite of the tenant with that `github_id`, or creates a tenant named after the login (lower case; `gh<id>` when the login is not a valid or free name).
- `am-tenant-remote-members.timer` (daily) reports through `notify` every claimed tenant whose owner is no longer in the organization. It removes nothing: run `am-tenant remove <name>`. Until then that person can still use their tenant.

Setup on the fleet host:

1. Create a GitHub OAuth app owned by the organization, with callback `<public URL>/callback`.
2. Create the account `am-claim` and write `/etc/am-claim/env` (root:am-claim, mode 640): `AM_CLAIM_CLIENT_ID`, `AM_CLAIM_CLIENT_SECRET`, `AM_CLAIM_COOKIE_KEY` (random), `AM_CLAIM_PUBLIC_URL`, `AM_CLAIM_ORG_LABEL`.
3. Add `TENANT_GITHUB_ORG` and `TENANT_GITHUB_TOKEN_CMD` (prints a token that can list the members) to `~/.config/agentmemory/tenant-host.env`.
4. Install `am-claim.service`, `am-claim-worker.socket`, `am-claim-worker@.service` and the two `am-tenant-remote-members` units with `@OPERATOR@` and `@OPERATOR_HOME@` filled in.
5. Publish `127.0.0.1:8793` at the public URL. Here that is its own tunnel, `am-claim-tunnel.service`, with its files in `/etc/am-claim/`.

Verified on 2026-12-03 with a stand-in for GitHub's sign-in endpoints and the real GitHub API for the membership checks: a non-member and an id that does not match the login are refused, a member's first visit creates the tenant and later visits show the same credential, a wrong `state`, a rejected code and an altered session cookie do not sign anyone in. Not verified: a sign-in through GitHub itself.

## What a teammate does

They get two values, from the claim page or from the operator's `am-tenant add`: a URL (`https://am-<name>.<domain>`) and a secret.

Claude Code:

```text
/plugin marketplace add yulin0629/agentmemory
/plugin install agentmemory@agentmemory
```

Claude Code then asks for two settings (later: `/plugin configure agentmemory@agentmemory`). Enter the URL as "agentmemory server URL" and the secret as "agentmemory server secret", and restart Claude Code. They do not install or run a server.

To check: ask Claude to save a fact with `memory_save`, then in a new session ask for it back. On the host, `am-tenant list` shows their session count rising.

Other agents: export `AGENTMEMORY_URL` and `AGENTMEMORY_SECRET` and run `agentmemory connect <agent>` (see the main README).

Verified on 2026-12-02 with Claude Code 2.1.334 in an empty home directory: install from the marketplace, the two settings, prompt and tool capture, `memory_save` and `memory_smart_search` in a later session all reached the tenant, and nothing reached a local server. Not verified: Codex and other agents against a tenant.

## How it works

The registry `/etc/agentmemory-tenants/tenants.json` holds a name and a slot (1-16) per tenant, and the owner's GitHub user id when the tenant was claimed through the claim page. Everything else is derived in `layout()`:

| Item | Value |
| --- | --- |
| REST port | `3111 + 100 * slot`; streams, viewer, metrics and engine ports follow from it as in the CLI |
| Linux account | `am-<name>`, home `/var/lib/agentmemory-tenants/<name>` (mode 700) |
| Data | `<home>/.agentmemory/data`, the upstream file store |
| Unit | `agentmemory-tenant@<name>.service`, `MemoryMax=1500M` |
| Hostname | `am-<name>.<domain>`, only paths under `/agentmemory/` |
| Credential | the instance's own generated API secret (`<home>/.agentmemory/secret`) |

Isolation between tenants does not depend on any per-request check:

- Each tenant is a separate process with its own store and search index. No request carries a tenant id.
- Each instance has its own bearer secret (upstream auth). Tenant instances never set `AGENTMEMORY_AUTH=none`.
- A generated nftables rule per tenant account rejects new loopback TCP connections to any port except the tenant's own, DNS and the LLM pool. Without it a tenant process could reach other loopback services, including the operator's instance, which accepts unauthenticated loopback requests. The tenant unit `Requires=` the firewall unit.
- The tenant unit allows loopback traffic only (`IPAddressDeny=any`, `IPAddressAllow=localhost`), so a tenant process cannot reach containers, the tailnet, the cloud metadata service or the internet. The LLM pool is on loopback. A setting that needs an external API (for example a cloud embedding provider) will not work until this is widened.
- Tenants use their own Cloudflare Tunnel. The host's main tunnel and its config are not touched.
- `apply` refuses to run when the registry is unreadable, when a tenant unit is running that the registry does not name, or when `tenant.env` sets `AGENTMEMORY_AUTH`, `AGENTMEMORY_SECRET`, a data or env path, or an `III_*` key.

The operator can read every tenant's data. Tenants must trust the operator.

Shared, read-only for tenants: `/opt/agentmemory` (release, iii engine, state and http workers). Settings for all tenants: `/etc/agentmemory-tenants/tenant.env`, copied to each tenant by `apply`; a change restarts the tenants.

`check` (timer, every 10 minutes) reports through `notify` when a tenant is down, accepts a wrong credential, shows far fewer sessions than its high-water mark (an empty store was opened), nears its memory limit, exceeds 3 GB of data, or has no firewall rule loaded. `backup` (timer, daily) uploads to `oci:agentmemory-backup/tenants/<name>/` and deletes that tenant's archives older than 30 days. Archives of a removed tenant stay until deleted by hand. Archives are not encrypted and contain the tenant's `.env` and secret.

Restore: stop the unit, extract the archive into `/var/lib/agentmemory-tenants`, start the unit.

## Limits

- At most 16 tenants. `add` refuses when less than 4 GB of memory would remain free after reserving 1.5 GB for the new tenant. An empty instance used about 130 MB; the operator's instance with about 300k records uses 2.3 GB, so memory grows with data.
- A tenant over its memory limit is killed and restarted; `check` reports it when it is near the limit.
- Tenant search is BM25 only. No embedding key is shared with tenants.
- A retired name cannot be used again, so an old client cannot deliver into a new tenant with the same hostname.
- The remote MCP endpoint (`/mcp`, used by claude.ai and ChatGPT connectors) is not exposed for tenants. The plugin's MCP bridge under `/agentmemory/mcp/` is.

## Design record

Problem: the data layer has no user dimension (`src/state/schema.ts`: about 70 global scopes; BM25 and vectors live in the worker heap), and the fork must stay mergeable with upstream.

Decision: one instance per tenant, derived from a registry. Two candidates were drawn (Claude: registry-driven instances with upstream bearer auth; GPT via Codex: sandboxed instances behind a custom gateway) and judged blind by GPT and Gemini. The judges split; Gemini, whose family wrote neither, chose the registry design as the base. Grafted from the other candidate: a Linux account per tenant with a loopback firewall, a separate tunnel for tenants, a file store per tenant in place of a shared Kvrocks, never reusing names, and admission by measured free memory.

Rejected:

- A tenant id inside one process: every scope, index and background job becomes a place to leak, and every upstream merge conflicts.
- A gateway that allow-lists operations: it must mirror upstream routes by hand, and it adds a second place that checks the bearer.
- Starting tenants without LLM features: the owner wants the shared pool used from the start.

Tradeoffs accepted:

- Memory per tenant, in exchange for no data-layer change.
- One restart per tenant on each release, in exchange for one shared release directory.
- One hostname per tenant, in exchange for no gateway process.
