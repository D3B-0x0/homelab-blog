---
title: "CrowdSec AppSec: a WAF in front of Coolify"
description: "How I layered CrowdSec in front of Coolify's Traefik proxy: access-log driven decisions, edge bans and CAPTCHAs, kernel-level drops, and an in-band AppSec WAF — plus the trade-offs and gotchas."
date: 2026-12-28
tags: [crowdsec, waf, traefik, coolify, security, selfhosting]
cover: "/images/posts/2026-12-28-crowdsec-appsec-waf-in-front-of-coolify.svg"
coverAlt: "Illustration of a shield scanning incoming requests before they reach app containers"
---

CrowdSec is the security layer around my small Coolify lab. It watches the
reverse proxy's access log, turns suspicious patterns into decisions, and
enforces them in two places: at the HTTP layer (ban page or CAPTCHA) and at
the kernel (packet drop). A third piece, **AppSec**, inspects request bodies
before they reach the app.

This is the approach and the gotchas — not a copy of my live config. Exact
flags, ports, collection names and rule counts change between releases; check
the current CrowdSec and plugin docs when you build it.

> **Replicate this if:** you already run apps behind Traefik (Coolify manages
> one for you) and want CrowdSec's decisions, kernel bans, CAPTCHA challenges
> and an in-band WAF without putting a CDN in front of every hostname. You
> need root/SSH on the host, and you should set up a recovery path before
> turning on fail-closed AppSec.

## The layers

```text
Internet
  │
  ▼
Traefik reverse proxy
  ├─ router middleware: security middleware on every app
  │    ├─ pulls decisions from CrowdSec's local API
  │    ├─ serves CAPTCHA / ban pages
  │    └─ sends request bodies to AppSec for inspection
  └─ proxy → app container on the private Docker network
                │
Host (systemd)  │
  ├─ CrowdSec engine reads Traefik's JSON access log
  ├─ local API shares decisions with bouncers and AppSec
  └─ firewall bouncer drops banned IPs in nftables
```

- **Engine on the host, not in a container.** It needs the access log, the
  kernel-facing bouncer and the decision API close together. Running it as a
  host service keeps the boundary simple.
- **Traefik bouncer plugin for HTTP.** It checks the decision stream, handles
  CAPTCHA and ban responses, and calls AppSec.
- **Firewall bouncer for packets.** It pulls the same decisions from CrowdSec
  and installs nftables drop rules. The plugin can challenge a browser; the
  kernel can drop a scanner before it reaches any listener.
- **AppSec for request bodies.** Virtual-patching and generic rules inspect
  requests in-band. Matching requests can be blocked before the app sees them.

## Engine and acquisition

Keep acquisition narrow: in my setup the engine only reads **Traefik's access
log** and listens for **AppSec** requests. That covers the public HTTP surface
without adding SSH, Docker or syslog sources that can generate noisy or
unexpected decisions.

Two details that matter:

- **Log format and buffering.** The proxy must emit JSON access logs, and
  buffering should be low enough that CrowdSec reacts promptly. If analysis
  runs on the same box, check that log rotation and retention are handled.
- **Installed rules are not wired rules.** I once installed a pile of AppSec
  collections while nothing was actually sending requests to AppSec. They
  looked active in the list and did nothing. If you install a collection,
  verify something calls it and watch the metrics move.

Start with the hub collections for your proxy and HTTP stack, add the ones
for software you actually run, and keep a whitelist for trusted internal
ranges and good actors. A short list you understand beats a wall of rules
you've never tested.

## Decisions: CAPTCHA vs ban

The interesting behaviour is in the remediation profiles, not the default
rules. My split:

- **Low-confidence probes get a CAPTCHA.** Crawler-style user agents and
  generic probing from an IP with little recent history get a challenge
  instead of an immediate ban. A confused browser shouldn't be banned for a
  day, but it shouldn't be free either.
- **Repeated or high-confidence behaviour gets a ban.** First bans are
  short; duration grows with repeat decisions, and persistent scanners
  escalate to a long ban quickly.
- **Range-scoped alerts get their own rule.** If something misbehaves across
  a netblock, banning the whole range briefly is useful — as long as you
  don't accidentally ban a shared CDN or cloud range.

Write the profiles down and test them: send a bad request, see which
decision it produces, and make sure the response matches what you intended.

## The bouncer middleware

The plugin runs as a Traefik middleware defined in a dynamic config file on
the host. It contains the API key and CAPTCHA secret, so it is runtime state
— **not in Git** — and must be readable only by the proxy.

Two things that bite:

- **The label is manual.** Coolify injects proxy routers for apps, but it
  does not add your CrowdSec middleware to them. Every app compose file needs
  the middleware label. Miss one and that app is on the internet without the
  WAF.
- **CAPTCHA widgets are hostname-scoped.** Turnstile doesn't accept a
  wildcard hostname, so you add each dashboard/app hostname to the widget.
  Add a new app and forget the widget hostname, and its CAPTCHA breaks while
  the rest of the security layer looks fine.

