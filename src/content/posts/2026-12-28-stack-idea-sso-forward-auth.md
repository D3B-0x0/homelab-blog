---
title: "Stack idea: SSO in front of every app"
description: "Some of my apps have no login at all. The plan: Traefik forwardAuth plus a lightweight OIDC proxy in front of them, with Pocket-ID as the passkey identity provider — and why a full identity platform is too heavy for a small VPS."
date: 2026-12-28
tags: [sso, pocket-id, oauth2-proxy, traefik, forwardauth, selfhosting, homelab]
cover: "/images/posts/2026-12-28-stack-idea-sso-forward-auth.svg"
coverAlt: "Illustration of one key-guarded door in front of several app doors"
---

> **Status:** this is a design sketch, not something I've deployed yet.
> **Replicate this if:** you already run an OIDC identity provider and a
> Traefik edge and want a login wall in front of apps that don't have one.

## The hole

I run five apps on the lab. One has its own login, one *is* a login (the
passkey identity provider), and the other three have **no authentication at
all**. They sit behind CrowdSec, which helps with bots and probes, but CrowdSec
is not an auth layer: anyone who finds the URL can use the app.

My own default-credential incident is why I started thinking about this: even
an app *with* a login was one default password away from being found by
scanners. Apps with no login are one URL guess away.

The identity provider is already there — passkey login, one admin account,
signups disabled, OIDC discovery live. Nothing uses it except its own login.
It's a provider waiting for a reason.

## What forward-auth is

Traefik has a `forwardAuth` middleware: before proxying a request to an app,
it makes a subrequest to an auth endpoint and forwards some original request
headers. If the auth endpoint says yes (2xx), the request continues to the
app. If it says no, the auth endpoint's response — a redirect to login, a 401,
a 403 — goes straight back to the browser.

```text
browser ──▶ Traefik router for an app
              │
              ├─ CrowdSec middleware (bans, CAPTCHA, AppSec)
              ├─ forwardAuth middleware ──▶ auth proxy
              │      ├─ valid session → continue
              │      └─ no session → redirect to identity provider
              ▼
         app container
```

The app never learns about login; it just stops receiving anonymous requests.
One session cookie scoped to the app subdomains can cover every gated
hostname.

The identity provider alone can't do this. It is an **OIDC provider**, not a
forward-auth proxy. It has no endpoint for a reverse proxy to ask "is this
browser logged in?". You need something that speaks OIDC to the provider
*and* answers Traefik's forwardAuth subrequest.

## Three ways to build it

### 1. Traefik forwardAuth + oauth2-proxy (preferred)

