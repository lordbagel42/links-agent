# links-agent

The redirect Worker. `example.com/l/<slug>` and `go.example.com/<slug>` become a
302 in one KV read; the click is written to D1 and Analytics Engine in
`waitUntil`, after the response is gone.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/lordbagel42/links-agent)

Deploy [`simple-link-shortener`](https://github.com/lordbagel42/simple-link-shortener)
first — it's the dashboard, and it owns the D1 database, the migrations, and the
`@lordbagel42/links-core` package this repo installs. Everything here is
routing, bindings and a `fetch` handler; aliases, patterns and previews all sit
behind `resolveShortLink`.

Splitting it out buys placement: this Worker runs at the edge nearest the
visitor, the dashboard runs near D1, and placement is a per-Worker setting. It
also drops `nodejs_compat`, static assets and Drizzle, which is what takes the
bundle from 203 KiB to 23 KiB. Not required — the dashboard resolves short links
on its own.

## Routing

| Request | Result |
| --- | --- |
| `example.com/l/<slug>` | KV lookup, 302, click logged via `waitUntil` |
| `go.example.com/<slug>` | Same, at the root of a dedicated host |
| `go.example.com/l/<slug>` | Also works — the prefix is accepted everywhere |
| `go.example.com/f/<anything>` | A pattern slug, if one claims the path |
| `go.example.com/` | The Linktree-style profile page, or a bounce to the dashboard |
| `/healthz` | `200 ok`, answered before slug matching |
| Anything else | 404 |

It handles everything the dashboard can configure on a link: targeting rules
(country, continent, device, OS, language, referrer — first match wins), UTM
tags, query forwarding, password unlock (PBKDF2, form served from the edge, 303
on success), expiry and click caps (410, or a 302 to the fallback URL), and
per-link redirect status. A KV miss falls back to D1, answers the visitor, and
repopulates the cache in the background.

A link can answer to several slugs. Each is a separate KV key holding a full
copy of the record, so an alias costs the same single read as the primary — this
Worker can't tell them apart and doesn't need to.

Pattern slugs (`f/:form`, `docs/*`) are the one thing that can't be found by key.
They live in a single KV value listing every pattern in precedence order, read
only when an exact lookup misses on a multi-segment path. Patterns always start
with a literal segment, so one-segment links never touch it. Whatever a pattern
captures is substituted into the destination.

Chat clients and crawlers may get an HTML Open Graph card instead of a redirect,
depending on the link's preview setting — the destination's own tags, fetched
once and cached in KV, or a branded card. A `target` preview that can't be
fetched falls back to the redirect. Previews aren't counted as clicks.

The host's root serves a Linktree-style **profile page** — an avatar, bio,
social-icon row and a list of link buttons, all configured from the dashboard's
Profile tab. It's mirrored into KV like every link record, so rendering it is
the same single KV read a redirect costs: no D1, no app bundle. When nothing is
published, the root falls back to bouncing to the dashboard.

## Setup

Installing needs a `read:packages` token — GitHub Packages has no anonymous
read, even for public packages. `.npmrc` already points the `@lordbagel42`
scope at `npm.pkg.github.com`.

```sh
export NODE_AUTH_TOKEN=ghp_…
npm install
npm run deploy
```

Deploying with the button needs four fixes, and the first two will fail the
build:

1. Add `NODE_AUTH_TOKEN` to the Workers Builds environment variables.
2. Point `DB` and `LINKS` at the dashboard's D1 and KV, not the fresh ones the
   deploy flow offers. One set of links, two readers.
3. Replace the routes — they ship pointed at `raygen.dev`.
4. Match `SHORT_HOSTS`, `SHORT_PREFIX` and `APP_URL` to the dashboard's, or the
   two Workers will disagree about what counts as a slug.

## Configuration

| Binding | Resource |
| --- | --- |
| `DB` | D1 `link-shortener` — the dashboard's |
| `LINKS` | KV `link-shortener-LINKS` — the dashboard's |
| `CLICKS_AE` | Analytics Engine `CLICKS_AE`, optional |

Migrations belong to the dashboard repo. This Worker reads `link`, `link_slug`
and `click`, and writes only to `click` and the link's counters — which is why
there's no `migrations_dir` here.

| Variable | Meaning |
| --- | --- |
| `SHORT_HOSTS` | Hosts serving slugs at their root and nothing else |
| `SHORT_PREFIX` | Path prefix serving slugs on every host (`/l`) |
| `APP_URL` | Where the bare short domain sends people |

```jsonc
"routes": [
  { "pattern": "go.example.com", "custom_domain": true },
  { "pattern": "example.com/l/*", "zone_name": "example.com" }
]
```

The apex entry is a zone route scoped to one path rather than a custom domain,
which would claim the whole hostname. An existing `example.com/*` route keeps
every path except `/l/*`. Custom domains can't cross accounts, so the zone has
to be on the same account as the Worker. `workers_dev` is off, so there's no
`*.workers.dev` URL.

## Development

```sh
npm install
npm run dev        # wrangler dev on port 5174
```

| Script | Does |
| --- | --- |
| `npm run check` | Typecheck |
| `npm run build` | Dry-run bundle into `dist/`, to check size |
| `npm run deploy` | Deploy to Cloudflare |
| `npm run cf-typegen` | Regenerate binding types after a `wrangler.jsonc` edit |

The dashboard resolves short links with the same code at
`localhost:5173/l/<slug>`, so run this one only when you're working on routing,
bundle size, or the redirect path itself.
