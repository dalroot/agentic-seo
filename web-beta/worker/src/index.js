// Cloudflare Worker entry — Agentic SEO audit API
// Endpoints:
//   GET /api/health
//   GET /api/audit?url=...            full audit in one response (page read once)
//   GET /api/stage?url=...&stage=...  one stage (kept for API compatibility)
// The frontend uses /api/audit so a slow site is fetched a single time and
// all seven stages run on that one read. Fetch failures return the exact
// kind (timeout / network / http_status / not_html / empty), never a
// generic "could not read" that blames the address.
import { loadPage, runStage, finalize, classifyPageError, STAGES } from "./audit.js";
import { HTML } from "./frontend.js";

const VERSION = "2026-12-29-report-links";
const REPORT_TTL_SECONDS = 30 * 24 * 3600; // stored reports live 30 days
const REPORT_ID_RE = /^[a-z0-9]{10}$/;
function newReportId() {
  const bytes = new Uint8Array(8); crypto.getRandomValues(bytes);
  return [...bytes].map(b => b.toString(36).padStart(2, "0")).join("").slice(0, 10);
}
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
  async fetch(request, env) {
    const u = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (u.pathname === "/" || u.pathname === "/index.html") return new Response(HTML, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, must-revalidate" } });
    if (u.pathname === "/api/health") return json({ ok: true, service: "agentic-seo-audit", version: VERSION, stages: STAGES, reportLinks: !!(env && env.REPORTS) });
    if (u.pathname.startsWith("/api/report/")) {
      const id = u.pathname.slice("/api/report/".length);
      if (!REPORT_ID_RE.test(id) || !(env && env.REPORTS)) return json({ error: "report_not_found", kind: "report_not_found" }, 404);
      const stored = await env.REPORTS.get(id);
      if (!stored) return json({ error: "report_not_found", kind: "report_not_found" }, 404);
      return new Response(stored, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS } });
    }

    if (u.pathname === "/api/stage" || u.pathname === "/api/audit") {
      const target = validTarget(u.searchParams.get("url"));
      if (!target) return json({ error: "invalid_url", kind: "invalid_url" }, 400);
      try {
        // A Worker cannot fetch its own workers.dev route (Cloudflare
        // answers 404), so auditing our own homepage uses the embedded
        // HTML — the exact bytes visitors receive.
        const t = new URL(target);
        const selfPage = t.origin === u.origin && (t.pathname === "/" || t.pathname === "/index.html")
          ? { ok: true, status: 200, headers: { "content-type": "text/html; charset=utf-8" }, text: HTML, ms: 0, timeoutMs: 0, finalUrl: target }
          : null;
        const ctx = await loadPage(target, selfPage ? { page: selfPage } : {});
        const pageError = classifyPageError(ctx.page);
        if (pageError) return json({ error: "fetch_failed", ...pageError }, 502);
        if (u.pathname === "/api/stage") {
          const stage = u.searchParams.get("stage");
          if (!STAGES.includes(stage)) return json({ error: "unknown_stage", kind: "unknown_stage" }, 400);
          const r = await runStage(ctx, stage);
          return json({ url: ctx.url, finalUrl: ctx.page.finalUrl, ...r });
        }
        // Stages run in order on the single read: several stages fetch
        // side files from the target, and parallel stages would hammer
        // a slow shop into dropping connections.
        const results = {};
        for (const s of STAGES) results[s] = await runStage(ctx, s);
        const report = { url: ctx.url, finalUrl: ctx.page.finalUrl, stages: results, summary: finalize(results) };
        // Store a snapshot so the report can be shared as its own link
        // (?report=<id>) and opens instantly with the exact same result.
        // A storage failure never fails the audit itself.
        if (env && env.REPORTS) {
          try {
            const id = newReportId();
            const createdAt = new Date().toISOString();
            await env.REPORTS.put(id, JSON.stringify({ id, createdAt, ...report }), { expirationTtl: REPORT_TTL_SECONDS });
            report.reportId = id; report.createdAt = createdAt;
          } catch {}
        }
        return json(report);
      } catch (e) {
        return json({ error: "audit_failed", kind: "internal", detail: String(e && e.message || e) }, 500);
      }
    }
    return json({ error: "not_found", kind: "not_found" }, 404);
  },
};
