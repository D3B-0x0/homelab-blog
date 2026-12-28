---
title: "Stack idea: SSO in front of every app"
description: "Three of my five apps have no login at all. The plan: Traefik forwardAuth + oauth2-proxy in front of them, with Pocket-ID as the passkey identity provider — plus the memory math that rules out Authentik on a 4 GB VPS."
date: 2026-12-28
tags: [sso, pocket-id, oauth2-proxy, traefik, forwardauth, selfhosting, homelab]
---

> **Status:** this is a design sketch, not something I've deployed yet. The
> memory numbers and Traefik setup are from the live box; the oauth2-proxy
> flags were checked against the 7.15.x docs on 2026-12-28, but I haven't
> watched the cookie dance happen for real. **Replicate this if:** you already
> run an OIDC identity provider and a Traefik edge and want a login wall in
> front of apps that don't have one.

## The hole

The new stack has five apps. Stirling-PDF has its own login. Pocket-ID is a
login. The other three — SearXNG, Excalidraw, IT-Tools — have **no
authentication at all**. They sit behind CrowdSec, which helps with bots and
probes, but CrowdSec is not an auth layer: anyone who finds
`draw.app.debsec.top` can use it.

The Stirling-PDF default-credential incident on 2026-12-27 is why I started
thinking about this. That was an app *with* a login that still had a bad
default. Apps with *no* login are one URL guess away from being found by the
same scanners.

Pocket-ID is already deployed at `auth.app.debsec.top`: passkey login, one
admin account, signups disabled, OIDC discovery live. Right now nothing uses
it except its own login — it's the identity provider waiting for a reason.
This is the reason.

## What forward-auth is (short version)

Traefik has a `forwardAuth` middleware: before proxying a request to an app,
it makes a subrequest to an auth endpoint and forwards some of the original
request's headers. If the auth endpoint says yes (2xx), the request continues
to the app. If it says no, the auth endpoint's response — a redirect to login,
a 401, a 403 — goes straight back to the browser.

```text
browser ──▶ Traefik router for draw.app.debsec.top
              │
              ├─ crowdsec@file  (bans, captcha, AppSec)
              ├─ auth@file      (forwardAuth → oauth2-proxy :4180)
              │      ├─ valid session cookie → 202, continue
              │      └─ no session → 302 to /oauth2/start → Pocket-ID passkey
              ▼
         excalidraw container
```

The app never learns about login; it just stops receiving anonymous requests.
One session cookie scoped to `.app.debsec.top` covers every gated hostname.

Pocket-ID alone can't do this. It is an **OIDC provider**, not a
forward-auth proxy. It has no endpoint for a reverse proxy to call to answer
"is this browser logged in?". You need something that speaks OIDC to
Pocket-ID *and* answers Traefik's forwardAuth subrequest.

## Three ways to build it

### 1. Traefik native forwardAuth + oauth2-proxy (preferred)

