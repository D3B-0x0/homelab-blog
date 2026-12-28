---
title: "Switching Traefik to TLS-ALPN-01 and reissuing every cert"
description: "Why I moved Coolify's Traefik from HTTP-01 to TLS-ALPN-01, how the proxy flags live in Coolify's database, and the careful procedure for forcing a clean reissue of all six Let's Encrypt certificates without bricking the dashboard."
date: 2026-12-28
tags: [traefik, letsencrypt, tls, acme, coolify, selfhosting]
---

> **Replicate this if:** you run Traefik as your edge (Coolify manages one for
> me) and you want the ACME challenge to happen on 443 over TLS instead of
> relying on port 80. Two big caveats before you copy this: your hostnames
> must be **DNS-only** (TLS-ALPN-01 cannot validate through Cloudflare's
> proxy), and my proxy config lives in Coolify's database — if you run plain
> Traefik, edit your static config instead and skip the Coolify sections.
> Background: [the new stack post](/posts/2026-12-28-the-new-stack-coolify-gitops).

On 28 December I switched the rebuilt lab's edge from Let's Encrypt
HTTP-01 to **TLS-ALPN-01**, then forced every one of the six certificates
(dashboard + five apps) to be reissued under the new challenge. The switch
itself is two flags. The reissue is where the care is needed, because the
proxy is also the path to the Coolify dashboard and its API — stopping it
cuts the branch you're sitting on.

This post records the flags, the gotchas, and a procedure I could repeat
without looking anything up.

## Why switch at all?

HTTP-01 was working. Coolify ships with it: Traefik gets a token over
port 80 and Let's Encrypt fetches it on the same hostname. So this is a
preference, not a bug fix:

- **TLS-ALPN-01 validates on 443 during the TLS handshake.** The certificate
  authority connects to the same port the service is already served on and
  checks a special ALPN token. No extra token route on port 80, no
  interaction with HTTP→HTTPS redirects or other port-80 plumbing.
- **My records are DNS-only**, so Let's Encrypt reaches this VM directly (not
  Cloudflare), which TLS-ALPN-01 requires. The NSG already allows TCP 443
  inbound (plus 80 for the redirect and 443/UDP for HTTP/3).
- **It keeps challenge failure modes narrow.** With HTTP-01, an
  accidental redirect loop or catch-all router on port 80 can break
  renewal; with TLS-ALPN-01 the check is in Traefik's TLS stack on 443.

What it does **not** give you:

- **Wildcard certificates.** TLS-ALPN-01 can only validate a specific
  hostname, so `*.app.debsec.top` in DNS doesn't turn into a wildcard cert.
  Each hostname Traefik's routers reference gets its own certificate — six
  in my case. Wildcards still require DNS-01.
- **Compatibility with a CDN proxy.** If a hostname goes orange-cloud at
  Cloudflare, Let's Encrypt connects to Cloudflare, not to Traefik, and
  TLS-ALPN-01 fails. Keep TLS-ALPN-01 hostnames DNS-only (or switch to
  DNS-01 before proxying).
- **HTTP/3 involvement.** ACME's TLS-ALPN-01 runs over TCP 443; QUIC/HTTP/3
  on UDP 443 is separate and keeps working.

I kept port 80 open because Coolify's routers still redirect HTTP→HTTPS
with a 301; it's just not part of certificate validation anymore.

## Coolify stores the proxy flags in its database

Coolify's proxy isn't a compose file you edit. It is rendered from database
state, and the Traefik command line — plugin, access log, HTTP/3 flags, ACME
challenge — is stored there too. Change it through the UI/API/MCP
(`manage_proxy set_configuration` for MCP) and let Coolify recreate the
proxy. Hand-editing the generated `docker-compose.yml` under
`/data/coolify/proxy/` gets overwritten the next time Coolify renders it.

The original ACME flags looked like:

```text
--certificatesresolvers.letsencrypt.acme.httpchallenge=true
--certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=http
```

I replaced both with:

```text
--certificatesresolvers.letsencrypt.acme.tlschallenge=true
```