### Trusted IPs: the footgun

The plugin has two lists that sound similar and are not:

- **Trusted forwarded headers** — whose `X-Forwarded-*` headers to believe
  when recovering the real client IP. Put your CDN/proxy ranges here, and
  only those.
- **Trusted clients** — sources for which CrowdSec skips checks entirely.
  Keep this to loopback, private ranges, Docker networks and your private
  mesh. Never put CDN ranges here.

I initially put CDN ranges in both. With DNS-only records it wasn't actively
harmful, but if a hostname were ever proxied, requests arriving from those
ranges could bypass bans or use a spoofed forwarded address. **CDN ranges
belong only in forwarded-headers trust; the bypass list stays private-only.**

## AppSec in-band

AppSec is a CrowdSec component that listens on an internal address and
checks requests forwarded by the middleware. It uses the bouncer key for
authentication and should never be public; the firewall/host boundary keeps
it on loopback or the Docker network.

The two things to decide before enabling it:

- **Body inspection limit.** AppSec inspects up to a configured body size.
  Smaller covers normal form/API attacks without making large uploads pass
  through the WAF; larger bodies are forwarded uninspected. That's a policy
  choice, not a bug. Test a big upload and confirm where it gets rejected.
- **Fail-open vs fail-closed.** I chose **fail-closed**: if AppSec is
  unreachable or errors, requests to gated apps are blocked instead of
  silently skipping the WAF. That is the right default only if you have a
  tested way back in.

### The escape hatch

Fail-closed means one broken AppSec listener can make every app return an
error. So two paths deliberately do **not** carry the CrowdSec middleware:

1. **The control-plane dashboard** — its router is generated separately by
   Coolify. Keep it out of the middleware chain so you can still log in and
   fix things.
2. **SSH / out-of-band host access** — so you can stop the engine, edit the
   dynamic config, or restart the proxy without the web UI.

If both the dashboard and shell were gated by the same broken middleware,
you'd be locked out of your own recovery path. Test that the escape hatch
works before you rely on it.

## Firewall bouncer

The nftables bouncer installs drop rules from the same CrowdSec decisions.
It covers the traffic that never reaches Traefik or arrives on other allowed
ports. A few rules of thumb:

- Let the bouncer manage its tables and sets. **Never hand-edit the CrowdSec
  nftables tables** — your edit will drift or be overwritten.
- Change decisions through `cscli`, not `nft`.
- Keep the bouncer's refresh interval in mind when testing; a new decision
  can take a few seconds to hit the kernel.

## The ephemeral-container-IP gotcha

CrowdSec records the source address of each bouncer client. In a
Docker-managed setup, the proxy container gets a **new Docker IP** whenever
it is recreated — on config changes or sometimes on reboot. When the plugin
starts polling from the new address, CrowdSec can auto-create a child row
named `bouncer@<ip>` sharing the same key while the original row keeps the
old address.

It is harmless (the child keeps polling) but the recorded address becomes a
lie and the rows accumulate. The fix is conceptual: **never hardcode a
container IP; use the host gateway alias or a DNS name.** To clean up, delete
the parent bouncer row (children cascade), re-add the same name with the
existing key read from the plugin config without printing it, and verify a
single row with the recorded IP tracking the live plugin.

## Testing it actually works

Never trust an installed rule — test observable behaviour:

1. **AppSec block:** send a request that a virtual-patching rule should
   cover, such as `/.env`. Expect the WAF response (a 403 page from
   CrowdSec), not a 404 from the app. If it returns the app's 404, AppSec
   isn't wired.
2. **Metrics:** `cscli metrics show appsec` should show processed and
   blocked counts moving. Out-of-band rules produce alerts without
   decisions — that's expected for test rules.
3. **Firewall path:** add a temporary decision for a test address, watch the
   nftables set populate, confirm a request times out, then remove the
   decision and confirm it works again.
4. **Recovery path:** while the WAF is on, verify the dashboard and SSH still
   answer.

## What I learned

- **Installed but unwired rules are worse than no rules.** They look like
  protection and do nothing.
- **`clientTrustedIPs` is a bypass list.** Put CDN ranges only in forwarded
  header trust, never there.
- **Fail-closed needs an escape hatch you've actually tested.**
- **A body limit is a policy, not a bug.** Cover common attack bodies
  without breaking big uploads or making the WAF the bottleneck.
- **Never hardcode container IPs.** The bouncer-row churn is the visible
  symptom of ignoring that.
- **Kernel bans and HTTP decisions are complementary.** One works outside
  the proxy path; the other can challenge with a CAPTCHA.

## Next

Wire notifications so CrowdSec decisions and failed deploys actually reach
me, add an external uptime and certificate-expiry check, and re-check the
forwarded-header trust list before ever putting a CDN proxy in front of a
hostname. See also
[the new stack post](/posts/2026-12-28-the-new-stack-coolify-gitops) and
[the TLS-ALPN post](/posts/2026-12-28-traefik-tls-alpn-01-and-cert-reissue).
