# links-agent

The edge-placed redirect Worker for `raygen.dev` short links.

Its entire job is to turn `raygen.dev/l/<slug>` or `link.raygen.dev/<slug>` into
a 302 as fast as Cloudflare can manage: one KV read, then a redirect. The click
is written to D1 and Analytics Engine in `waitUntil`, after the response has
already been handed back to the visitor, along with any webhook deliveries.

Some links are not a plain 302 — a cloaked link is framed, a referrer-hidden one
bounces through a `no-referrer` document, and a deep link hands mobile visitors
to a native app. All three are still decided from the same single KV read.

The dashboard that creates and reports on these links is a separate Worker in
[`lordbagel42/simple-link-shortener`](https://github.com/lordbagel42/simple-link-shortener).

## Why this is its own Worker

Redirects and the dashboard want opposite things from Cloudflare, and placement
is a per-Worker setting — so the only way to have both is to have two Workers.

| | `links-redirect` (here) | `links` (dashboard) |
| --- | --- | --- |
| Serves | `raygen.dev/l/*`, `link.raygen.dev/*` | `links.raygen.dev/*` |
| Placement | **Edge** — nearest the visitor | **Smart** — nearest D1 |
| Bundle | ~23 KiB (8 KiB gzip) | ~3.4 MiB (620 KiB gzip) |

The dashboard makes several D1 round trips per page, so Smart Placement is a
clear win there. A redirect makes none on the response path, so Smart Placement
would only add the distance from the visitor to D1's region.

This Worker also skips `nodejs_compat`, static assets, and every dependency the
dashboard needs. It reaches D1 through raw prepared statements rather than
Drizzle — on a path whose entire job is speed, bundle size is isolate start-up
time.

## Shared code

The resolution logic is **not** duplicated here. It comes from
`@lordbagel42/links-core`, published to GitHub Packages from the dashboard
repository (`packages/links-core`). This repository is a thin shell: routing,
bindings, and a `fetch` handler that calls into the package.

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

## Bindings

Everything below lives in the **Raygen** Cloudflare account, alongside the
`raygen.dev` zone. Custom domains cannot cross accounts, so this Worker has to
be deployed there too.

| Binding | Resource |
| --- | --- |
| `DB` | D1 `link-shortener` |
| `LINKS` | KV `link-shortener-LINKS` |
| `CLICKS_AE` | Analytics Engine `CLICKS_AE` |

D1 migrations are owned by the dashboard repository — this Worker only reads
the schema, it never changes it.

### `VISITOR_HASH_SALT`

Set it here as a secret, to the **same value as the dashboard**:

```sh
npx wrangler secret put VISITOR_HASH_SALT
```

Both Workers hash `salt:link:ip:user-agent` to decide whether a visitor is new,
and each falls back to `BETTER_AUTH_SECRET` and then to a built-in constant. If
the two disagree, the same person counts as new on whichever Worker did not see
them first, and unique counts drift.

## Routes

```jsonc
"routes": [
  { "pattern": "link.raygen.dev", "custom_domain": true },
  { "pattern": "raygen.dev/l/*", "zone_name": "raygen.dev" }
]
```

`raygen.dev/l/*` is a zone route scoped to one path rather than a custom domain,
which would claim the whole hostname. Cloudflare dispatches to the most specific
matching route, so an existing `raygen.dev/*` route keeps every path except
`/l/*`.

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

## Routing behaviour

| Request | Result |
| --- | --- |
| `raygen.dev/l/<slug>` | KV lookup, 302, click logged via `waitUntil` |
| `link.raygen.dev/<slug>` | Same, at the root of a dedicated host |
| `link.raygen.dev/l/<slug>` | Also works — the prefix is accepted everywhere |
| `<registered domain>/<slug>` | Resolved from the domain's own KV record |
| `link.raygen.dev/` | The domain's root redirect, or the dashboard |
| `/healthz` | `200 ok`, answered before slug matching |
| Anything else | The domain's 404 redirect, or the built-in 404 page |

Disabled and expired links return 410, or 302 to the link's fallback URL — or
the domain's — if there is one. Password-protected links return a form and only
redirect on a correct `POST`.

## Domains

Slugs are unique per domain, and `SHORT_HOSTS` is no longer the only way to
serve one. Any hostname registered under **Settings → Domains** in the dashboard
is published to KV, and this Worker recognises it from there — with its own path
prefix, root redirect and 404 destination.

Adding a domain is therefore two steps: a Cloudflare route here, and the
registration in the dashboard. Neither needs a code change.

`SHORT_HOSTS` and `SHORT_PREFIX` still work and are still checked first, because
they cost a string comparison rather than a KV read. Leave them as they are; the
domain table is additive.
