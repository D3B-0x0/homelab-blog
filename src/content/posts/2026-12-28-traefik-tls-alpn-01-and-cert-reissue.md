---
title: "Switching Traefik to TLS-ALPN-01 and reissuing every cert"
description: "Why I moved Coolify's Traefik from HTTP-01 to TLS-ALPN-01, how the proxy flags live in Coolify's database, and how to force a clean certificate reissue without locking yourself out of the dashboard."
date: 2026-12-28
tags: [traefik, letsencrypt, tls, acme, coolify, selfhosting]
cover: "/images/posts/2026-12-28-traefik-tls-alpn-01-and-cert-reissue.svg"
coverAlt: "Illustration of two servers shaking hands over a TLS padlock and certificate"
---

I switched my lab's edge from Let's Encrypt **HTTP-01** to **TLS-ALPN-01**,
then forced every certificate to reissue under the new challenge. The switch
itself is small. The reissue is where the care is needed, because the proxy
is also the path to the Coolify dashboard and its API — stopping it cuts the
branch you're sitting on.

This is the general approach and the traps, not a copy of my live config.
Check the current Traefik/Coolify docs for exact flag names and paths.

> **Replicate this if:** you run Traefik as your edge (Coolify manages one for
> me) and you want the ACME challenge to happen on 443 over TLS instead of
> relying on port 80. Caveats before you copy: hostnames using TLS-ALPN-01 must
> be **DNS-only** (it cannot validate through a CDN proxy), and Coolify stores
> its proxy config in its database — edit it through the UI/API, not by hand.

## Why switch?

HTTP-01 works fine: the proxy serves a token on port 80 and the CA fetches it.
TLS-ALPN-01 instead validates during the TLS handshake on **443**, on the same
port the site is already served on.

The attraction is fewer moving parts:

- No dependency on a port-80 token route or redirect handling for renewals.
- The check happens in Traefik's TLS stack on the same port as the service.
- It narrows the failure modes: a catch-all router or redirect loop on port 80
  can break HTTP-01 renewals; TLS-ALPN-01 doesn't use that path.

What it does **not** give you:

- **Wildcard certificates.** TLS-ALPN-01 validates one hostname at a time.
  A wildcard DNS record doesn't become a wildcard cert; each hostname still
  needs its own certificate. Wildcards require DNS-01.
- **Compatibility with a CDN proxy.** If a hostname is orange-clouded, the CA
  connects to the CDN, not to Traefik, and TLS-ALPN-01 fails. Either keep
  those hostnames DNS-only or move to DNS-01 before proxying.
- **Any effect on HTTP/3.** ACME's TLS-ALPN-01 runs over TCP 443; QUIC/HTTP/3
  on UDP 443 is separate and keeps working.

I kept port 80 open because the proxy still redirects HTTP→HTTPS with a 301;
it's just not part of certificate validation anymore.

## Coolify stores proxy flags in its database

Coolify renders its proxy from database state. The Traefik command line —
ACME challenge, plugins, access log, HTTP/3 flags — lives there too. Change
settings through the UI/API and let Coolify recreate the proxy. Hand-editing
the generated compose file under Coolify's proxy directory gets overwritten
the next time it renders.

Conceptually, you replace the HTTP-challenge option with the TLS-challenge
option on the same resolver (the ACME email, storage file and entrypoint stay
the same). Before touching anything, back up:

- the generated proxy compose/config, and
- the ACME storage file (`acme.json`), which contains private keys — treat
  it like a secret.

Coolify also keeps rotating proxy backups; verify they exist.

Restarting the proxy briefly drops every site. Do it at a quiet moment and
check that the proxy reconnects to the control plane and every app network,
that the security middleware still polls, and that the logs are clean.

### The button you must not press

Coolify's UI has a **"Reset proxy configuration"** button. It force-regenerates
the default proxy configuration: the default ACME challenge returns and
custom flags — the CrowdSec plugin, access-log settings, extra flags — can be
dropped. There are code paths that do not carry custom resolver commands
through a forced regeneration. **Don't click Reset.** Edit the configuration
through the UI/API, then use Restart Proxy.

If auto-updates are enabled on your instance, check the proxy flags after
updates. If the challenge or plugin vanishes, that's the first place to look.

## Forcing a clean reissue

Switching the challenge only affects future renewals — existing certificates
stay valid until their normal renewal window. If you want to know TLS-ALPN-01
actually works now, you have to force a reissue.

### The trap: the dashboard lives through the proxy

Your Coolify dashboard and API are routed by the proxy. The moment you stop
the proxy, **the dashboard and the API you were using are unreachable**.
Calling "restart proxy" from the API while it's down just fails. If you were
driving the change from the UI, you'd be stuck.

So do the stop/start over SSH, with an out-of-band shell ready:

1. stop the existing proxy container;
2. edit the ACME storage file;
3. start the existing proxy container.

Use `docker stop`/`docker start` on the existing container: its runtime
network attachments persist. Removing and recreating it by hand can lose the
networks Coolify attached.

### Clearing certificates without deleting the ACME account

`acme.json` holds the ACME **account** (key, registration) and the
**certificates** per resolver. To force reissuance you want to keep the
account and empty the certificate lists.

Important details:

1. **Back it up right before editing.** It contains your private keys; keep
   permissions restricted (`root` only) and never paste it into a repo, gist
   or blog post.
2. **Stop the proxy first.** Otherwise Traefik keeps the old certs in memory
   and may write them back, making your edit a race.
3. **Keep the account block.** Wiping the whole file forces a new ACME account
   registration and can hit CA rate limits.
4. **Only clear resolver entries that have a `Certificates` list.** Don't
   assume the file structure; inspect keys first.

A small helper script is enough: load the JSON, for each resolver body that
has a `Certificates` key set it to an empty list, write it back. Then start
the proxy.

### What should happen

On startup Traefik sees routers for hostnames with no certificate and
requests one for each via TLS-ALPN-01. A few seconds later the new certs are
written to storage.

Verify from the outside and the host:

- every hostname answers with the expected status (dashboard redirect, apps);
- the certificate issuer, dates and serial have changed;
- HTTP still redirects to HTTPS with a 301;
- HTTP/3 still advertises and answers over both IPv4 and IPv6 if you run it;
- the ACME storage file has restricted permissions;
- dead/old hostnames do not get reissued (no router, no cert).

## What I learned

- **The proxy is the control plane's front door.** With Coolify, stopping the
  proxy also kills the dashboard and API. Have SSH ready and use `docker
  start` on the existing container, not the API you're cutting off.
- **ACME flags are part of a larger database-held config.** They don't live in
  Git; back them up and verify after updates. Don't trust a UI button named
  "Reset".
- **Forcing reissuance is stop → keep account → clear certs → start.** A
  running Traefik can write in-memory certs back; a stopped one can't.
- **TLS-ALPN-01 is simple but picky.** DNS-only hostnames, no wildcards, one
  cert per name, TCP 443 reachable.
- **`acme.json` is a secret file.** 600 root, backups included; the blog gets
  the procedure, not the keys.

## Next

Add certificate-expiry monitoring — I want an alert well before renewal, not
a surprise. Keep an eye on the proxy configuration after updates so a
regeneration can't silently drop TLS-ALPN-01, the security plugin or the
access log. Add HSTS once every app hostname behaves over HTTPS. See also
[the new stack post](/posts/2026-12-28-the-new-stack-coolify-gitops) and the
[forward-auth SSO idea](/posts/2026-12-28-stack-idea-sso-forward-auth).
