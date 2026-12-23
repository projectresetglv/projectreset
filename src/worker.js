// Project Reset: one Worker serves the app (public/) and the API (/api/*).
import { onRequest, everyMinute } from "./api.js";

// Maintenance: while this is true, the landing page is closed & visitors to "/" see public/maintenance.html instead.
// Signed-in clients, the app (/app, /login, /start), the API & the terms, privacy & thank you pages keep working.
// Set it back to false to reopen the landing page.
const MAINTENANCE = false;

export default {
  // Every minute (wrangler.jsonc > triggers): unlock the numbers of anyone whose 24 hours are up
  async scheduled(event, env, ctx) { ctx.waitUntil(everyMinute(env)); },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      const path = url.pathname.slice(5).split("/").filter(Boolean);
      const res = await onRequest({ request, env, ctx, params: { path } });
      const h = new Headers(res.headers);
      h.set("x-content-type-options", "nosniff");
      return new Response(res.body, { status: res.status, headers: h });
    }
    // Visitors get the landing page at "/"; signed-in clients go straight to the app.
    // /app, /login and /start all open the app (/start opens the onboarding form, for after payment).
    const p = url.pathname;
    const signedIn = /(?:^|;\s*)pr_session=/.test(request.headers.get("cookie") || "");
    if (MAINTENANCE && ((p === "/" && !signedIn) || p === "/landing" || p === "/landing.html")) {
      // 503 + Retry-After tells search engines it's temporary; no-store so nobody keeps a cached copy afterwards
      const page = await env.ASSETS.fetch(new Request(new URL("/maintenance", url)));
      const h = new Headers(page.headers);
      h.set("cache-control", "no-store");
      h.set("retry-after", "3600");
      return new Response(page.body, { status: 503, headers: h });
    }
    if (p === "/" && !signedIn) {
      return env.ASSETS.fetch(new Request(new URL("/landing", url), request));
    }
    if (p === "/app" || p === "/login" || p === "/start") {
      return env.ASSETS.fetch(new Request(new URL("/", url), request));
    }
    return env.ASSETS.fetch(request);
  }
};
