---
title: "The new stack: Coolify, GitOps, and five apps on a fresh VPS"
description: "I deleted the old lab and rebuilt it around a GitOps pipeline: a fresh Azure VM, Coolify 4.7.13 pulling five apps from a private repo, Traefik with HTTP/3, CrowdSec on the edge, and the sharp edges I hit along the way."
date: 2026-12-28
tags: [coolify, gitops, docker, traefik, selfhosting, homelab]
---

On 10 November I deleted my old VPS. For six weeks there was no lab — then,
over 24–28 December, I built a new one from scratch: one Azure VM running
**Coolify 4.7.13**, five self-hosted apps deployed from a private Git repo,
**Traefik v3.8** terminating TLS, and **CrowdSec 1.8.3** watching every
request on its way in.

This post is the map of the whole thing: what runs, where the configuration
lives, which permissions I gave away, and every sharp edge I hit. The security
layer and the TLS switch each get their own deep-dive (linked at the end).

> **Replicate this if:** you run (or want to run) a handful of containers on a
> small VPS and you're tired of hand-editing compose files on the server. You
> don't need Azure or Coolify specifically — the ideas (Git as the blueprint,
> proxy labels, named volumes, strict watch paths) carry over to any deploy
> tool. If you're brand new, start with
> [the mental model](/posts/2026-08-29-start-here-the-homelab-mental-model).

## The shape of the new lab

```text
             Cloudflare DNS (DNS-only) — debsec.top + *.app.debsec.top
                                    |
                      TCP 80/443 + UDP 443 (HTTP/3)
                                    |
                      Coolify's Traefik v3.8 proxy
                        ├─ Let's Encrypt (TLS-ALPN-01), HTTP/2 + HTTP/3
                        ├─ crowdsec@file — bouncer plugin + AppSec WAF
                        └─ Docker network → five app containers
                                    |
                      Coolify 4.7.13 — deploy.debsec.top
                        ├─ Postgres 15, Redis 7, Sentinel
                        ├─ pulls Codeberg repo → /configs/<stack>/compose.yaml
                        └─ injects Traefik routers, TLS, redirects

Host (Azure VM, Debian 13): Docker CE 29.10.2, CrowdSec 1.8.3 systemd engine,
nftables firewall bouncer. NSG: TCP 80/443, UDP 443 (QUIC), UDP 51820
(NetBird), ICMPv6, and IPv6-only SSH (key-only). Nothing else.
```

## The box

- **Azure for Students VM** (`Standard_B2als_v2`): 2 vCPU, ~3.9 GiB RAM,
  30 GB StandardSSD, plus a 4 GiB swapfile. Debian 13 (trixie), kernel 6.12.
  South Central India. It's a student-credit box, not a production platform —
  the whole stack has to fit inside ~1.6 GiB of free RAM at idle, which is
  why memory math shows up later in this post.
- **Docker CE 29.10.2** + **Compose v5.8.1** from Docker's Debian repo.
- **DNS**: Cloudflare hosts the `debsec.top` zone, but every record is
  **DNS-only** (grey cloud). `deploy.debsec.top` points at Coolify; the
  wildcard `*.app.debsec.top` points at the same VM for apps. That flat
  scheme is deliberate: Cloudflare's free Universal SSL only covers one level
  (`x.app.example.com` gets no edge cert), and DNS-only means Traefik and
  CrowdSec see the real client IP. The Cloudflare IP ranges are still in
  Traefik's and CrowdSec's trusted-forwarded-header lists in case I ever
  switch a hostname to proxied.