[oauth2-proxy](https://oauth2-proxy.github.io/oauth2-proxy/) is the mature
option: it acts as an OIDC client with a generic provider, keeps a signed
session cookie, and answers the forward-auth endpoint. Pocket-ID is the IdP
behind it.

- **Cost:** one small Go container, no database. Tens of megabytes, not a
  platform.
- **Fit:** reuses the identity provider I already run; one more app stack in
  the private repo, no host port — only Traefik talks to it.
- **Cost in config:** more moving parts than a dedicated auth tool: cookie
  domain, redirect URL, client ID/secret in the identity provider, auth
  response headers.

The moving parts:

**A new app stack in the private repo** for the proxy, deployed like the
others. It carries the CrowdSec label, exposes its port only on the internal
Docker network, and reaches the identity provider over HTTPS. Secrets (client
ID/secret, cookie secret) live in the platform's environment store, not Git.

**A public hostname for the auth proxy** (separate from the identity
provider's hostname) so the browser can reach the login start, callback,
sign-in and sign-out endpoints. Register one OIDC client in Pocket-ID with
that callback URL.

**A Traefik dynamic middleware** on the host — runtime state, like the
CrowdSec plugin file. It points at the auth service by name on the Docker
network, not at a container IP. Use the pattern that lets the auth proxy
itself redirect unauthenticated browsers to the identity provider; the
alternative endpoint returns only 202/401 and would need an extra error
rewrite to avoid a bare 401.

**A label change** on a gated app: append the auth middleware to the
existing CrowdSec label. Order matters — CrowdSec stays first so bots, banned
IPs and AppSec are handled before the auth service sees a request.

### 2. Tinyauth (the lightweight alternative)

[Tinyauth](https://github.com/steveiliop56/tinyauth) is a small,
open-source auth service designed for exactly this: a single container,
Traefik forward-auth, OAuth/LDAP and access controls, and a much smaller
config surface than a full identity platform.

Why I'm not leaning toward it right now:

- It would be **its own login**, duplicating the passkey provider already
  running. Then I'd have two identity systems to maintain for one person's
  homelab.
- It's a young project with a small maintainer base; active, but not my
  first pick when a maintained alternative plugs into the IdP I already
  trust.

If the OIDC route turns out to be a pain to wire, Tinyauth is the fallback:
one container and a few labels, no OIDC round-trip.

### 3. Authentik (ruled out by arithmetic)

Authentik is the full platform answer: server, worker and its own database,
with documented minimums and idle memory around the gigabyte mark.

My box has 2 vCPUs and about 4 GB RAM, with a memory-heavy PDF app that can
spike and a control plane that already uses a few hundred megabytes. There
isn't enough headroom for an identity platform's idle floor before it
authenticates a single request. It fails the resource test before any security
comparison: **too heavy for this VPS**.

## The rest of the design

- **Never gate these:** the control-plane dashboard (recovery path), the
  identity provider itself (gating the IdP gives you a login page that
  redirects to a login page forever), and the auth proxy's own hostname.
- **If the auth service is down, forwardAuth fails closed** — Traefik returns
  an error rather than letting requests through. That's why the ungated
  dashboard and out-of-band SSH matter.
- **Cookies:** one cookie on the shared parent domain lets one login cover
  all gated subdomains. `Secure` and `HttpOnly` are non-negotiable; the cookie
  secret lives in the environment store, never in the repo. Default cookie
  sessions (no Redis) are plenty for one user. Signing out of the auth proxy
  does not necessarily end the identity provider's own session unless you wire
  the end-session redirect.
- **TLS-ALPN-01 is unaffected.** The ACME challenge happens in the TLS
  handshake before any HTTP middleware runs, so adding auth adds no path ACME
  needs.
- **Blast radius / escape hatch:** if the forward-auth config is wrong, every
  gated app returns redirects or 500s. Recovery: SSH in, edit or empty the
  dynamic middleware file, or revert the compose label commit and push, then
  restart the gated container or the proxy. Test with one app first. Back up
  the dynamic directory before touching it; it's not in Git.
- **Don't gate apps that already have a working login** (like the PDF app)
  until you've decided to turn their native auth off — otherwise it's a
  double login.
- **Access control:** the auth proxy can forward user/email headers to apps
  that understand them, and the identity provider can carry group claims
  later if you want per-app rules. For now it's a one-user gate: logged in or
  not.
- **API and health-check paths:** none of the three apps is machine-to-machine
  today, so no bypass routes are needed. If one appears, a skip-rule is the
  escape hatch — but path matching is easy to get wrong, and a sloppy skip
  rule is an auth bypass.

## Rollout order

1. Deploy the auth proxy stack from the private repo; secrets in the platform
   environment; check memory before and after.
2. Register the OIDC client in the identity provider with the auth proxy's
   callback URL; test login and logout on the auth proxy's own hostname.
3. Add the dynamic forwardAuth middleware on the host; back up the dynamic
   directory first.
4. Gate the lowest-stakes app first — one that's stateless and has no data
   to lose. Verify: anonymous request bounces to login, passkey login lands
   on the app, CrowdSec still triggers before auth, a known-bad request is
   still blocked, and the cookie works across subdomains.
5. Then gate the other two apps. Watch memory and proxy latency for a day.
6. Revisit the app with its own login later.

## Open questions

- How much memory does the auth proxy actually add, and is there enough
  headroom when the PDF app spikes? Measure, don't assume.
- Session lifetime and logout: how long should one passkey login last, and
  is a shared logout page worth it for one user?
- If the identity provider is down, existing sessions keep working until
  their cookie expires, but new logins can't complete. Is that acceptable for
  a one-person lab? Probably.

This is a few hours of work — a compose file, a dynamic middleware, one OIDC
client, a label per app — for a login wall over three apps that currently have
no auth at all. Worth doing; the only question is whether it's the OIDC proxy
or the simpler tool. I'll write it up once it's real.
