---
title: "CrowdSec AppSec: a WAF in front of Coolify"
description: "The full CrowdSec setup on my Coolify box: log-based scenarios from Traefik's JSON access log, an nftables firewall bouncer, Turnstile CAPTCHAs, and the AppSec WAF inspecting request bodies in-band — plus the fail-closed trade-offs and gotchas."
date: 2026-12-28
tags: [crowdsec, waf, traefik, coolify, security, selfhosting]
---

> **Replicate this if:** you already run apps behind Traefik (Coolify does
> this for you) and you want CrowdSec's decisions, kernel-level bans,
> CAPTCHA challenges and an in-band WAF without putting a CDN in front of
> every hostname. You need root/SSH on the host, and you should set up a
> recovery path before turning on fail-closed AppSec. This builds on
> [the new stack post](/posts/2026-12-28-the-new-stack-coolify-gitops) and
> supersedes the Caddy-based [CrowdSec + plain Caddy](/posts/2026-08-09-crowdsec-and-caddy-proxy-manager)
> setup — same CrowdSec ideas, new plumbing. Verify versions and file paths
> against your own box.

This is the security layer of the rebuild, in full. The [new stack
post](/posts/2026-12-28-the-new-stack-coolify-gitops) gave it one paragraph;
this is the rest. I'll cover what each layer does, the exact non-secret
configuration, how I tested it, and the things that bit me — including a
trusted-IP mistake that would have quietly weakened the whole setup and a
bouncer-row quirk that reappears every time the proxy container gets a new
Docker IP.

## Two phases

I built the protection in two passes:

- **Phase 1 — decisions and bans.** CrowdSec engine on the host reading
  Traefik's JSON access log, a `crowdsec` Traefik middleware plugin pulling
  decisions and serving Turnstile CAPTCHAs, and an nftables firewall
  bouncer dropping banned IPs at the kernel.
- **Phase 2 — AppSec.** CrowdSec's AppSec component listening on an internal
  port, wired into the same Traefik middleware so request bodies are checked
  against virtual-patching and generic rules *before* they reach the app.
  Fail-closed: if AppSec errors or is unreachable, requests are blocked.

That second phase is the part that makes this a WAF rather than "just" a
ban engine. It's also the part with a real availability trade-off.

## The shape of it

```text
Internet
  │
  ▼
Traefik v3.8 (coolify-proxy)
  ├─ router middleware chain: gzip-no-media, crowdsec@file
  │    ├─ plugin v1.8.5  ── stream decisions ──► LAPI :8095 (host)
  │    │                  ── CAPTCHA page ─────► /traefik/dynamic/captcha.html
  │    │                  ── AppSec call ──────► host.docker.internal:7422
  │    └─ app router ───┐
  │                      │
  ├─ JSON access log     │
  │  /traefik/access.log │
  │                      ▼
  │               app container on the Coolify Docker network
  │
Host (systemd)
  ├─ crowdsec 1.8.3 (root)  ── LAPI 0.0.0.0:8095
  │                          └─ AppSec listener 0.0.0.0:7422
  ├─ acquisition: file (/data/coolify/proxy/access.log)
  ├─ acquisition: appsec (listen_addr 0.0.0.0:7422)
  └─ crowdsec-firewall-bouncer 0.0.38 (nftables, DROP at input/forward)
```

The host ports `8095` and `7422` bind `0.0.0.0`, but the Azure NSG keeps
both off the public internet; `7422` additionally requires the bouncer key
(a keyless request gets `401`). The only public listeners are Traefik on
80/443 TCP+UDP, sshd on IPv6, and NetBird's WireGuard port.

## Engine and acquisition

CrowdSec 1.8.3 (`v1.8.3-debian-pragmatic`) runs as a **root systemd unit**
on the host, not in Docker. That's deliberate: the engine and the firewall
bouncer need direct kernel/log access, and the host is the natural place for
a decision source that watches the proxy.

The LAPI listens on `0.0.0.0:8095` (the firewall bouncer and the host's
`cscli` use `http://127.0.0.1:8095`; the Traefik plugin uses
`host.docker.internal:8095`). Alert flushing uses `max_age: 30d`.

