# links-agent

The redirect Worker. It turns `example.com/l/<slug>` or `go.example.com/<slug>`
into a 302 as fast as Cloudflare can manage: one KV read, then a redirect. The
click is written to D1 and Analytics Engine in `waitUntil`, after the response
has already been handed back to the visitor.

The dashboard that creates and reports on these links is a separate Worker in
[`lordbagel42/simple-link-shortener`](https://github.com/lordbagel42/simple-link-shortener).
Start there — it owns the schema, the migrations, and the shared package this
repository installs. This Worker is a thin shell around it: routing, bindings,
and a `fetch` handler.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lordbagel42/links-agent)

Read [Deploy](#deploy) before you press it. The build needs a token, and the
bindings need to point at the dashboard's D1 and KV rather than at fresh ones.

## Why this is its own Worker

Redirects and the dashboard want opposite things from Cloudflare, and placement
is a per-Worker setting — so the only way to have both is to have two Workers.

| | `links-redirect` (here) | `links` (dashboard) |
| --- | --- | --- |
| Serves | `example.com/l/*`, `go.example.com/*` | `links.example.com/*` |
| Placement | **Edge** — nearest the visitor | **Smart** — nearest D1 |
| Bundle | ~23 KiB (8 KiB gzip) | ~3.4 MiB (620 KiB gzip) |

The dashboard makes several D1 round trips per page, so Smart Placement is a
clear win there. A redirect makes none on the response path, so Smart Placement
would only add the distance from the visitor to D1's region.

This Worker also skips `nodejs_compat`, static assets, and every dependency the
dashboard needs. It reaches D1 through raw prepared statements rather than
Drizzle — on a path whose whole job is speed, bundle size is isolate start-up
time.

None of this is required to run a shortener. The dashboard resolves short links
on its own, through the same code. This Worker just does it faster.

## What it handles

| Request | Result |
| --- | --- |
| `example.com/l/<slug>` | KV lookup, 302, click logged via `waitUntil` |
| `go.example.com/<slug>` | Same, at the root of a dedicated host |
| `go.example.com/l/<slug>` | Also works — the prefix is accepted everywhere |
| `go.example.com/` | Bounces to the dashboard |
| `/healthz` | `200 ok`, answered before slug matching so it can't be eaten as a slug |
| Anything else | 404 |

Beyond the plain case, the same code path handles everything the dashboard can
configure on a link:

- **Targeting rules** — country, continent, device, OS, language or referring
  domain, evaluated in order against the same KV record. First match wins.
- **UTM tags and query forwarding** — appended to the destination before the
  redirect, with the destination's own parameters left alone.
- **Password protection** — a self-contained HTML form, served from the edge
  with no app bundle behind it. A correct `POST` verifies PBKDF2 and answers
  303 so the follow-up is a GET.
- **Expiry, click caps and disabled links** — 410, or a 302 to the link's
  fallback URL when it has one. Caps are enforced against the D1 counter after
  the click and pushed back into KV, so a few clicks can slip past the limit
  while colos catch up.
- **Redirect status** — `301`, `302`, `307` or `308`, per link.
- **Click recording** — geo, network, ASN, TLS, colo, device, browser,
  referrer, language, UTM tags and the raw IP, written to D1 and mirrored into
  Analytics Engine when that binding exists.

A KV miss is not a 404. It falls back to D1, answers the visitor, and
repopulates the cache in the background, so the cache heals itself after an
eviction or a restored database.

## Shared code

The resolution logic is **not** duplicated here. It comes from
`@lordbagel42/links-core`, published to GitHub Packages from the dashboard
repository (`packages/links-core`).

GitHub Packages has no anonymous access, even for public packages, so
installing needs a token with `read:packages`:

```sh
export NODE_AUTH_TOKEN=ghp_…   # a PAT with read:packages
npm install
```

`.npmrc` already points the `@lordbagel42` scope at `npm.pkg.github.com` and
reads the token from that variable, so nothing secret is committed. CI needs
`NODE_AUTH_TOKEN` set as a build environment variable.

When the shared core changes, release it from the dashboard repository and bump
the version here.

## Deploy

Deploy the dashboard first. It creates the D1 database and KV namespace, owns
the migrations, and publishes the package this repository installs.

### With the button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lordbagel42/links-agent)

Cloudflare clones this repository into your account and sets up Workers Builds.
Four things need your attention, and two of them will fail the build if you
skip them:

1. **Add `NODE_AUTH_TOKEN` to the build settings.** A PAT with `read:packages`.
   Without it `npm install` cannot fetch `@lordbagel42/links-core` and the
   build stops there.
2. **Repoint the bindings.** The deploy flow offers to create a new D1 database
   and KV namespace. This Worker must use the *dashboard's* — one set of links,
   two readers — so put the dashboard's `database_id` and KV `id` into
   `wrangler.jsonc`.
3. **Set your own routes.** `wrangler.jsonc` ships with `raygen.dev` routes.
   Deploying to a zone you don't own fails.
4. **Match the `vars` to the dashboard's.** `SHORT_HOSTS`, `SHORT_PREFIX` and
   `APP_URL` have to agree with the other Worker, or the two will disagree
   about what counts as a slug.

### By hand

```sh
export NODE_AUTH_TOKEN=ghp_…
npm install
npm run deploy
```

## Configuration

Everything below lives in the same Cloudflare account as your zone. Custom
domains cannot cross accounts, so this Worker has to be deployed there too.

| Binding | Resource |
| --- | --- |
| `DB` | D1 `link-shortener` — the dashboard's database |
| `LINKS` | KV `link-shortener-LINKS` — the dashboard's namespace |
| `CLICKS_AE` | Analytics Engine `CLICKS_AE`, optional |

D1 migrations are owned by the dashboard repository. This Worker only reads the
schema, it never changes it, which is why there is no `migrations_dir` here.

| Variable | Meaning |
| --- | --- |
| `SHORT_HOSTS` | Comma-separated hosts that serve slugs at their root and nothing else |
| `SHORT_PREFIX` | Path prefix that serves slugs on every host (`/l`) |
| `APP_URL` | Where the bare short domain sends people |

### Routes

```jsonc
"routes": [
  { "pattern": "go.example.com", "custom_domain": true },
  { "pattern": "example.com/l/*", "zone_name": "example.com" }
]
```

`example.com/l/*` is a zone route scoped to one path rather than a custom
domain, which would claim the whole hostname. Cloudflare dispatches to the most
specific matching route, so an existing `example.com/*` route keeps every path
except `/l/*`.

`workers_dev` is off, so there is no `*.workers.dev` URL.

## Development

```sh
npm install
npm run dev        # wrangler dev on port 5174
```

| Script | Does |
| --- | --- |
| `npm run dev` | Run locally against local D1 and KV |
| `npm run check` | Typecheck |
| `npm run build` | Dry-run bundle into `dist/`, to check size |
| `npm run deploy` | Deploy to Cloudflare |
| `npm run cf-typegen` | Regenerate binding types after editing `wrangler.jsonc` |

The dashboard resolves short links with the same code at
`localhost:5173/l/<slug>`, so for most changes you only need that one process.
Run this one when you are working on routing, bundle size, or the redirect path
itself.