Everything else about the resolver — the email, the storage file
`/traefik/acme.json`, the entrypoint — stayed the same. (On the host,
storage is `/data/coolify/proxy/acme.json`.)

Before touching the proxy I saved the generated compose and the acme.json:

```text
/root/coolify-proxy-backup-20261228-tlsalpn/
  docker-compose.yml
  acme.json
```

Coolify also keeps its own rotating backups under
`/data/coolify/proxy/backups/` (and an `acme.json.backup-*` next to the
live file), which is reassuring for a control plane that claims your edge.

After `manage_proxy set_configuration` + restart of the proxy, the new
config was hashed as `46b56940ce5836ab18694d0f61ecedb1`, the proxy container
recreated healthy, reconnected to the Coolify network and all five app
networks, the CrowdSec bouncer reported live `last_pull`s again, and
Traefik's log was clean. Note that restarting the proxy briefly drops every
site — expected, but worth doing at a quiet moment.

### The button you must not press

Coolify's UI has a **"Reset proxy configuration"** button. It
force-regenerates the default proxy configuration: the HTTP-01 challenge
comes back, and custom flags — the CrowdSec plugin, the access log settings,
my added flags — can be dropped. There's also a code path
(`extractCustomProxyCommands`) that does **not** carry
`--certificatesresolvers.*` commands through a forced regeneration, which
makes an automatic regeneration a real risk if I ever pressed that button.

So: never click Reset. Edit the configuration via UI/API/MCP, then use
Restart Proxy. Since Coolify auto-update is enabled on this box (nightly
00:42 IST, backup-before-update on), checking the proxy flags after updates
is on my checklist — if the challenge flags vanish or the plugin goes
missing after an update, I'll know where to look first.

## The reissue: why and how

The switch alone is forward-looking: existing certificates stay valid
until their normal renewal (90 days). I didn't want to wait that long to
know TLS-ALPN-01 actually works. I also wanted to clean the slate: there
were two leftover certs for removed/old domains (`searx`, `web.app`) in
`acme.json`. I deleted those two through Coolify's UI around 14:35 IST,
then decided to clear all six live certs too and let Traefik reissue them
from scratch.

### The trap: the dashboard lives through the proxy

`https://deploy.debsec.top` is routed by `coolify-proxy`, and the Coolify
MCP endpoint is on the same hostname. The moment you stop `coolify-proxy`,
**the dashboard and the API you were using are unreachable**. Calling
`manage_proxy restart` from MCP while the proxy is down just gets you a
502. If you were doing this through Coolify's own UI you'd be stuck.

So do the stopping/starting over SSH (`ssh vps6` — IPv6 SSH is how I get in
when NetBird is off on my laptop):

```bash
# stop the proxy: dashboard + MCP are unreachable until it's back
docker stop coolify-proxy

# ... clear certificates (below) ...

# start the existing container; its runtime network attachments persist
docker start coolify-proxy
```

`docker start` of the existing container preserves the runtime networks
Coolify attached; a `docker rm`/recreate would not, so don't improvise
there.

### Clearing acme.json without deleting the account

`acme.json` holds the Let's Encrypt account (key, registration) and a
`Certificates` array per resolver. To force reissuance you want to keep the
**Account** and empty **Certificates** — Traefik then sees the ACME
resolver has no cert for each router's hostname and issues new ones on
startup.

Important details:

1. **Back it up again right before editing.** It contains your private
   keys; treat it like a secret. On my box it was already `root:root 600`.
2. **Stop the proxy first.** Otherwise Traefik keeps the certs in memory
   and may write them back to disk; your edit becomes a race. With it
   stopped, the file is stable.
3. **Keep the account block.** Wiping the whole file would make Traefik
   register a new ACME account and hit rate limits. Only empty the
   certificate lists.

A tiny helper (I ran it over SSH on the host, with the proxy stopped):

