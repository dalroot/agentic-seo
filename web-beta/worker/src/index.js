// Cloudflare Worker entry — Agentic SEO audit API
// Endpoints:
//   GET /api/health
//   GET /api/audit?url=...            full audit in one response
//   GET /api/stage?url=...&stage=...  one stage (frontend drives staged progress)
// Note: /api/stage reloads the page context per call (Workers are stateless);
// the frontend runs stages sequentially so progress is real.
import { loadPage, runStage, finalize, STAGES } from "./audit.js";
import { HTML } from "./frontend.js";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,OPTIONS" };
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });

function validTarget(raw) {
  if (!raw) return null;
  try {
    const u = new URL(raw.startsWith("http") ? raw : "https://" + raw);
    if (!/^https?:$/.test(u.protocol)) return null;
    if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\])/.test(u.hostname)) return null;
    return u.href;
  } catch { return null; }
}

export default {
  async fetch(request) {
    const u = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (u.pathname === "/" || u.pathname === "/index.html") return new Response(HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate" } });
    if (u.pathname === "/api/health") return json({ ok: true, service: "agentic-seo-audit", stages: STAGES });

    if (u.pathname === "/api/stage" || u.pathname === "/api/audit") {
      const target = validTarget(u.searchParams.get("url"));
      if (!target) return json({ error: "invalid_url" }, 400);
      try {
        const ctx = await loadPage(target);
        if (!ctx.page.ok) return json({ error: "fetch_failed", detail: ctx.page.error || ("HTTP " + ctx.page.status) }, 502);
        if (u.pathname === "/api/stage") {
          const stage = u.searchParams.get("stage");
          if (!STAGES.includes(stage)) return json({ error: "unknown_stage" }, 400);
          const r = await runStage(ctx, stage);
          return json({ url: ctx.url, finalUrl: ctx.page.finalUrl, ...r });
        }
        const results = {};
        for (const s of STAGES) results[s] = await runStage(ctx, s);
        return json({ url: ctx.url, finalUrl: ctx.page.finalUrl, stages: results, summary: finalize(results) });
      } catch (e) {
        return json({ error: "audit_failed", detail: String(e && e.message || e) }, 500);
      }
    }
    return json({ error: "not_found" }, 404);
  },
};