Two acquisition files in `/etc/crowdsec/acquis.d/`:

```yaml
# traefik-accesslog.yaml
source: file
filenames:
  - /data/coolify/proxy/access.log
labels:
  type: traefik
  log_type: http_access-log
```

```yaml
# appsec.yaml
appsec_configs:
  - crowdsecurity/appsec-default
labels:
  type: appsec
listen_addr: 0.0.0.0:7422
source: appsec
name: myAppSecComponent
```

That's **all** the acquisition I run: the HTTP access log and the AppSec
component. No `sshd`, Docker-socket or syslog acquisition — the exposed
surface is HTTP over Traefik; SSH is key-only, and host log sources aren't
part of this model. Adding them later is possible, but every source is
another thing that can produce decisions you didn't intend.

The access log itself comes from Traefik's own flags (stored in Coolify's
proxy configuration): `--accesslog=true`, filepath `/traefik/access.log`
(which is `/data/coolify/proxy/access.log` on the host), JSON format,
`--accesslog.bufferingsize=0` so lines appear immediately, and header logging
defaulting to `drop` with a small keep-list (forwarded IP headers,
`User-Agent`, the Cloudflare headers). Buffering 0 matters: CrowdSec tailing
a buffered access log would react late, and Coolify's own traffic analytics
use the same file. The `crowdsec-proxy-logrotate` sidecar keeps it from
growing forever.

## Collections and rule set

Eleven hub collections are enabled:

```text
crowdsecurity/base-http-scenarios
crowdsecurity/http-cve
crowdsecurity/http-dos
crowdsecurity/http-extended-context
crowdsecurity/linux
crowdsecurity/linux-lpe
crowdsecurity/stirling-pdf
crowdsecurity/traefik
crowdsecurity/whitelist-good-actors
crowdsecurity/appsec-virtual-patching
crowdsecurity/appsec-generic-rules
```

The last two are the AppSec rulesets. Three AppSec configs are loaded
(`crowdsecurity/appsec-default`, `crowdsecurity/generic-rules`,
`crowdsecurity/virtual-patching`), exposing **233 AppSec rules** — 231 in-band
and 2 out-of-band — plus 14 parsers and 58 scenarios including
`appsec-vpatch`, `appsec-native` and `appsec-generic-test`.

A lesson from the process: I first installed a pile of AppSec collections
while nothing was wired to AppSec yet. They were completely **inert** —
loaded rules that never see a request. I trimmed them, then in Phase 2
reinstalled and wired them properly. If you install a collection, also
verify that an acquisition/config actually uses it (`cscli metrics show
appsec` should not sit at zero forever).

The `crowdsecurity/stirling-pdf` collection is there because one of my five
apps is Stirling-PDF — a nice bit of hub content for a real service on the
box.

## Decisions and profiles

`/etc/crowdsec/profiles.yaml` is where the interesting behaviour lives:

```yaml
name: captcha_remediation
filters:
  - >-
    Alert.Remediation == true && Alert.GetScope() == "Ip"
    && Alert.GetScenario() in ["crowdsecurity/http-crawl-non_statics", "crowdsecurity/http-bad-user-agent", "crowdsecurity/http-probing"]
    && GetDecisionsSinceCount(Alert.GetValue(), "24h") < 2
decisions:
  - type: captcha
    duration: 9h
on_success: break
---
name: default_ip_remediation
filters:
  - Alert.Remediation == true && Alert.GetScope() == "Ip"
decisions:
  - type: ban
    duration: 24h
duration_expr: >-
  GetDecisionsCount(Alert.GetValue()) >= 6 ? "168h" : Sprintf('%dh', (GetDecisionsCount(Alert.GetValue()) + 1) * 12)
on_success: break
---
name: default_range_remediation
filters:
  - Alert.Remediation == true && Alert.GetScope() == "Range"
decisions:
  - type: ban
    duration: 12h
on_success: break
```

Reading it out loud:

- **Low-confidence probes get a CAPTCHA, not a ban.** Crawler, bad
  user-agent and probing scenarios from an IP with fewer than 2 decisions in
  the last 24 h become a **9-hour `captcha`** decision. The user gets a
  Turnstile page; solving it buys a grace period
  (`captchaGracePeriodSeconds: 1800`, i.e. 30 minutes).