- **NSG** (`debnerd-nsg`): inbound allow-list is TCP 80/443, UDP 443 (for
  HTTP/3), ICMPv6, UDP 51820 (NetBird's WireGuard), and one IPv6-only TCP/22
  rule for SSH. **No IPv4 SSH at all.** `sshd` is key-only:
  `passwordauthentication no`, root login `without-password` (keys only), and
  sudo still wants a password. I opened the IPv6 SSH rule when I turned
  NetBird off on my laptop; the private mesh is still running on the server
  side.
- CrowdSec's LAPI (`8095`) and AppSec listener (`7422`) bind the host, but
  the NSG keeps both off the public internet. More on that in the
  [CrowdSec post](/posts/2026-12-28-crowdsec-appsec-waf-in-front-of-coolify).

## Coolify as the control plane

The old stack was a hand-maintained Caddy + Pangolin + systemd arrangement.
I wrote a post defending plain Caddy once — the argument was about **proxy
configuration**. This time the thing I wanted handled was **deployment**:
five apps with env vars, domains, Traefik labels, certificates, health
checks, and updates. Doing that with a bash script and a Makefile is how you
get a snowflake server.

Coolify 4.7.13 sits at `https://deploy.debsec.top` and manages seven
containers of its own:

| container | image | what it does |
|---|---|---|
| `coolify` | `coollabsio/coolify:4.7.13` | the control plane (Laravel 12) |
| `coolify-db` | `postgres:15-alpine` | Coolify's own database |
| `coolify-redis` | `redis:7-alpine` | queues/cache |
| `coolify-sentinel` | `coollabsio/sentinel:1.1.10` | traffic/monitoring sidecar |
| `coolify-proxy` | `traefik:v3.8` | the actual edge proxy |
| `coolify-proxy-logrotate` | `alpine:3.24` | log rotation sidecar |
| `coolify-proxy-error-pages` | `busybox:musl` | error pages sidecar |

Some honest settings I landed on (via MCP/UI, not by editing files):

- **Registration disabled**, REST API disabled (`/api/v1` returns 401), MCP
  server enabled, passkey login enabled, dashboard forced to HTTPS. One team
  token exists, with root ability — treat it like a root shell, because it is.
- **Proxy configuration is database state.** The Traefik command line
  (CrowdSec plugin v1.8.5, JSON access log, HTTP/3, TLS-ALPN-01, trusted
  ranges) is persisted in Coolify's DB and edited through the UI/API/MCP
  (`manage_proxy set_configuration`), never by hand-editing the generated
  `docker-compose.yml`. There's a "Reset proxy configuration" button in the
  UI that regenerates the default HTTP-01 setup and **drops every custom
  flag** — I don't touch it. See the
  [TLS-ALPN post](/posts/2026-12-28-traefik-tls-alpn-01-and-cert-reissue).
- **Auto-update is on** (stable channel, 00:42 IST, backup before update).
  Convenient; also another reason to keep backups and verify after updates.
- **Image vulnerability scanning is off**, and most images are `:latest`.
  That's on the fix list.

## The GitOps model

The public truth of the lab is a private Codeberg repository,
`D3B-0x0/homelab`. Every app lives in `configs/<stack>/compose.yaml`, and
the README explains the architecture and rules.

Each Coolify application is set up the same way:

| setting | value |
|---|---|
| project / environment | `Homelab-gitops` / `self-hosted-apps` |
| build pack | `dockercompose` |
| repository | `git@codeberg.org:D3B-0x0/homelab.git`, branch `main`, read-only deploy key |
| base directory | `/configs/<stack>` |
| compose location | `/compose.yaml` |
| networking | connect to the Coolify predefined Docker network |
| domain | `docker_compose_domains`, keyed by the Compose service name |
| watch paths | `configs/<stack>/**` |

Push to `main`, the Codeberg (Gitea-compatible) webhook fires, Coolify clones
that commit, and only the stacks whose watch paths matched get redeployed.
A docs-only README commit earlier queued exactly nothing, which is how it
should be.

### Compose conventions that actually matter

1. **`expose:`, never host `ports:`.** Traefik reaches containers over the
   shared Docker network. No service publishes a host port; there's nothing
   to firewall on the host, and no port collisions. Coolify injects the
   Traefik router, TLS resolver, and HTTP→HTTPS redirect labels for the
   service mapped in `docker_compose_domains`.
2. **The service name is the contract.** The Compose service name must match
   the key in `docker_compose_domains` (e.g. `searxng` →
   `https://search.app.debsec.top`).
3. **Carry the CrowdSec label yourself.** Coolify does *not* inject
   `coolify.traefik.middlewares=crowdsec@file`. Every app service has it in
   its compose file. Miss it and the app is on the internet unprotected by
   the WAF. (You can see the resulting middleware chain on the routers:
   `gzip-no-media,crowdsec@file`.)
4. **Named volumes, not relative bind mounts.** Coolify checks each
   deployment out into a fresh `/artifacts/<deployment-uuid>` directory, so
   `./data:/data` becomes a new empty directory per deploy. Every persistent
   path is a named volume declared in compose.
5. **Bake config into the image, not Coolify file volumes.** Coolify's
   inline `content:` file volumes have historically kept the old stored
   content across redeploys. SearXNG is therefore a thin Dockerfile over an
   upstream image that `COPY`s the repo's `settings.yml`, `limiter.toml`,
   and `favicons.toml` into `/etc/searxng/` — a settings change is a commit.
6. **Watch-path globs need the slash.** Coolify turns `**` into the regex
   `.*`. My first paths were `configs/<stack>**`; `configs/pocket**` for
   Pocket-ID would also match a sibling named `pocket-something`. All five
   were tightened to `configs/<stack>/**` — verified no redeploy was
   triggered by the change itself.

The deploy loop:

```bash
cd ~/Documents/homelab
git pull --ff-only origin main
# edit configs/<stack>/...
git diff --check
git add configs/<stack>/
git commit -m "<stack>: describe the change"
git push origin main
```

Then verify like a human: container healthy, HTTPS from outside, HTTP→HTTPS
redirect, page title/assets load, and a `GET /.env` gets a CrowdSec 403 (not
a 404 from the app).

## The five apps

| app | URL | how it runs | notes |
|---|---|---|---|
| SearXNG | `search.app.debsec.top` | custom image build + Valkey 9 cache | Granian on `8080`; settings baked in from repo |
| Excalidraw | `draw.app.debsec.top` | `excalidraw/excalidraw:latest` | prebuilt official image; nginx on `80`; no server-side state |
| IT-Tools | `tools.app.debsec.top` | `sharevb/it-tools:latest` | nginx-unprivileged fork listens on `8080`, **not** 80 |
| Pocket-ID | `auth.app.debsec.top` | `ghcr.io/pocket-id/pocket-id:latest` | passkey OIDC provider; read-only rootfs, caps dropped, signups disabled |
| Stirling-PDF | `pdf.app.debsec.top` | `docker.stirlingpdf.com/stirlingtools/stirling-pdf:latest` | login enabled; initial admin creds injected from Coolify env; `mem_limit: 4g` |

A few details worth keeping:

- **SearXNG** is the only custom build. The `searxng` service depends on a
  healthy `valkey` (`valkey/valkey:9-alpine`) and exposes `8080`. The
  upstream fork image is `ghcr.io/privau/searxng:latest`; my Dockerfile only
  adds the three config files. Datacenter IPs still get rate-limited by some
  engines (Google direct may 403, Brave may throttle) — that's an upstream
  reality, not a proxy bug. See the
  [old datacenter-IP post](/posts/2026-08-01-fixing-crowdsec-and-searxng-on-a-datacenter-ip).
- **Excalidraw**'s old registry (`docker.excalidraw.com`) is dead; upstream's
  compose builds from source, but the published Docker Hub image is
  `excalidraw/excalidraw:latest`, which is what I use.
- **IT-Tools**' `sharevb` fork is an nginx-unprivileged image, so it listens
  on `8080`. The comment in the compose file says so; future me will say
  "why doesn't the healthcheck pass?" otherwise.
- **Pocket-ID** is the passkey identity provider: `read_only: true`,
  `tmpfs: /tmp`, `cap_drop: ALL`, `no-new-privileges`, `ALLOW_USER_SIGNUPS=disabled`,
  `TRUST_PROXY` limited to private ranges, `ENCRYPTION_KEY` injected by
  Coolify env (never in Git), two named volumes (`data`, `cache`), admin
  setup completed.
- **Stirling-PDF** is the heavyweight: six named volumes (`configs`, `logs`,
  `customFiles`, `pipeline`, `storage`, `tessdata`), login enabled,
  `mem_limit: 4g`. After a reboot it takes about two minutes to report
  healthy, with a transient 503 in between. That's normal for it now.

Memory at idle, for context: total ~3.9 GiB, ~2.2 GiB used. Stirling ~860 MiB,
Coolify ~580 MiB, SearXNG ~180 MiB; everything else is tens of MiB. It fits
— but just.

## Security in one paragraph

Every app router carries `crowdsec@file`. A host-level **CrowdSec 1.8.3**
engine reads the Traefik JSON access log, has a **nftables firewall bouncer**
dropping IPs at the kernel, and the **Traefik bouncer plugin v1.8.5** (stream
mode, 30s refresh) that handles bans, Turnstile CAPTCHA, and the **AppSec
WAF** in-band. AppSec is fail-closed with a 2 MiB body limit. The dashboard
(`deploy.debsec.top`) intentionally carries **no** CrowdSec middleware — it
is the recovery path if the WAF ever locks traffic out. Full details, config
and gotchas in
[CrowdSec AppSec WAF in front of Coolify](/posts/2026-12-28-crowdsec-appsec-waf-in-front-of-coolify).

## TLS: TLS-ALPN-01, and a full reissue

Traefik serves Let's Encrypt certs for all six hostnames (dashboard + five
apps), HTTP/2 and HTTP/3 (QUIC on UDP/443, `alt-svc: h3=":443"`), and 301s
HTTP→HTTPS. During the build I switched the ACME challenge from HTTP-01 to
**TLS-ALPN-01** via Coolify's proxy configuration and then forced a clean
reissue of all six certs by clearing the certificate entries from
`acme.json` (keeping the ACME account) while the proxy was stopped. New certs
came back in ~20 seconds, valid until 2027-03-28. The procedure and the
"don't press Reset proxy configuration" warning are in
[Switching Traefik to TLS-ALPN-01](/posts/2026-12-28-traefik-tls-alpn-01-and-cert-reissue).

