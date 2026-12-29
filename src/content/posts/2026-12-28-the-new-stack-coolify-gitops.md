---
title: "The new stack: Coolify, GitOps, and five apps on a fresh VPS"
description: "How I rebuilt my homelab around a GitOps pipeline: Coolify as the control plane, a private repo as the source of truth, Traefik at the edge, and the operating lessons that came with it."
date: 2026-12-28
tags: [coolify, gitops, docker, traefik, selfhosting, homelab]
cover: "/images/posts/2026-12-28-the-new-stack-coolify-gitops.svg"
coverAlt: "Illustration of a Git repository folder deploying packages into stacked app containers"
---

I rebuilt my lab around one rule: **if a change is not in the repo, it is not
real infrastructure.** A small control plane turns the repo into running
containers, a reverse proxy terminates TLS and routes traffic, and a security
layer watches requests on the way in.

This post is the map of that approach: the pieces, why they fit together, and
the sharp edges I hit. It is deliberately a general guide rather than a
copy-paste of my server — enough to reproduce the pattern on your own VPS and
look up the current details in each project's docs.

> **Replicate this if:** you run a handful of containers on a small VPS and
> you're tired of hand-editing compose files over SSH. You don't need Azure or
> Coolify specifically — the ideas (Git as the blueprint, proxy labels, named
> volumes, strict watch paths) carry over to other deploy tools. If you're
> brand new, start with
> [the mental model](/posts/2026-08-29-start-here-the-homelab-mental-model).

## The shape of it

```text
             DNS (DNS-only, no CDN proxy)
                          |
              reverse proxy on 80/443 + HTTP/3
                ├─ TLS certificates
                ├─ security middleware (CrowdSec)
                └─ Docker network → five app containers
                          |
             Coolify — deploys from a private Git repo
                ├─ control plane + its own database/cache
                ├─ pulls the repo, renders compose + proxy routes
                └─ one stack at a time, via push-to-deploy
                          |
             Host — security engine + firewall bouncer
```

Everything runs on one small VM — a couple of vCPUs and around 4 GB of RAM.
That size is the main design constraint: the whole stack has to fit with room
to spare, and swap is a safety net, not a memory tier. Heavy platforms that
want their own database and a gigabyte of idle RAM are out.

## The VPS and network

- **Expose only what the proxy needs.** Public ingress is web traffic only.
  Admin access is key-only SSH, with password login disabled; a private mesh
  is optional if you don't want SSH on the public internet at all.
- **Keep DNS records DNS-only while the origin handles certificates.** A CDN
  proxy in front hides the real client IP from your proxy and your security
  layer, and it can break some ACME challenges. I use a dashboard hostname
  plus flat app hostnames one level under a wildcard. One level matters:
  free Universal SSL/ACME setups generally don't cover a wildcard nested two
  levels deep.
- **Decide where the real client IP comes from.** If you ever put a CDN in
  front, you need to trust its forwarded headers and nothing else. That
  distinction becomes a security footgun later with CrowdSec — more on that
  in the [CrowdSec post](/posts/2026-12-28-crowdsec-appsec-waf-in-front-of-coolify).
- **Add a swapfile if your provider doesn't.** It buys you recovery from a
  memory spike; it doesn't make a 2 GB box suitable for a 4 GB workload.

## The control plane

I use Coolify to manage the apps and the reverse proxy. The things I care
about, in order:

- **One dashboard behind HTTPS, with registration disabled.** Treat API and
  MCP tokens like root shells, because that is what they are. One token,
  stored in a password manager or secret store.
- **The proxy is managed, not hand-written.** Coolify renders its proxy
  configuration from database state. Edit settings through the UI/API,
  not by editing the generated compose file — your changes will be
  overwritten the next time it renders.
- **"Reset proxy configuration" is a trap.** That button regenerates the
  default setup and drops custom flags (the CrowdSec plugin, custom ACME
  options, access-log settings). If you need a change, edit the
  configuration and restart the proxy instead.
- **Updates happen somewhere you should be watching.** Auto-updates are
  convenient, but a control plane that owns your edge deserves a backup and
  a quick post-update check. Enable notifications for failed deploys and
  failed backups before you need them — the defaults are often silent.

## The GitOps model

Each app lives in a private repo under its own directory, with a compose
file and any config it needs. The control plane points at the repo, branch,
and base directory, then receives a webhook when you push. Only stacks whose
watch paths matched get redeployed, so a README edit doesn't restart
everything.