- **Everything else gets a ban.** The `duration_expr` starts at 12 h for a
  first decision and adds 12 h per prior decision, jumping to **168 h** once
  the IP has 6 or more decisions. Persistent scanners age themselves out of
  usefulness quickly.
- **Range-scoped alerts** (e.g. a whole netblock misbehaving) become a 12 h
  range ban.

I chose the CAPTCHA path for crawlers on purpose: a confused browser or an
aggressive feed reader shouldn't be banned for a day, but it shouldn't be
free either.

## Whitelist and feedback-loop guards

Two custom parsers in `/etc/crowdsec/parsers/s02-enrich/`:

```yaml
# local-whitelists.yaml
name: local/whitelists
description: "Whitelist loopback, private, Docker, NetBird ranges and this server's public IPs"
whitelist:
  reason: "trusted server/internal ranges"
  ip:
    - "::1"
    - "<this-vps-public-ipv4>"
    - "<this-vps-public-ipv6>"
  cidr:
    - "127.0.0.0/8"
    - "192.168.0.0/16"
    - "10.0.0.0/8"
    - "172.16.0.0/12"
    - "100.64.0.0/10"   # NetBird
    - "fc00::/7"
    - "fe80::/10"
```

```yaml
# local-traefik-already-blocked.yaml
name: local/traefik-already-blocked
description: "Drop requests already answered by the Traefik bouncer / ipAllowList"
filter: "evt.Unmarshaled.traefik != nil"
whitelist:
  reason: "already blocked at the proxy"
  expression:
    - "evt.Unmarshaled.traefik.OriginStatus == 0 && evt.Unmarshaled.traefik.DownstreamStatus == 403"
```

(The first file's `ip:` entries list the server's own public addresses, so
my probes from the box back to itself — or anything else it originates —
don't feed scenarios. The placeholders above stand in for those addresses;
don't add a whole shared CDN range here. The stock `crowdsecurity/whitelists`
parser from the good-actors collection stays enabled too.)

The second parser closes a classic loop. When the Traefik bouncer blocks a
request (or CAPTCHA fails), Traefik logs it with `OriginStatus: 0` and
`DownstreamStatus: 403`. Without the guard, every blocked request is a fresh
access-log line and can feed the scenarios again — alert noise that keeps
escalating bans. Whitelisting events that the bouncer itself already
answered stops the echo.

## The Traefik bouncer plugin

The middleware lives in `/data/coolify/proxy/dynamic/crowdsec-plugin.yaml`
on the host — **runtime state, not in Git** (it contains the bouncer key and
the Turnstile secret). It defines middleware `crowdsec`, and every app
compose file carries:

```yaml
labels:
  - "coolify.traefik.middlewares=crowdsec@file"
```

The plugin is
`github.com/maxlerebourg/crowdsec-bouncer-traefik-plugin` **v1.8.5**,
configured by Coolify's proxy configuration (the plugin block is stored in
Coolify's database; don't hand-edit the generated compose). The non-secret
shape:

```yaml
# /data/coolify/proxy/dynamic/crowdsec-plugin.yaml (redacted)
http:
  middlewares:
    crowdsec:
      plugin:
        bouncer:
          enabled: true
          logLevel: INFO
          crowdsecMode: stream
          updateIntervalSeconds: 30
          crowdsecAppsecEnabled: true
          crowdsecAppsecHost: 'host.docker.internal:7422'
          crowdsecAppsecFailureBlock: true
          crowdsecAppsecUnreachableBlock: true
          crowdsecAppsecBodyLimit: 2097152
          crowdsecAppsecTimeoutMilliseconds: 5000
          crowdsecLapiScheme: http
          crowdsecLapiHost: 'host.docker.internal:8095'
          crowdsecLapiKey: '<redacted>'
          captchaProvider: turnstile
          captchaSiteKey: '<redacted>'
          captchaSecretKey: '<redacted>'
          captchaHTMLFilePath: /traefik/dynamic/captcha.html
          banHTMLFilePath: /traefik/dynamic/ban.html
          captchaGracePeriodSeconds: 1800
          forwardedHeadersTrustedIPs: [<Cloudflare IPv4/IPv6 ranges>]
          clientTrustedIPs:
            - 127.0.0.1/32
            - '::1/128'
            - 10.0.0.0/8
            - 172.16.0.0/12
            - 192.168.0.0/16
            - 100.64.0.0/10
            - fc00::/7
            - fe80::/10
```