## The incident: Stirling-PDF's default login

This is the part of the rebuild I'm least proud of, and the one worth
writing down.

Stirling-PDF ships with a default login (`admin` / `stirling`) and its
login is enabled. I deployed it first without pre-seeding the initial admin
credentials. Within that window, **two external IPs logged in successfully**
through `POST /api/v1/auth/login`. The Traefik access log showed only `GET`
requests from them afterwards — no file uploads, no settings writes that I
could find — but "only reads" is not a defence.

What I did, in the same hour:

1. Banned both IPs in CrowdSec for 24h (`cscli decisions add -i <ip> -d 24h -R "..."`;
   note `-r` is `--range`, `-R` is `--reason`).
2. Removed the container **and all six Stirling volumes** — a credential
   change on a state directory someone else has touched is not enough; start
   clean.
3. Redeployed commit `4d5adc9`, which sets
   `SECURITY_INITIALLOGIN_USERNAME` / `SECURITY_INITIALLOGIN_PASSWORD` from
   Coolify env vars before first start.
4. Verified the old default login returns 401, the new password returns 200,
   and `app-config.setupCompleted` is true (server logs "first-run setup is
   not needed").

The lesson is blunt: **anything that bootstraps with a default admin
credential must be given its real credentials before it is reachable from
the internet.** Scanners find default logins in minutes. It's also why the
other apps that have no auth at all are candidates for a login wall — see
[the forward-auth idea](/posts/2026-12-28-stack-idea-sso-forward-auth).

## Backups, cleanup, and what I haven't fixed yet

The honest operational picture from an audit read-only pass through
Coolify's DB/API:

- **Backblaze B2** is configured as Coolify S3 storage. One scheduled volume
  backup runs daily at 00:00 IST: the `pocket-id-data` volume, kept local
  (7) and uploaded to B2 (7). First run succeeded (~2.9 MB tar). That's the
  only off-site backup right now.
- **Coolify DB backup** also runs daily, local-only (`save_s3=false`, 5
  copies, ~2.6 MB each). `coolify-db` container is healthy even though
  Coolify's own status row calls it `unhealthy`.
- **Not backed up:** Stirling's six volumes, Valkey's cache. `restic` is not
  configured. There is no uptime monitoring at all.
- **A real hazard in Coolify's Docker cleanup:** `force_docker_cleanup=true`,
  `delete_unused_volumes=true`, `delete_unused_networks=true`, cron
  `0 0 * * *`. In 4.7.13 that runs `docker volume prune -af` (no label
  filter) plus `docker network prune -f`. The 00:00 run on 28 December
  succeeded (disk 55% → 44%) and volume backups at the same time were fine —
  but only because every volume was attached to a running container. Any
  detached volume at midnight is deleted. First fix candidate: set
  `delete_unused_volumes=false`.
- **Notifications are all off.** Instance SMTP is configured (port 587,
  STARTTLS, credentials stored) but the recipient list is empty and every
  team notification channel is disabled — nothing would tell me about a
  failed backup or deploy. On the list.
- Other audit notes: `wildcard_domain` is set to `https://app.debsec.top`, so
  new Coolify resources without an explicit FQDN get random subdomains;
  the Cloudflare DNS integration has `automatic_dns=true` / `proxied_dns=true`
  on all five hostnames while managing 0 records (risk of it creating proxied
  records if ever triggered — manual DNS-only is the source of truth);
  two unused git credentials (GitHub App key, an old SSH key) still exist
  and should be removed; IT-Tools' `docker_compose_domains` JSON is missing
  `"redirect":"both"` (cosmetic — the HTTP router still 301s).

## Reboot drills

A server that survives a reboot is the cheapest integration test:

- **27 Dec, 12:09 IST** — all 7 Coolify containers back, `crowdsec`,
  `crowdsec-firewall-bouncer`, `docker`, `netbird` active and enabled,
  dashboard 200 over IPv4 and IPv6, CAPTCHA render test and firewall
  ban/unban test passed after boot.
- **28 Dec, 13:35 IST** (after AppSec was wired) — SSH back in ~40 seconds;
  all 13 containers recovered; Stirling was 503 for ~2 min then 200; all five
  apps + dashboard 200; `GET /.env` still 403 via AppSec; `7422`/`8095`
  listening, unauthenticated 401, public `7422` times out via NSG; 11
  collections, 3 AppSec configs, 233 rules, AppSec RSS ~160–200 MB, no
  warnings.
- One gotcha from the reboot: `coolify-proxy` gets a **new ephemeral Docker
  IP**, so CrowdSec auto-created a child bouncer row `traefik-bouncer@<ip>`
  while the parent kept the old address. Harmless (the plugin still polls),
  but I cleaned it by deleting the parent and re-adding the same name with
  the same existing key. Covered in the CrowdSec post. **Never hardcode a
  container IP** in config.

## What I learned

- **GitOps is only real when the repo is the source of truth.** If a
  change has to be clicked in a UI to work, it's documentation, not
  infrastructure. The proxy flags are the deliberate exception: Coolify owns
  them in its DB, so I change them through Coolify and treat the DB as
  runtime state.
- **Check the deploy pipeline's blast radius before you trust it.** Watch-path
  globs, `docker volume prune -af`, "reset proxy configuration" — all of
  these can erase or revert work silently if you haven't read the code path.
- **Defaults are dangerous.** A default admin credential is a public
  invitation. Set first-boot credentials via env before the app is ever
  reachable.
- **Named volumes or it didn't happen.** Coolify's per-deployment artifact
  directories punish relative bind mounts.
- **A backup is a file you can restore from, not a schedule page.** One
  backed-up volume out of eight is not "backups".
- **Reboot tests reveal what "healthy" really means** (Stirling's two-minute
  warm-up, proxy IP churn, autostart units).

## Next

- Fix the Coolify cleanup hazard (`delete_unused_volumes=false`), then
  extend backups: Stirling volumes, Coolify DB to B2, restic, and a test
  restore.
- Turn notifications on (recipients + at least backup-failure and
  deploy-failure), pin image tags, enable image scanning, remove unused git
  credentials, review the Cloudflare DNS automation setting.
- Try the [forward-auth SSO idea](/posts/2026-12-28-stack-idea-sso-forward-auth)
  with Pocket-ID and oauth2-proxy, starting with one low-stakes app.
- Add uptime monitoring — right now nothing watches the box from outside.