```python
#!/usr/bin/env python3
# /tmp/clear-acme-certs.py — empty Certificates, keep Account
import json, pathlib
p = pathlib.Path("/data/coolify/proxy/acme.json")
data = json.loads(p.read_text())
for resolver, body in data.items():
    if isinstance(body, dict) and "Certificates" in body:
        print(resolver, "clearing", len(body["Certificates"] or []), "certs")
        body["Certificates"] = []
p.write_text(json.dumps(data, indent=2))
```

I saved a copy of the pre-edit file to
`/root/coolify-proxy-backup-20261228-acme-clear/acme.json.20261228T093728Z`
before running it. (Don't print the file contents — those are private
keys.)

Then `docker start coolify-proxy`.

### The result

Starting the proxy with an empty certificate list and six hostnames'
routers made Traefik request a cert for each hostname via TLS-ALPN-01. All
six came back in about **20 seconds**:

- brand-new serial numbers on all six certificates
- `notBefore` of Dec 28 08:39 UTC (Let's Encrypt backdates by an hour, so
  that's expected; the reissue happened around 15:08 IST)
- expiry **2027-03-28**
- the dead domains did not come back — no router exists for them anymore

Verification, from the outside and from the host:

```bash
# status codes per host
for h in deploy.debsec.top search.app.debsec.top draw.app.debsec.top \
         tools.app.debsec.top auth.app.debsec.top pdf.app.debsec.top; do
  printf '%-26s ' "$h"
  curl -s -o /dev/null -w '%{http_code}\n' "https://$h"
done

# certificate issuer, dates, serial
echo | openssl s_client -connect search.app.debsec.top:443 \
  -servername search.app.debsec.top 2>/dev/null |
  openssl x509 -noout -issuer -dates -serial

# HTTP redirect + HTTP/3 advertisement
curl -sI http://search.app.debsec.top | head -n 3            # 301 -> https
curl -sI --http3-only https://search.app.debsec.top | head -n 5
#   HTTP/3 200, alt-svc: h3=":443"; ma=2592000

stat -c '%a %U:%G %n' /data/coolify/proxy/acme.json           # 600 root:root
```

Observed after the reissue:

- `deploy.debsec.top` → **302** to `/login`; the five apps → **200**
- HTTP→HTTPS gives **301** on every hostname
- IPv4 and IPv6 both serve; **HTTP/3 works over both** (`curl --http3-only`
  returned HTTP/3 200 with `alt-svc: h3=":443"; ma=2592000`)
- all six certs show the new issuance window and expired 2027-03-28

Everything checked out with the same cert set — no fallback to a stale
HTTP-01 cert anywhere.

## What I learned

- **The proxy is the control plane's front door.** With Coolify, stopping
  `coolify-proxy` also kills the dashboard and MCP. Have SSH ready (in my
  case IPv6-only SSH) and use `docker start`, not the Coolify API you're
  cutting off.
- **ACME flags are part of a larger database-held config.** They don't
  live in Git; treat backups and post-update verification accordingly, and
  don't trust a UI button named "Reset".
- **Forcing reissuance is a stop/clear/start operation.** Stop the proxy,
  keep the account, empty the certificate arrays, start. A running Traefik
  can write in-memory certs back; a stopped one can't.
- **TLS-ALPN-01 is simple but picky.** DNS-only hostnames, no wildcards,
  one cert per name, TCP 443 reachable. QUIC is unrelated.
- **`acme.json` is a secret file.** 600 root, backups included; don't paste
  it into a gist or the repo. The blog gets the procedure, not the keys.

## Next

- Add certificate-expiry monitoring; the current certs expire 2027-03-28
  and I want an alert well before then.
- Keep an eye on Coolify proxy configuration after auto-updates (flag/hash
  check) so a regeneration can't silently drop TLS-ALPN-01, the plugin, or
  the access log.
- Add HSTS at the proxy once I'm sure every app hostname behaves over
  HTTPS.
- The forward-auth [SSO idea](/posts/2026-12-28-stack-idea-sso-forward-auth)
  is unaffected by TLS-ALPN-01: challenge happens during the TLS handshake,
  before any HTTP middleware runs.