A few deliberate choices in there:

- **`stream` mode, refreshed every 30 s.** The plugin subscribes to the LAPI
  decision stream instead of calling the API on every request. (I switched
  from the default live mode on 2026-12-28.)
- **`host.docker.internal:8095`**, not a hardcoded container IP. Docker's
  host-gateway alias survives proxy recreations and reboots. See the
  bouncer-row gotcha below for why IPs are a trap.
- **Turnstile CAPTCHA** with custom `captcha.html` / `ban.html` from the
  plugin's v1.8.5 examples, served at `/traefik/dynamic/`. The widget is
  hostname-scoped: Cloudflare doesn't let you enter a wildcard hostname, so
  I added the apex plus `deploy` and each of the five app hostnames
  manually. Add any new app hostname to the widget or its CAPTCHA will
  break. Keys live in `secrets.env` too (site/secret) for reuse outside
  this file.
- **`forwardedHeadersTrustedIPs` vs `clientTrustedIPs`** — see below.

### The trusted-IP footgun

These two lists sound similar and are not:

- `forwardedHeadersTrustedIPs` — whose `X-Forwarded-*` headers to believe
  when recovering the real client IP. I keep Cloudflare's 22 IPv4/IPv6
  ranges here so that if I ever turn a hostname orange-cloud, CrowdSec
  still sees the visitor's IP instead of a Cloudflare egress address.
- `clientTrustedIPs` — addresses for which CrowdSec **does not apply at
  all** (checks are skipped). I keep only loopback, RFC1918, Docker,
  NetBird (`100.64.0.0/10`), unique-local and link-local ranges here.

I had also put the Cloudflare ranges in `clientTrustedIPs` while setting
this up. That's wrong: those ranges are not my clients, and with DNS-only
records almost nobody arrives from them anyway — but if the zone were ever
proxied, requests appearing to come from a trusted client range could slip
past bans or let a spoofed forwarded address bypass CrowdSec. I removed
them on 2026-12-28. The rule I'm keeping: **CDN ranges belong only in
`forwardedHeadersTrustedIPs`; never in `clientTrustedIPs`.** If I switch
Cloudflare to proxied later, the forwarded-header list is what needs
re-checking, not the bypass list.

## Phase 2: AppSec in-band

The AppSec listener (from `acquis.d/appsec.yaml`) is a CrowdSec component
listening on `0.0.0.0:7422` with the bouncer key as its only authentication.
Without a key it answers `401`. The Azure NSG keeps 7422 off the internet;
only host-local and Docker-network traffic reaches it (the Traefik plugin
via `host.docker.internal:7422`).

`crowdsecurity/appsec-default` pulls in the virtual-patching and generic
rules plus two out-of-band rules:

- **231 in-band rules** inspect requests in the request path. A match can
  block immediately.
- **2 out-of-band rules** (e.g. `appsec-generic-test`) generate an alert
  without a decision — they're for testing/visibility, not blocking.

The plugin settings that matter:

| setting | value | why |
|---|---|---|
| `crowdsecAppsecEnabled` | `true` | sends traffic through AppSec |
| `crowdsecAppsecHost` | `host.docker.internal:7422` | host listener, Docker host-gateway |
| `crowdsecAppsecBodyLimit` | `2097152` (2 MiB) | inspect up to 2 MiB of request body |
| `crowdsecAppsecTimeoutMilliseconds` | `5000` | don't hang requests > 5 s on the WAF |
| `crowdsecAppsecFailureBlock` | `true` | fail closed when AppSec errors |
| `crowdsecAppsecUnreachableBlock` | `true` | fail closed when AppSec is down |

### Fail-closed — and the way back in

