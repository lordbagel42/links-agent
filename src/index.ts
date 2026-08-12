import { notFoundResponse, resolveRequest, type Env } from '@lordbagel42/links-core';

/**
 * The redirect Worker.
 *
 * This exists purely so short links never pay for the dashboard. It has no
 * SvelteKit, no better-auth, no static assets, and — deliberately — no Smart
 * Placement, so it runs in the Cloudflare colo nearest the visitor rather than
 * near D1. A redirect is one KV read and a 302; the click write happens in
 * `waitUntil` after the response is already on its way.
 *
 * The resolution logic itself lives in `@lordbagel42/links-core`, which the
 * dashboard (lordbagel42/simple-link-shortener) also imports, so the two can
 * never drift.
 *
 * `resolveRequest` handles registered domains as well as the instance-wide
 * `SHORT_PREFIX` / `SHORT_HOSTS` settings: a domain added in the dashboard
 * starts serving here as soon as its Cloudflare route exists, with no redeploy
 * and no config change.
 */
export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);

		// Health checks are answered before slug matching, so they cannot be
		// swallowed as a slug on a dedicated short host.
		if (url.pathname === '/healthz') {
			return new Response('ok', { headers: { 'content-type': 'text/plain' } });
		}

		const response = await resolveRequest({
			request,
			url,
			env,
			ctx,
			cf: request.cf as unknown as Record<string, unknown> | undefined
		});
		if (response) return response;

		// The bare short domain is a friendlier door to the dashboard than a 404.
		if (url.pathname === '/' && env.APP_URL) {
			return Response.redirect(env.APP_URL.replace(/\/+$/, ''), 302);
		}

		return notFoundResponse();
	}
} satisfies ExportedHandler<Env>;