Compose conventions that made the difference:

1. **`expose`, never host `ports`.** The proxy reaches containers over a
   shared Docker network. Nothing publishes a host port, so there is less to
   firewall and no port collisions.
2. **Named volumes, not relative bind mounts.** Deploy checkouts happen in
   fresh per-deployment directories, so `./data:/data` becomes a new empty
   directory every time. Declare persistent data as named volumes.
3. **Bake configuration into the image.** If an app's settings live in the
   repo, build a thin image that copies them in. Ad-hoc inline file volumes
   can keep old content across redeploys.
4. **The service name is part of the contract.** It must match the domain
   mapping the control plane uses to inject proxy labels.
5. **Carry your security label yourself.** The platform does not inject
   your CrowdSec middleware onto app routers. Every app compose file needs
   that label; miss it and the service is public without the WAF.
6. **Make watch paths strict.** A glob like `configs/app**` can also match
   a sibling directory; use the slash form (`configs/app/**`) and verify a
   docs-only commit triggers nothing.
7. **Secrets belong in the platform's environment store, not Git.** Keep
   names stable so swapping a value doesn't require touching compose.

The deploy loop is intentionally boring: pull, edit, `git diff --check`,
commit, push, then verify the way a human would — container healthy, HTTPS
from outside, redirect works, page renders, and a known-bad probe is blocked
by the WAF.

## The apps

Five small services: a search frontend (the only custom image build, with a
cache alongside it), a whiteboard, a utilities collection, a PDF toolbox, and
a passkey identity provider. All sit behind the same proxy and share its
security middleware.

What matters at this size:

- **Only one or two apps are heavy.** The PDF tool gets a memory limit and
  takes a couple of minutes to report healthy after a reboot; that's normal.
  Everything else is tens of megabytes.
- **Health checks and startup order are not cosmetic.** A container being
  "up" is not the same as the app answering. Test a full reboot early.
- **Don't run a database you don't need.** The identity provider and the
  control plane have their own storage; the other apps are stateless or use
  named volumes.

## The lesson I learned the hard way: defaults

I deployed one app before pre-seeding its first-run admin credentials. It
shipped with a well-known default login and login enabled. Within the window
before I fixed it, external scanners had already logged in. The access log
showed only reads afterwards — no uploads or settings writes — but "only
reads" is not a defence.

Same-hour fix: **ban the source IPs at the edge, remove the container and all
its volumes, redeploy with initial credentials injected from environment
variables before first start, and verify the old default returns 401 and the
new password works.** A credential change on a state directory someone else
has touched is not enough; start clean.

The rule is blunt: **anything that bootstraps with a default admin
credential must receive its real credentials before it is reachable from the
internet.** Scanners find default logins in minutes. That is also why apps
with no authentication at all are candidates for a login wall — see
[the forward-auth idea](/posts/2026-12-28-stack-idea-sso-forward-auth).

## Operations: backups, cleanup, reboots

- **Back up per volume, then test a restore.** The control plane's own DB
  backup is not a disaster-recovery plan. I currently send one app volume to
  object storage; the rest is still a gap. A schedule page is not a backup.
- **Check the auto-cleanup settings.** Docker cleanup features can prune
  "unused" volumes and networks on a schedule. If your platform runs
  `docker volume prune`, any volume not attached to a running container at
  midnight is gone. Turn off volume pruning or make sure every volume is
  attached.
- **Run a reboot drill.** It is the cheapest integration test: services come
  back, units restart, health checks turn green, and you learn which apps
  need warm-up time.
- **Never hardcode container IPs.** Containers get a new address on
  recreate; use service names or the host gateway alias. This bites hardest
  when a bouncer or sidecar tracks the proxy's IP — covered in the CrowdSec
  post.
- **Pin images and enable scanning when you can.** `:latest` plus auto-updates
  is convenient; it is also how you get surprised.

## Next

The security layer and the TLS switch each have their own writeups:
[CrowdSec AppSec WAF in front of Coolify](/posts/2026-12-28-crowdsec-appsec-waf-in-front-of-coolify),
[Switching Traefik to TLS-ALPN-01](/posts/2026-12-28-traefik-tls-alpn-01-and-cert-reissue),
and the [forward-auth SSO idea](/posts/2026-12-28-stack-idea-sso-forward-auth).

On the list: fix the cleanup hazard, extend backups and test a restore,
enable notifications, pin images, add image scanning, and add uptime
monitoring — right now nothing watches the box from outside.