[oauth2-proxy](https://oauth2-proxy.github.io/oauth2-proxy/) is the mature
option: it acts as an OIDC client with a generic provider, keeps a signed
session cookie, and answers the forward-auth endpoint. Pocket-ID is the IdP
behind it.

- **Resource cost:** one small Go container, no database. I haven't measured
  it on this box yet, but it's a tens-of-MB service, not a platform.
- **Fit:** uses the Pocket-ID deployment I already have and maintain. One
  more app stack in the private repo, no host port — only Traefik talks to it.
- **Cost:** more configuration than Tinyauth: cookie domain, redirect URL,
  client ID/secret in Pocket-ID, `authResponseHeaders`.

Sketch of the moving parts:

**New app stack** in the private homelab repo — `configs/oauth2-proxy/compose.yaml`,
deployed by Coolify like the others. It carries the CrowdSec label, exposes
4180 internally (never a host port), and Traefik reaches it by service name
on the Docker network Coolify attaches (never an IP — containers get new
ephemeral addresses on recreate):

```yaml
services:
  oauth2-proxy:
    image: quay.io/oauth2-proxy/oauth2-proxy:<pinned-tag>
    restart: unless-stopped
    expose:
      - "4180"
    environment:
      # client id/secret and cookie secret come from Coolify env, not Git
      OAUTH2_PROXY_PROVIDER: oidc
      OAUTH2_PROXY_OIDC_ISSUER_URL: https://auth.app.debsec.top
      OAUTH2_PROXY_CLIENT_ID: "<from Pocket-ID>"
      OAUTH2_PROXY_CLIENT_SECRET: "<from Pocket-ID>"
      OAUTH2_PROXY_COOKIE_SECRET: "<32-byte random, Coolify env>"
      OAUTH2_PROXY_EMAIL_DOMAINS: "*"          # one account exists anyway
      OAUTH2_PROXY_COOKIE_DOMAINS: .app.debsec.top
      OAUTH2_PROXY_WHITELIST_DOMAINS: .app.debsec.top
      OAUTH2_PROXY_REDIRECT_URL: https://sso.app.debsec.top/oauth2/callback
      OAUTH2_PROXY_HTTP_ADDRESS: 0.0.0.0:4180  # default is 127.0.0.1:4180
      OAUTH2_PROXY_REVERSE_PROXY: "true"
      OAUTH2_PROXY_TRUSTED_PROXY_IPS: 10.0.0.0/8  # Docker network pool, not a container IP
      OAUTH2_PROXY_UPSTREAMS: static://202
      OAUTH2_PROXY_SET_XAUTHREQUEST: "true"
      OAUTH2_PROXY_COOKIE_SECURE: "true"
      OAUTH2_PROXY_COOKIE_HTTPONLY: "true"
    labels:
      - "coolify.traefik.middlewares=crowdsec@file"
```

A few of those flags are not optional:

- `OAUTH2_PROXY_HTTP_ADDRESS` — the default binds `127.0.0.1:4180` *inside*
  the container, where Traefik cannot reach it.
- `OAUTH2_PROXY_EMAIL_DOMAINS: "*"` — oauth2-proxy requires an email-domain
  allowlist. There's exactly one Pocket-ID account, so `*` is fine here; on a
  multi-user IdP list your real domain instead.
- `OAUTH2_PROXY_REVERSE_PROXY` — without it, X-Forwarded-* headers are ignored
  and redirects come out wrong. The 7.15 docs also warn that
  `--reverse-proxy` trusts the forwarded headers from *any* source unless you
  set `--trusted-proxy-ip`; I'd point it at Docker's network pool
  (`10.0.0.0/8` from the daemon's pool config), not at 0.0.0.0/0.
- `OAUTH2_PROXY_COOKIE_SECURE` / `HTTPONLY` are true by default, but I'd set
  them explicitly in a session cookie that's shared across subdomains.
- `OAUTH2_PROXY_UPSTREAMS: static://202` (the `--upstream` flag is list-typed,
  so the env var is plural) — makes oauth2-proxy answer "202" for
  authenticated requests. Combined with the forwardAuth address below, that
  is all it needs to do; it never proxies app traffic.

Its public hostname would be `sso.app.debsec.top` (Pocket-ID owns `auth.`),
routed by Coolify/Traefik to the same container so the browser can reach
`/oauth2/start`, `/oauth2/callback`, `/oauth2/sign_in`, and `/oauth2/sign_out`.
In Pocket-ID, register one OIDC client whose redirect URI is
`https://sso.app.debsec.top/oauth2/callback`. If Pocket-ID supports PKCE,
set `--code-challenge-method=S256` too.

**A Traefik dynamic file** on the host — runtime state, like the CrowdSec
plugin file, in `/data/coolify/proxy/dynamic/`:

```yaml
# /data/coolify/proxy/dynamic/forward-auth.yaml
http:
  middlewares:
    auth:
      forwardAuth:
        address: http://oauth2-proxy:4180/
        trustForwardHeader: true
        authResponseHeaders:
          - X-Auth-Request-User
          - X-Auth-Request-Email
```

The address matters. Pointing forwardAuth at `/oauth2/auth` makes it return
only 202 or 401, so an unauthenticated browser gets a bare 401 unless you add
a Traefik `errors` middleware to rewrite it to a redirect. Pointing at `/`
with `--upstream=static://202` (the pattern in oauth2-proxy's Traefik guide)
lets oauth2-proxy itself issue the redirect to Pocket-ID. If I later want
identity headers forwarded to apps, the `/oauth2/auth` + `errors` shape is
where `--set-xauthrequest=true` and `authResponseHeaders` come into play; on
the `/` shape I'd verify the 202 actually carries them before depending on
it.

(On Traefik v3.8, `trustForwardHeader` is deprecated in favour of
entrypoint-level `forwardedHeaders.trustedIPs`, which Coolify's proxy already
sets for the Cloudflare ranges. Setting it to `true` silences the startup
warning and keeps the current behaviour.)

**A label change** on a gated app:

```yaml
labels:
  # before:
  # - "coolify.traefik.middlewares=crowdsec@file"
  - "coolify.traefik.middlewares=crowdsec@file,auth@file"
```

Order matters: CrowdSec stays first so bots, banned IPs and AppSec are dealt
with before the auth service sees a request.

On the routers this becomes something like
`gzip-no-media,crowdsec@file,auth@file`. An unauthenticated request should
end up at Pocket-ID, come back with a session cookie for `.app.debsec.top`,
and land on the app. The app's own logs will show a normal first request from
the proxy; it never sees the login.

### 2. Tinyauth (the lightweight alternative)

[Tinyauth](https://github.com/steveiliop56/tinyauth) (latest v5.2.0, Sep
2026) is an OpenID Certified Basic OP — certified at v5.1.0 on 2026-06-25 —
supports OAuth, LDAP, access controls, and a standalone auth server, and has
an explicit Traefik forwardauth example pointing at `/api/auth/traefik`. It's
one small container and much less pretend-enterprise than Authentik.

Why I'm not leaning toward it right now:

- It would be **its own login** (users in env/`TINYAUTH_AUTH_USERS` or its
  OAuth config), duplicating Pocket-ID instead of using the passkey IdP
  already running. Then I'd have two identity systems to maintain for one
  person's homelab.
- The project is young — its own README notes it's maintained by a single
  maintainer as of 2026-10-30, active development, config may change. Fine
  for what it is, but not my first pick when a maintained alternative plugs
  into the IdP I already trust.
- AGPLv3 (fine for self-hosting, just noting).

If Pocket-ID + oauth2-proxy turns out to be a pain to wire, Tinyauth is the
fallback: a single container and labels, no OIDC round-trip.

### 3. Authentik (ruled out by arithmetic)

Authentik is the full platform answer. In the 2026.11 release it's three
containers — server (including the embedded outpost), worker, and Postgres
(Redis is no longer required) — with documented minimums of 2 CPU and 2 GB
RAM, idling somewhere around 0.8–1.4 GB.

The box: `Standard_B2als_v2`, 2 vCPU and ~3.9 GiB RAM. Current idle memory
is ~2.2 GiB used, leaving roughly **1.6 GiB free** (plus a 4 GiB swapfile,
which is not a memory tier I want to rely on). Stirling-PDF alone has
`mem_limit: 4g` and can spike; Coolify is ~580 MiB. Authentik's idle floor
would consume most of the headroom before it authenticates a single request.
It fails the resource test before any security comparison: **too heavy for
this VPS**. No.

## The rest of the design

**Never gate these:** `deploy.debsec.top` (the recovery path — its router
intentionally has no CrowdSec middleware today; adding auth there would
just replace one lockout with another), `auth.app.debsec.top` (Pocket-ID;
gating the IdP is how you get a login page that redirects to a login page
forever), and the oauth2-proxy hostname itself. If the auth service is down,
a forwardAuth request fails closed — Traefik returns an error rather than
letting the request through — which is why the ungated dashboard and
SSH-over-IPv6 matter.

**Cookies:** one cookie on `.app.debsec.top` from oauth2-proxy means logging
in once at `sso.app.debsec.top` covers search/draw/tools. It's a session
cookie shared across every gated subdomain, so `Secure` and `HttpOnly` are
non-negotiable, and the cookie secret lives in Coolify env/secrets, never in
the repo. Default cookie session storage (no Redis) is plenty for one user.
Pocket-ID's own session cookie stays on `auth.app.debsec.top`. Signing out is
`/oauth2/sign_out` — that clears oauth2-proxy's cookie, not the Pocket-ID
session, unless the sign-out redirect is wired to Pocket-ID's end-session
endpoint.

**TLS-ALPN-01 is unaffected.** The ACME challenge happens in the TLS
handshake before any HTTP middleware runs, and `auth@file` adds no HTTP path
that ACME needs. No certificate churn.

**Blast radius / escape hatch:** if the forward-auth config is wrong, every
gated app returns redirects or 500s. Recovery is: SSH in, edit or empty the
dynamic middleware file (or revert the label commit — GitOps means removing
`auth@file` from one compose file and pushing), then restart the gated
container or the proxy. Test with one app first. Back up the dynamic dir
before touching it; it's not in Git.

**Don't gate Stirling yet.** It has its own working login; putting SSO in
front gives a double login unless the app's own auth is turned off, and I
haven't read enough about its auth modes to trust turning it off. Later
problem.

**SearXNG's `limiter: false`** is a little easier to live with once search
sits behind a login: the limiter was already off to avoid datacenter-IP rate
limiting, and CrowdSec still protects the edge. A single-user instance behind
passkeys doesn't get more exposed by skipping the limiter.

**What about access control?** oauth2-proxy can forward
`X-Auth-Request-User` / `X-Auth-Request-Email` to apps that understand them
(none of mine do today), and Pocket-ID can carry group claims later if I
want per-app rules. For now it's a one-user gate: logged in or not.

**What about API or health-check paths?** Nothing on the three apps is a
machine-to-machine API, so no bypass routes are needed yet. If one appears,
`--skip-auth-route` is the escape hatch — but get the path matching right,
because a sloppy skip rule is an auth bypass.

## Rollout order

1. Deploy the `oauth2-proxy` stack via Coolify from the private repo; secrets
   in Coolify env; check memory before/after.
2. Register the OIDC client in Pocket-ID with the
   `https://sso.app.debsec.top/oauth2/callback` redirect URI; test
   login/logout on the proxy's own host.
3. Add the dynamic `auth@file` middleware on the host (back up the dynamic
   dir first).
4. Gate **IT-Tools** first — stateless, lowest stakes. Verify: anonymous
   request → bounce → passkey → app loads; CrowdSec ban/captcha still
   triggers before auth; `/.env` still 403; cookie works across
   `tools.app.debsec.top`.
5. Then Excalidraw and SearXNG. Watch memory and Traefik latency for a day.
6. Revisit Stirling's native login later.

## Open questions

- How much RSS does oauth2-proxy actually add, and is the existing ~1.6 GiB
  headroom enough with Stirling's spike? (Measure, don't assume.)
- Session lifetime and logout: how long should one passkey login last, and
  is a shared logout page even worth it for one user?
- If Pocket-ID is down, existing oauth2-proxy sessions keep working until
  their cookie expires, but new logins can't complete. Pocket-ID's data volume
  is backed up to B2 daily; the dashboard + SSH stay open; is that enough
  for a one-person lab? Probably yes.
- Could future apps need API tokens that bypass browser SSO? None do right
  now; revisit when one exists.

This is a few hours of work (a compose file, a dynamic YAML, one OIDC client,
a label per app) for a login wall over three apps that currently have no auth
at all. Worth doing; the only question is whether it's oauth2-proxy or a
simpler tool. I'll write it up once it's real.