Turning on both fail-closed flags is a deliberate choice. If the AppSec
listener breaks or is restarted, every app carrying `crowdsec@file` stops
serving requests instead of silently bypassing the WAF. The safety net is
that two paths deliberately do **not** carry the middleware:

1. **The Coolify dashboard (`deploy.debsec.top`)** is generated by Coolify's
   own router and carries only `gzip` — no `crowdsec@file`. It's the
   recovery UI if the WAF locks app traffic out. (Its `403` for `/.env` is
   nginx inside Coolify, not CrowdSec; I checked so I don't fool myself.)
2. **SSH over IPv6** (and NetBird when my laptop client is on) still gets a
   shell, so I can stop CrowdSec, fix the config, or restart the proxy
   without the web UI.

Fail-closed is the right default when you have an independent recovery
path; it would be a bad default if the dashboard were also gated.

The 2 MiB body limit is the other trade-off. PDF uploads to Stirling-PDF can
be larger than that; bodies past the limit simply aren't inspected by the
WAF (the request still reaches the app). I tested a ~3 MB multipart upload
against IT-Tools and it reached the backend, where nginx answered `413`
— not a CrowdSec block. That's the intended behaviour: cover the common
attack bodies without breaking big uploads or letting the WAF become the
bottleneck.

## Checking it actually works

Never trust an installed rule — test the observable behaviour:

```bash
# 1. AppSec block: a virtual-patch rule on /.env
curl -s -o /dev/null -w '%{http_code}\n' https://search.app.debsec.top/.env
# -> 403 (CrowdSec "Access Forbidden" page)

# 2. Counters: processed vs blocked
sudo cscli metrics show appsec

# 3. Listener reachability inside vs outside the NSG
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7422    # -> 401 (no key)
curl --max-time 5 http://<vps-public-address>:7422                # -> timeout (NSG blocks)
```

At the time I checked, `cscli metrics show appsec` showed roughly **1.49k
requests processed and 9 blocked** since the restart — the 9 include my
deliberate tests. The block appears in the logs as `vpatch-env-access`.
The out-of-band `appsec-generic-test` rule showed up as an alert without
adding a decision, which is exactly what out-of-band means.

For the decision loop, I added a temporary 5-minute decision for a test
address, watched the nftables set (see below) populate in about **9
seconds** — the firewall bouncer refreshes every 10 s — saw a request time
out, then removed the decision and got a `200` again. That exercises
LAPI → firewall bouncer → kernel without needing a real attacker.

## Firewall bouncer (nftables)

The second enforcement point is
`crowdsec-firewall-bouncer-nftables` **0.0.38** (the iptables package was
removed on Dec 27):

- mode `nftables`, `api_url: http://127.0.0.1:8095/`, refresh every **10 s**
- `deny_action: DROP`, `disable_ipv6: false`
- IPv4 table `crowdsec` / chain `crowdsec-chain`; IPv6 table `crowdsec6` /
  chain `crowdsec6-chain`
- decision sets `crowdsec-blacklists` and `crowdsec6-blacklists`
- nftables hooks: `input` and `forward`

Why both the plugin *and* the firewall bouncer? They cover different
paths. The Traefik plugin sees HTTP requests and can redirect to CAPTCHA;
the kernel bouncer drops packets for anything hitting the host (including
ports the NSG allows to other services, and newly added listeners), and it
works even if the proxy is wedged. Both read the same decisions from the
same LAPI.

**Never hand-edit the CrowdSec nftables tables or sets.** Rules belong to
the bouncer; a manual edit will be overwritten or make `nft` state drift
from CrowdSec's view. Change decisions with `cscli`, not `nft`.

## The bouncer-row gotcha (ephemeral Docker IPs)

CrowdSec records the plugin's source IP in its bouncer row (`traefik-bouncer`).
Coolify-managed containers get a **new Docker IP** whenever they're
recreated — and `coolify-proxy` gets recreated on reboots and config changes.
When the plugin starts polling from a new address, CrowdSec auto-creates a
child row `traefik-bouncer@<ip>` (`auto_created=true`) sharing the same API
key, while the original row keeps the old IP. It's harmless — the child
polls normally — but it accumulates and the recorded IP is a lie. Never
hardcode a container IP anywhere in your config.

Cleaning it up (did this twice on Dec 28, before and after the AppSec
reboot):

```bash
# 0. read the key from the plugin file WITHOUT printing it
KEY=$(sudo grep crowdsecLapiKey /data/coolify/proxy/dynamic/crowdsec-plugin.yaml \
      | awk '{print $2}' | tr -d "'\"")

# 1. back up the bouncer rows
sudo cscli bouncers list -o json | sudo tee <runtime-backup>.json >/dev/null

# 2. delete the parent row (children cascade)
sudo cscli bouncers delete traefik-bouncer

# 3. re-add the same name with the existing key
sudo cscli bouncers add traefik-bouncer -k "$KEY"

# 4. after one poll interval, verify a single row with auto_created=0
#    and last_pull advancing every ~30s
sudo cscli bouncers list
```

Read the key from the plugin file and never echo it. After re-adding,
`traefik-bouncer` is the only row (`auto_created=0`) and CrowdSec updates
the recorded IP automatically as the plugin polls.

## After the reboot

On Dec 28 13:35 IST I rebooted with AppSec wired in. Verification:

- all 13 containers recovered (Stirling took ~2 min to go healthy, serving
  503 until then); `crowdsec`, `crowdsec-firewall-bouncer`, `docker` active
  and enabled
- all five apps + dashboard answered; `GET /.env` returned `403` from
  AppSec; `7422`/`8095` listening, keyless request `401`, public `7422`
  timed out via NSG
- 11 collections, 3 AppSec configs, 233 rules; CrowdSec RSS ~160–200 MB; no
  warnings in the log
- bouncer rows: clean single `traefik-bouncer` plus the firewall bouncer

The only cosmetic reboot artifact was the ephemeral-IP child row above.

## What I learned

- **Installed rules that aren't wired are worse than no rules.** They look
  like protection on `cscli collections list` and do nothing. Check metrics
  and send the bad request yourself.
- **`clientTrustedIPs` is a bypass list.** Put CDN ranges in
  `forwardedHeadersTrustedIPs`, never there. Mixing them is an easy way to
  hollow out a bouncer.
- **Fail-closed needs an escape hatch you've actually tested.** The
  Coolify dashboard is intentionally outside the middleware and SSH keeps
  working; if both were gated, one broken WAF listener would lock me out of
  my own recovery path.
- **A body limit is a policy, not a bug.** 2 MiB covers normal request
  bodies and avoids turning big uploads into 500s; bigger bodies pass
  uninspected, which I've accepted for this box.
- **Never hardcode container IPs.** `host.docker.internal` + Docker DNS
  names; the bouncer-row churn is the visible symptom of ignoring that.
- **Firewall bans and HTTP decisions are complementary.** One works at the
  kernel even out of the proxy path, the other can challenge with Turnstile.

## Next

- Wire notifications — right now CrowdSec decisions and failed deploys
  notify nobody (part of the bigger "notifications are all off" gap in the
  [stack post](/posts/2026-12-28-the-new-stack-coolify-gitops)).
- Add an external uptime/expiry check, and maybe a CrowdSec Console alert
  review now and then.
- Re-check `forwardedHeadersTrustedIPs` before ever proxying a hostname
  through Cloudflare — and keep `clientTrustedIPs` private-only.
- Decide whether SSH or Docker-socket acquisition is worth adding later —
  not needed for the current HTTP-only model.

## Cheat sheet

```bash
sudo crowdsec -t                                   # validate engine config
sudo cscli metrics                                 # acquisition/parsers/scenarios
sudo cscli metrics show appsec                     # WAF processed/blocked
sudo cscli alerts list --limit 20
sudo cscli decisions list
sudo cscli bouncers list
sudo cscli collections list
sudo cscli appsec-configs list
sudo cscli scenarios list | grep appsec
sudo nft list tables | grep crowdsec
sudo ss -ltn | grep -E ':(7422|8095)\b'
sudo systemctl status crowdsec crowdsec-firewall-bouncer --no-pager
sudo journalctl -u crowdsec -p warning -n 20 --no-pager
```
