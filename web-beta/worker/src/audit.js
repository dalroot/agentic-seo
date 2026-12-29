// Agentic SEO — audit engine (shared by Cloudflare Worker and local Node server)
// Scoring follows resources/references/llm-audit-rubric.md of dalroot/agentic-seo:
//   base = positives / (positives + deficits) * 100
//   penalties: Critical -15, Warning -5, cap -50, floor 0
// Category weights (skill report card): Technical 25, Content 20, On-page 15,
// Schema 15, Performance 10, Images 10, GEO 5.

export const WEIGHTS = { technical: 25, content: 20, onpage: 15, schema: 15, performance: 10, images: 10, geo: 5 };
export const STAGES = ["technical", "content", "onpage", "schema", "performance", "images", "geo"];

const UA = "Mozilla/5.0 (compatible; AgenticSEOBot/3.0; +https://github.com/dalroot/agentic-seo)";
const AI_TRAINING = ["GPTBot", "ClaudeBot", "Google-Extended", "Applebot-Extended", "CCBot", "Meta-ExternalAgent", "Amazonbot", "Bytespider", "MistralAI-Training", "AI2Bot"];
const AI_SEARCH = ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "Meta-WebIndexer", "Amzn-SearchBot", "DuckAssistBot", "MistralAI-Index"];
const AI_FETCH = ["ChatGPT-User", "Claude-User", "Perplexity-User", "Meta-ExternalFetcher"];

async function fetchT(url, { timeout = 12000, redirect = "follow", method = "GET", maxBytes = 2000000 } = {}) {
  const t0 = Date.now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(url, { method, headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,*/*" }, redirect, signal: ctl.signal });
    let text = "", truncated = false;
    if (method !== "HEAD" && res.body) {
      const reader = res.body.getReader();
      const chunks = []; let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { truncated = true; chunks.push(value.slice(0, value.byteLength - (size - maxBytes))); await reader.cancel().catch(() => {}); break; }
        chunks.push(value);
      }
      const buf = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
      let off = 0; for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
      text = new TextDecoder().decode(buf);
    }
    return { ok: true, status: res.status, headers: Object.fromEntries(res.headers.entries()), text, truncated, ms: Date.now() - t0, timeoutMs: timeout, finalUrl: res.url || url };
  } catch (e) {
    const timedOut = ctl.signal.aborted;
    return { ok: false, status: 0, headers: {}, text: "", ms: Date.now() - t0, timeoutMs: timeout,
      errorKind: timedOut ? "timeout" : "network", error: String(e && e.message || e), finalUrl: url };
  } finally { clearTimeout(timer); }
}

// Null when the page is auditable; otherwise the exact reason it is not,
// so callers never collapse a slow/blocked/missing page into a generic error.
export function classifyPageError(page) {
  if (!page.ok) return { kind: page.errorKind || "network", status: 0, detail: page.error || "fetch failed", timeoutMs: page.timeoutMs, ms: page.ms, finalUrl: page.finalUrl };
  if (page.status < 200 || page.status >= 300)
    return { kind: "http_status", status: page.status, detail: "HTTP " + page.status, timeoutMs: page.timeoutMs, ms: page.ms, finalUrl: page.finalUrl };
  const ctype = (page.headers["content-type"] || "").toLowerCase();
  if (ctype && !/text\/html|application\/xhtml|text\/plain/.test(ctype) && !/^\s*</.test(page.text))
    return { kind: "not_html", status: page.status, detail: ctype, timeoutMs: page.timeoutMs, ms: page.ms, finalUrl: page.finalUrl };
  if (!page.text || page.text.trim().length < 20)
    return { kind: "empty", status: page.status, detail: "empty response body", timeoutMs: page.timeoutMs, ms: page.ms, finalUrl: page.finalUrl };
  return null;
}

const rx = (re, s) => { const m = s.match(re); return m ? m[1].trim() : null; };
const all = (re, s) => [...s.matchAll(re)];
const stripTags = s => s.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const words = s => (s.match(/[\p{L}\p{N}]+/gu) || []).length;

function flesch(text) {
  const sentences = Math.max(1, (text.match(/[.!?]+/g) || []).length);
  const ws = text.split(/\s+/).filter(Boolean);
  if (ws.length < 30) return null;
  const syll = ws.reduce((n, w) => n + Math.max(1, (w.toLowerCase().match(/[aeiouy]+/g) || []).length), 0);
  return Math.round(206.835 - 1.015 * (ws.length / sentences) - 84.6 * (syll / ws.length));
}

function parseRobots(txt) {
  const groups = [];
  let cur = null;
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*(user-agent|disallow|allow|sitemap)\s*:\s*(.*)$/i);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === "user-agent") { cur = { agents: [v], rules: [] }; groups.push(cur); }
    else if (k === "sitemap") groups.push({ sitemap: v });
    else if (cur) cur.rules.push([k, v]);
  }
  const blocked = agent => {
    const g = groups.find(x => x.agents && x.agents.some(a => a.toLowerCase() === agent.toLowerCase()))
      || groups.find(x => x.agents && x.agents.includes("*"));
    if (!g) return false;
    return g.rules.some(([k, v]) => k === "disallow" && (v === "/" || v === "/*"));
  };
  return { blocked, sitemaps: groups.filter(g => g.sitemap).map(g => g.sitemap) };
}

export async function loadPage(target, opts = {}) {
  const url = target.startsWith("http") ? target : "https://" + target;
  const u = new URL(url);
  const origin = u.origin;
  // Project sites (e.g. GitHub Pages /repo/) keep sitemap & llms.txt under the path prefix.
  const seg = u.pathname.split("/").filter(Boolean)[0];
  const bases = seg ? [origin + "/" + seg, origin] : [origin];
  // Candidate paths are fetched once, in parallel; the first base that
  // answers wins, and a miss is never refetched.
  const pick = async (name, maxBytes) => {
    const rs = await Promise.all(bases.map(async b => ({ ...(await fetchT(b + "/" + name, { timeout: 10000, maxBytes })), usedUrl: b + "/" + name })));
    return rs.find(r => r.ok && r.status === 200 && r.text.length > 20) || rs[0];
  };
  // The page is read once, on its own first: slow shops (LiteSpeed/
  // WooCommerce) drop connections under parallel load, so hammering
  // them breaks the very read we need. Slow pages get 25s before a
  // timeout is reported. Small side files then load together, capped
  // so a huge themed 404 page is never downloaded in full.
  const page = opts.page || await fetchT(u.href, { timeout: 25000, maxBytes: 2000000 });
  if (classifyPageError(page)) {
    const miss = { ok: false, status: 0, headers: {}, text: "", ms: 0, finalUrl: origin };
    return { url: u.href, origin, page, robots: miss, robotsInfo: null,
      llms: { ...miss, usedUrl: origin + "/llms.txt" }, llmsUrl: origin + "/llms.txt",
      sitemap: miss, sitemapUrl: origin + "/sitemap.xml" };
  }
  const [robots, llms] = await Promise.all([
    fetchT(origin + "/robots.txt", { timeout: 10000, maxBytes: 32768 }),
    pick("llms.txt", 32768),
  ]);
  const robotsInfo = robots.ok && robots.status === 200 ? parseRobots(robots.text) : null;
  const sitemapUrls = robotsInfo && robotsInfo.sitemaps.length ? robotsInfo.sitemaps : null;
  let sitemap, sitemapUrl;
  if (sitemapUrls) { sitemap = await fetchT(sitemapUrls[0], { timeout: 10000, maxBytes: 1000000 }); sitemapUrl = sitemapUrls[0]; }
  else { sitemap = await pick("sitemap.xml", 1000000); sitemapUrl = sitemap.usedUrl; }
  return { url: u.href, origin, page, robots, robotsInfo, llms, llmsUrl: llms.usedUrl, sitemap, sitemapUrl };
}

function F(code, severity, confidence, evidence, data = {}) {
  return { code, severity, confidence, evidence, data };
}

function stageTechnical(ctx) {
  const pos = [], def = [], findings = [];
  const { page, robots, robotsInfo, sitemap, sitemapUrl, origin } = ctx;
  const html = page.text;
  const add = (ok, code, sev, conf, ev, data) => { if (ok) pos.push(code); else if (sev !== "Info") def.push(code); findings.push(F(code, ok ? "Pass" : sev, conf, ev, data)); };

  add(ctx.url.startsWith("https://"), "https", "Critical", "Confirmed", page.finalUrl);
  add(page.ok && page.status === 200, "status200", "Critical", "Confirmed", "HTTP " + page.status, { status: page.status });
  add(page.ms < 1500, "ttfb", "Warning", "Likely", page.ms + " ms", { ms: page.ms });

  const hasRobots = robots.ok && robots.status === 200 && /user-agent/i.test(robots.text);
  add(hasRobots, "robotsExists", "Warning", "Confirmed", origin + "/robots.txt → HTTP " + robots.status);
  if (robotsInfo) {
    const blockedSearch = AI_SEARCH.filter(b => robotsInfo.blocked(b));
    add(blockedSearch.length === 0, "aiSearchAllowed", "Warning", "Confirmed",
      blockedSearch.length ? "AI search crawlers blocked: " + blockedSearch.join(", ") : "AI search crawlers allowed (OAI-SearchBot, Claude-SearchBot, PerplexityBot, Meta-WebIndexer, DuckAssistBot…)",
      { blocked: blockedSearch.join(", ") });
    const blockedTraining = AI_TRAINING.filter(b => robotsInfo.blocked(b));
    findings.push(F("aiTrainingPolicy", "Info", "Confirmed",
      blockedTraining.length ? "Training crawlers blocked (owner choice): " + blockedTraining.join(", ") : "Training crawlers allowed (GPTBot, ClaudeBot, Google-Extended…)",
      { blocked: blockedTraining.join(", ") }));
    if (!blockedTraining.length) pos.push("aiTrainingPolicy");
    add(!robotsInfo.blocked("*"), "crawlAllowed", "Critical", "Confirmed", robotsInfo.blocked("*") ? "Disallow: / for *" : "Crawling allowed for *");
  } else {
    findings.push(F("aiPolicyUnknown", "Info", "Hypothesis",
      "robots.txt not reachable at domain root (HTTP " + robots.status + ") — crawler policy cannot be verified from here; project sites on shared domains cannot serve a root robots.txt"));
  }

  const smOk = sitemap.ok && sitemap.status === 200 && /<urlset|<sitemapindex/i.test(sitemap.text);
  const smCount = smOk ? all(/<loc>/gi, sitemap.text).length : 0;
  const lastmods = smOk ? all(/<lastmod>([^<]+)<\/lastmod>/gi, sitemap.text).map(m => m[1]) : [];
  const newest = lastmods.sort().slice(-1)[0] || null;
  add(smOk, "sitemapExists", "Warning", "Confirmed", sitemapUrl + " → HTTP " + sitemap.status + (smOk ? ", " + smCount + " URLs" : ""), { count: smCount });
  if (smOk) {
    const ageDays = newest ? Math.round((Date.now() - Date.parse(newest)) / 864e5) : null;
    add(ageDays !== null && ageDays <= 90, "sitemapFresh", "Warning", newest ? "Confirmed" : "Hypothesis",
      newest ? "newest lastmod " + newest + " (" + ageDays + " days ago)" : "no lastmod dates", { newest: newest || "—", ageDays });
  }

  const canonical = rx(/<link[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i, html);
  add(!!canonical, "canonical", "Warning", "Confirmed", canonical || "no canonical link");
  const robotsMeta = rx(/<meta[^>]*name=["']robots["'][^>]*content=["']([^"']*)["']/i, html) || "";
  add(!/noindex/i.test(robotsMeta), "indexable", "Critical", "Confirmed", robotsMeta ? 'meta robots="' + robotsMeta + '"' : "no noindex directive");
  const xRobots = page.headers["x-robots-tag"] || "";
  if (/noindex/i.test(xRobots)) { def.push("xRobots"); findings.push(F("xRobotsNoindex", "Critical", "Confirmed", "X-Robots-Tag: " + xRobots)); }

  const viewport = /<meta[^>]*name=["']viewport["']/i.test(html);
  add(viewport, "viewport", "Warning", "Confirmed", viewport ? "viewport meta present" : "no viewport meta");
  const hreflangs = all(/<link[^>]*hreflang=["']([^"']+)["']/gi, html).map(m => m[1]);
  findings.push(F("hreflang", hreflangs.length ? "Pass" : "Info", "Confirmed",
    hreflangs.length ? hreflangs.join(", ") : "no hreflang alternates", { list: hreflangs.join(", ") }));
  if (hreflangs.length) pos.push("hreflang");

  const bingVerify = /msvalidate\.01/i.test(html);
  findings.push(F("bingVerify", bingVerify ? "Pass" : "Info", "Confirmed",
    bingVerify ? "Bing Webmaster verification tag present" : "no Bing verification tag (msvalidate.01) — site may not be registered in Bing Webmaster"));
  if (bingVerify) pos.push("bingVerify");
  const gVerify = /google-site-verification/i.test(html);
  findings.push(F("googleVerify", gVerify ? "Pass" : "Info", "Confirmed",
    gVerify ? "Google Search Console verification tag present" : "no Google verification tag — Search Console may use another method (DNS/file)"));
  if (gVerify) pos.push("googleVerify");

  const sec = {
    hsts: !!page.headers["strict-transport-security"], csp: !!page.headers["content-security-policy"],
    xfo: !!page.headers["x-frame-options"], xcto: !!page.headers["x-content-type-options"],
    ref: !!page.headers["referrer-policy"],
  };
  const secCount = Object.values(sec).filter(Boolean).length;
  add(secCount >= 3, "securityHeaders", "Warning", "Confirmed",
    secCount + "/5 (HSTS " + (sec.hsts ? "✓" : "✗") + ", CSP " + (sec.csp ? "✓" : "✗") + ", X-Frame " + (sec.xfo ? "✓" : "✗") + ", X-Content-Type " + (sec.xcto ? "✓" : "✗") + ", Referrer " + (sec.ref ? "✓" : "✗") + ")",
    { count: secCount });
  return { pos, def, findings, meta: { status: page.status, ms: page.ms, sitemapCount: smCount, canonical } };
}

async function stageTechnicalExtra(ctx, base) {
  const { pos, def, findings } = base;
  const add = (ok, code, sev, conf, ev, data) => { if (ok) pos.push(code); else if (sev !== "Info") def.push(code); findings.push(F(code, ok ? "Pass" : sev, conf, ev, data)); };
  // redirect chain
  let hops = 0, cur = ctx.url, loop = false;
  const seen = new Set();
  for (let i = 0; i < 6; i++) {
    if (seen.has(cur)) { loop = true; break; }
    seen.add(cur);
    let r = await fetchT(cur, { redirect: "manual", timeout: 6000, method: "HEAD" });
    if (r.status === 405 || r.status === 501) r = await fetchT(cur, { redirect: "manual", timeout: 6000, maxBytes: 65536 });
    if (r.status >= 300 && r.status < 400 && r.headers.location) { hops++; cur = new URL(r.headers.location, cur).href; }
    else break;
  }
  add(!loop && hops <= 2, "redirectChain", loop ? "Critical" : "Warning", "Confirmed",
    loop ? "redirect loop detected" : hops + " redirect hop(s) to final URL", { hops });
  // canonical self-reference
  const canonical = base.meta.canonical;
  if (canonical) {
    let same = false;
    try { const c = new URL(canonical, ctx.url); const f = new URL(ctx.page.finalUrl);
      same = c.origin === f.origin && c.pathname.replace(/\/$/, "") === f.pathname.replace(/\/$/, ""); } catch {}
    add(same, "canonicalSelf", "Warning", "Likely",
      same ? "canonical points to this page" : "canonical points elsewhere: " + canonical, { canonical });
  }
  // broken internal links (sample up to 8)
  const links = all(/<a[^>]*href=["']([^"'#]+)["']/gi, ctx.page.text).map(m => m[1]);
  const internal = [...new Set(links.filter(h => !/^mailto:|^tel:|^javascript:/i.test(h)).map(h => { try { return new URL(h, ctx.url).href; } catch { return null; } }).filter(h => h && h.startsWith(ctx.origin)))].slice(0, 8);
  const broken = [];
  await Promise.all(internal.map(async u => {
    const r = await fetchT(u, { timeout: 6000, maxBytes: 65536 });
    if (!r.ok || r.status >= 400) broken.push(u + " → " + (r.status || "error"));
  }));
  if (internal.length) add(broken.length === 0, "brokenLinks", "Warning", "Confirmed",
    broken.length ? broken.length + "/" + internal.length + " sampled internal links broken: " + broken.slice(0, 3).join(" · ") : internal.length + " sampled internal links all respond",
    { broken: broken.length, sampled: internal.length });
  base.scoring = scoreCategory(base);
  return base;
}

function stageContent(ctx) {
  const pos = [], def = [], findings = [];
  const html = ctx.page.text;
  const text = stripTags(html);
  const wc = words(text);
  const add = (ok, code, sev, conf, ev, data) => { if (ok) pos.push(code); else if (sev !== "Info") def.push(code); findings.push(F(code, ok ? "Pass" : sev, conf, ev, data)); };

  add(wc >= 300, "wordCount", wc < 100 ? "Critical" : "Warning", "Confirmed", wc + " words of visible text", { wc });
  const h1s = all(/<h1[\s>]/gi, html).length;
  add(h1s === 1, "singleH1", "Warning", "Confirmed", h1s + " H1 element(s)", { h1s });
  const h2s = all(/<h2[\s>]/gi, html).length;
  add(h2s >= 2, "headingStructure", "Warning", "Confirmed", h2s + " H2 sections", { h2s });

  const latinShare = (text.match(/[A-Za-z]/g) || []).length / Math.max(1, (text.match(/\p{L}/gu) || []).length);
  const fl = latinShare > 0.7 ? flesch(text) : null;
  if (fl !== null) add(fl >= 50, "readability", "Warning", "Likely", "Flesch " + fl + (fl >= 60 ? " (easy)" : fl >= 50 ? " (fairly difficult)" : " (difficult, college level)"), { flesch: fl });
  else findings.push(F("readability", "Info", "Hypothesis", "not enough English text to score readability"));

  const firstPara = rx(/<p[^>]*>([\s\S]{40,}?)<\/p>/i, html) || "";
  const fpWords = words(stripTags(firstPara));
  add(fpWords >= 25 && fpWords <= 90, "answerBlock", "Warning", "Likely",
    "first paragraph " + fpWords + " words" + (fpWords >= 25 && fpWords <= 90 ? " — citable answer block" : " — aim for a direct 40–60 word answer"), { fpWords });

  const hasDate = /(dateModified|datePublished|article:modified_time|article:published_time)/i.test(html)
    || /\b(20\d\d-\d\d-\d\d|updated|last updated|آخرین به‌روزرسانی)\b/i.test(text);
  add(hasDate, "freshness", "Warning", "Likely", hasDate ? "date/freshness signal found" : "no visible update date");
  const eeat = /("author"|rel=["']author|about|contact|درباره|تماس)/i.test(html);
  add(eeat, "eeatSignals", "Warning", "Likely", eeat ? "author/about/contact signals present" : "no author, about or contact signals");
  const scriptCount = all(/<script[\s>]/gi, html).length;
  add(!(wc < 120 && scriptCount >= 5), "jsDependence", "Warning", "Likely",
    wc < 120 && scriptCount >= 5 ? "little visible text in raw HTML with " + scriptCount + " scripts — content may depend on JS rendering" : "main content present in raw HTML",
    { scripts: scriptCount });
  const lists = all(/<(ul|ol|table)[\s>]/gi, html).length;
  add(lists >= 1, "scannable", "Info", "Confirmed", lists + " list/table blocks", { lists });
  return { pos, def, findings, meta: { wc, flesch: fl, h1s, h2s } };
}

function stageOnpage(ctx) {
  const pos = [], def = [], findings = [];
  const html = ctx.page.text;
  const add = (ok, code, sev, conf, ev, data) => { if (ok) pos.push(code); else if (sev !== "Info") def.push(code); findings.push(F(code, ok ? "Pass" : sev, conf, ev, data)); };

  const title = (rx(/<title[^>]*>([^<]+)<\/title>/i, html) || "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'");
  add(title.length >= 15 && title.length <= 60, "title", title ? "Warning" : "Critical", "Confirmed",
    title ? '"' + title + '" (' + title.length + " chars)" : "missing title", { len: title.length, title });
  const desc = rx(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']*)["']/i, html) || "";
  add(desc.length >= 70 && desc.length <= 160, "metaDesc", desc ? "Warning" : "Critical", "Confirmed",
    desc ? desc.length + " chars" : "missing meta description", { len: desc.length });
  const og = ["og:title", "og:description", "og:image", "og:url"].filter(p => new RegExp('property=["\']' + p + '["\']', "i").test(html));
  add(og.length >= 3, "openGraph", "Warning", "Confirmed", og.length + "/4 OG tags (" + (og.join(", ") || "none") + ")", { count: og.length });
  const tw = /name=["']twitter:card["']/i.test(html);
  add(tw, "twitterCard", "Info", "Confirmed", tw ? "twitter:card present" : "no twitter:card");
  if (!tw) def.pop(), findings[findings.length - 1].severity = "Info";

  const links = all(/<a[^>]*href=["']([^"'#]+)["']/gi, html).map(m => m[1]);
  const origin = ctx.origin;
  const internal = links.filter(h => h.startsWith("/") || h.startsWith(origin) || (!/^https?:/i.test(h) && !/^mailto:|^tel:/i.test(h)));
  const external = links.filter(h => /^https?:/i.test(h) && !h.startsWith(origin));
  add(internal.length >= 3, "internalLinks", "Warning", "Confirmed", internal.length + " internal links", { count: internal.length });
  findings.push(F("externalLinks", "Info", "Confirmed", external.length + " external links", { count: external.length }));
  const lang = rx(/<html[^>]*lang=["']([^"']+)["']/i, html);
  add(!!lang, "htmlLang", "Warning", "Confirmed", lang ? 'lang="' + lang + '"' : "no lang attribute");
  const u = new URL(ctx.url);
  add(u.pathname.length <= 60 && !u.search, "urlQuality", "Info", "Confirmed", u.pathname + (u.search || ""));
  return { pos, def, findings, meta: { title, titleLen: title.length, descLen: desc.length, internal: internal.length, external: external.length } };
}

function stageSchema(ctx) {
  const pos = [], def = [], findings = [];
  const html = ctx.page.text;
  const blocks = all(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi, html).map(m => m[1]);
  const types = [];
  let parseErrors = 0;
  const walk = o => {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) return o.forEach(walk);
    if (o["@type"]) types.push(...[].concat(o["@type"]));
    if (o["@graph"]) walk(o["@graph"]);
    Object.values(o).forEach(walk);
  };
  for (const b of blocks) { try { walk(JSON.parse(b)); } catch { parseErrors++; } }
  const uniq = [...new Set(types)];
  const add = (ok, code, sev, conf, ev, data) => { if (ok) pos.push(code); else if (sev !== "Info") def.push(code); findings.push(F(code, ok ? "Pass" : sev, conf, ev, data)); };

  add(blocks.length > 0, "jsonLdPresent", "Warning", "Confirmed", blocks.length + " JSON-LD block(s)", { count: blocks.length });
  if (blocks.length) add(parseErrors === 0, "jsonLdValid", "Critical", "Confirmed",
    parseErrors ? parseErrors + " block(s) fail JSON parsing" : "all blocks parse as valid JSON", { errors: parseErrors });
  if (uniq.length) { pos.push("schemaTypes"); findings.push(F("schemaTypes", "Pass", "Confirmed", uniq.join(", "), { types: uniq.join(", ") })); }
  if (uniq.includes("FAQPage")) findings.push(F("faqRestricted", "Warning", "Confirmed",
    "FAQPage present — FAQ rich results ended entirely on 7 May 2026 (restricted to gov/health since Aug 2023); markup is harmless but earns no display"));
  if (uniq.includes("HowTo")) findings.push(F("howtoDeprecated", "Warning", "Confirmed",
    "HowTo present — rich results deprecated Sep 2023; no display effect"));
  const DEPRECATED = ["Course", "CourseInfo", "ClaimReview", "SpecialAnnouncement", "VehicleListing", "EstimatedSalary", "LearningVideo", "PracticeProblem", "Dataset"];
  const depFound = DEPRECATED.filter(x => uniq.includes(x));
  if (depFound.length) findings.push(F("deprecatedTypes", "Warning", "Confirmed",
    "Retired rich-result types present (valid schema.org types, but no Google display): " + depFound.join(", "), { types: depFound.join(", ") }));
  const REQUIRED = { SoftwareApplication:["name"], Article:["headline","author","datePublished"], TechArticle:["headline","author","datePublished"],
    Product:["name"], Organization:["name","url"], WebSite:["name","url"], BreadcrumbList:["itemListElement"], Person:["name"] };
  const objs = [];
  const collect = o => { if (!o || typeof o !== "object") return; if (Array.isArray(o)) return o.forEach(collect);
    if (o["@type"]) objs.push(o); if (o["@graph"]) collect(o["@graph"]); Object.values(o).forEach(collect); };
  for (const b of blocks) { try { collect(JSON.parse(b)); } catch {} }
  const hasSearchAction = objs.some(o => [].concat(o["@type"]).includes("WebSite") && JSON.stringify(o.potentialAction || "").includes("SearchAction"));
  if (hasSearchAction) findings.push(F("searchActionRetired", "Info", "Confirmed",
    "WebSite SearchAction present — sitelinks searchbox has had no Google display since Nov 2024; markup is harmless but earns no display"));
  const missingProps = [];
  for (const o of objs) for (const ty of [].concat(o["@type"])) if (REQUIRED[ty])
    for (const prop of REQUIRED[ty]) if (!(prop in o)) missingProps.push(ty + "." + prop);
  if (objs.length) add(missingProps.length === 0, "schemaProps", "Warning", "Confirmed",
    missingProps.length ? "missing recommended properties: " + missingProps.slice(0, 6).join(", ") : "all present types carry their recommended properties",
    { missing: missingProps.slice(0, 6).join(", ") });
  const rich = ["SoftwareApplication", "Product", "Article", "TechArticle", "Organization", "WebSite", "BreadcrumbList", "Person"].filter(t => uniq.includes(t));
  if (blocks.length) add(rich.length >= 1, "richTypes", "Warning", "Confirmed",
    rich.length ? rich.join(", ") : "no rich-result eligible types found", { types: rich.join(", ") });
  const micro = /itemscope|itemtype=/i.test(html);
  findings.push(F("microdata", "Info", "Confirmed", micro ? "microdata also present" : "no microdata (JSON-LD preferred)"));
  return { pos, def, findings, meta: { blocks: blocks.length, types: uniq, parseErrors } };
}

async function stagePerformance(ctx) {
  const pos = [], def = [], findings = [];
  const add = (ok, code, sev, conf, ev, data) => { if (ok) pos.push(code); else if (sev !== "Info") def.push(code); findings.push(F(code, ok ? "Pass" : sev, conf, ev, data)); };
  const html = ctx.page.text;
  const sizeKB = Math.round(new Blob([html]).size / 1024);
  const scripts = all(/<script[^>]*src=/gi, html).length;
  const styles = all(/<link[^>]*rel=["']stylesheet["']/gi, html).length;
  const enc = ctx.page.headers["content-encoding"] || "";
  add(sizeKB <= 200, "htmlSize", "Warning", "Confirmed", "HTML " + sizeKB + " KB", { sizeKB });
  add(scripts + styles <= 15, "resourceCount", "Warning", "Confirmed", scripts + " scripts, " + styles + " stylesheets", { scripts, styles });
  add(/gzip|br|zstd/i.test(enc), "compression", "Warning", "Confirmed", enc ? "Content-Encoding: " + enc : "no compression header seen");
  add(ctx.page.ms < 800, "responseFast", "Warning", "Likely", ctx.page.ms + " ms full response", { ms: ctx.page.ms });

  let psi = null;
  try {
    const api = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed?url=" + encodeURIComponent(ctx.url) + "&strategy=mobile&category=performance";
    const r = await fetchT(api, { timeout: 20000, maxBytes: 1000000 });
    if (r.ok && r.status === 200) psi = JSON.parse(r.text);
  } catch {}
  if (psi && psi.lighthouseResult) {
    const lr = psi.lighthouseResult;
    const score = Math.round((lr.categories.performance.score || 0) * 100);
    const a = lr.audits || {};
    const lcp = a["largest-contentful-paint"] ? a["largest-contentful-paint"].numericValue : null;
    const cls = a["cumulative-layout-shift"] ? a["cumulative-layout-shift"].numericValue : null;
    const tbt = a["total-blocking-time"] ? a["total-blocking-time"].numericValue : null;
    const field = psi.loadingExperience && psi.loadingExperience.metrics ? psi.loadingExperience.metrics : null;
    const inp = field && field.INTERACTION_TO_NEXT_PAINT ? field.INTERACTION_TO_NEXT_PAINT.percentile : null;
    add(score >= 80, "psiScore", score < 50 ? "Critical" : "Warning", "Confirmed", "PageSpeed mobile performance " + score + "/100", { score });
    if (lcp !== null) add(lcp <= 2500, "lcp", "Warning", "Confirmed", "LCP " + (lcp / 1000).toFixed(2) + " s (good ≤ 2.5 s)", { lcp: Math.round(lcp) });
    if (cls !== null) add(cls <= 0.1, "cls", "Warning", "Confirmed", "CLS " + cls.toFixed(3) + " (good ≤ 0.1)", { cls: +cls.toFixed(3) });
    if (inp !== null) add(inp <= 200, "inp", "Warning", "Confirmed", "INP " + inp + " ms field data (good ≤ 200 ms)", { inp });
    else if (tbt !== null) findings.push(F("inpProxy", "Info", "Likely", "no field INP (CrUX) yet; lab Total Blocking Time " + Math.round(tbt) + " ms used as interactivity proxy", { tbt: Math.round(tbt) }));
    return { pos, def, findings, meta: { psi: score, lcp: lcp && Math.round(lcp), cls, inp, sizeKB } };
  }
  findings.push(F("psiUnavailable", "Info", "Hypothesis", "PageSpeed Insights did not return data (rate limit or timeout); score uses local signals only"));
  return { pos, def, findings, meta: { psi: null, sizeKB } };
}

async function stageImages(ctx) {
  const pos = [], def = [], findings = [];
  const html = ctx.page.text;
  const imgs = all(/<img\b[^>]*>/gi, html).map(m => m[0]);
  const add = (ok, code, sev, conf, ev, data) => { if (ok) pos.push(code); else if (sev !== "Info") def.push(code); findings.push(F(code, ok ? "Pass" : sev, conf, ev, data)); };
  if (!imgs.length) {
    findings.push(F("noImages", "Info", "Confirmed", "page has no <img> elements"));
    return { pos: ["noImages"], def, findings, meta: { count: 0 } };
  }
  const withAlt = imgs.filter(t => /alt=["'][^"']+["']/i.test(t)).length;
  const altPct = Math.round(withAlt / imgs.length * 100);
  add(altPct >= 90, "altCoverage", altPct < 50 ? "Critical" : "Warning", "Confirmed",
    withAlt + "/" + imgs.length + " images have alt text (" + altPct + "%)", { altPct, count: imgs.length });
  const lazy = imgs.filter(t => /loading=["']lazy["']/i.test(t)).length;
  add(lazy >= Math.max(1, imgs.length - 1), "lazyLoading", "Warning", "Confirmed", lazy + "/" + imgs.length + " lazy-loaded", { lazy });
  const dims = imgs.filter(t => /width=/i.test(t) && /height=/i.test(t)).length;
  add(dims >= imgs.length * 0.8, "dimensions", "Warning", "Confirmed", dims + "/" + imgs.length + " have width+height (prevents CLS)", { dims });
  const modern = imgs.filter(t => /\.(webp|avif)/i.test(t) || /srcset=/i.test(t)).length;
  add(modern >= imgs.length * 0.5, "modernFormats", "Info", "Confirmed", modern + "/" + imgs.length + " use WebP/AVIF or srcset", { modern });
  const srcs = imgs.map(t => rx(/src=["']([^"']+)["']/i, t)).filter(Boolean).slice(0, 5);
  const heavy = [];
  await Promise.all(srcs.map(async s => {
    try { const u = new URL(s, ctx.url).href;
      const r = await fetchT(u, { method: "HEAD", timeout: 6000 });
      const len = +(r.headers["content-length"] || 0);
      if (len > 500 * 1024) heavy.push(s.split("/").pop() + " " + Math.round(len / 1024) + "KB");
    } catch {}
  }));
  if (srcs.length) add(heavy.length === 0, "imageWeight", "Warning", "Likely",
    heavy.length ? "heavy images (>500KB): " + heavy.join(", ") : "sampled images are reasonably sized", { heavy: heavy.join(", ") });
  return { pos, def, findings, meta: { count: imgs.length, altPct } };
}

async function stageGeo(ctx) {
  const pos = [], def = [], findings = [];
  const add = (ok, code, sev, conf, ev, data) => { if (ok) pos.push(code); else if (sev !== "Info") def.push(code); findings.push(F(code, ok ? "Pass" : sev, conf, ev, data)); };
  const { llms, robotsInfo, page } = ctx;
  const hasLlms = llms.ok && llms.status === 200 && llms.text.length > 50;
  add(hasLlms, "llmsTxt", "Warning", "Confirmed", ctx.llmsUrl + " → HTTP " + llms.status + (hasLlms ? ", " + llms.text.length + " chars" : ""));
  if (hasLlms) {
    const links = all(/\]\((https?:[^)]+)\)/g, llms.text).length;
    add(links >= 3, "llmsLinks", "Warning", "Confirmed", links + " links inside llms.txt", { links });
    const hasVersion = /(v\d+\.\d+|version|نسخه)/i.test(llms.text);
    add(hasVersion, "llmsVersion", "Info", "Likely", hasVersion ? "version/compatibility info present" : "no version info — AI answers may misstate compatibility");
  }
  if (robotsInfo) {
    const blockedSearch = AI_SEARCH.filter(b => robotsInfo.blocked(b));
    add(blockedSearch.length === 0, "aiAccess", "Warning", "Confirmed",
      blockedSearch.length ? "AI search crawlers blocked: " + blockedSearch.join(", ") : "AI search crawlers allowed — citable in AI answers", { blocked: blockedSearch.join(", ") });
    const blockedFetch = AI_FETCH.filter(b => robotsInfo.blocked(b));
    findings.push(F("aiFetchPolicy", "Info", "Confirmed",
      blockedFetch.length ? "User-triggered fetchers blocked: " + blockedFetch.join(", ") + " (some may ignore robots.txt)" : "User-triggered fetchers allowed (ChatGPT-User, Claude-User…)",
      { blocked: blockedFetch.join(", ") }));
    if (!blockedFetch.length) pos.push("aiFetchPolicy");
  }
  const html = page.text;
  const qa = all(/<h[23][^>]*>[^<]*\?/gi, html).length;
  add(qa >= 1, "qaHeadings", "Info", "Likely", qa + " question-style headings", { qa });
  const orgSchema = /"Organization"|"WebSite"/.test(html);
  add(orgSchema, "entitySchema", "Warning", "Confirmed", orgSchema ? "Organization/WebSite schema present" : "no Organization/WebSite entity schema");
  const agentPaths = ["/agent.md", "/agents.md", "/skill.md", "/SKILL.md", "/ai.txt"];
  const foundAgent = [];
  await Promise.all(agentPaths.map(async ap => {
    const r = await fetchT(ctx.origin + ap, { timeout: 6000, maxBytes: 16384 });
    if (r.ok && r.status === 200 && r.text.length > 40 && !/<html/i.test(r.text.slice(0, 200))) foundAgent.push(ap);
  }));
  add(foundAgent.length > 0, "agentFiles", "Info", "Confirmed",
    foundAgent.length ? "agent-readable file(s) present: " + foundAgent.join(", ") : "no agent.md / skill.md / ai.txt — AI agents get no machine-readable guide to this site",
    { files: foundAgent.join(", ") });
  try {
    const host = new URL(ctx.url).hostname;
    const q = encodeURIComponent("site:" + host + new URL(ctx.url).pathname.replace(/\/$/, ""));
    const br = await fetchT("https://www.bing.com/search?q=" + q + "&count=10", { timeout: 8000, maxBytes: 524288 });
    if (br.ok && br.text.includes("b_algo")) {
      const cites = all(/<cite[^>]*>([^<]+)<\/cite>/gi, br.text).map(m => m[1].toLowerCase());
      const matched = cites.filter(c => c.includes(host));
      if (matched.length > 0) add(true, "bingIndex", "Warning", "Likely",
        matched.length + " page(s) from this host appear in Bing results — ChatGPT search can draw on them", { matched: matched.length });
      else findings.push(F("bingIndex", "Info", "Hypothesis",
        "Bing presence could not be confirmed from this check (Bing degrades site: queries from datacenter IPs) — verify in Bing Webmaster; registering and submitting the sitemap is what feeds ChatGPT search"));
    } else findings.push(F("bingIndex", "Info", "Hypothesis", "Bing index check inconclusive from here (search page unavailable)"));
  } catch { findings.push(F("bingIndex", "Info", "Hypothesis", "Bing index check inconclusive from here")); }
  findings.push(F("indexNowTip", "Info", "Confirmed",
    "IndexNow can push new/updated URLs to Bing (and Yandex) instantly — worth enabling so ChatGPT-visible indexing stays fresh"));
  return { pos, def, findings, meta: { hasLlms, agentFiles: foundAgent } };
}

const STAGE_FNS = { technical: async ctx => stageTechnicalExtra(ctx, stageTechnical(ctx)), content: stageContent, onpage: stageOnpage, schema: stageSchema, performance: stagePerformance, images: stageImages, geo: stageGeo };

export function scoreCategory({ pos, def, findings }) {
  const p = pos.length, d = def.length;
  if (p + d === 0) return { score: null, base: null, penalty: 0 };
  const base = Math.round(p / (p + d) * 100);
  const crit = findings.filter(f => f.severity === "Critical").length;
  const warn = findings.filter(f => f.severity === "Warning").length;
  const penalty = Math.min(50, crit * 15 + warn * 5);
  return { score: Math.max(0, base - penalty), base, penalty, crit, warn, positives: p, deficits: d };
}

export async function runStage(ctx, stage) {
  const r = await STAGE_FNS[stage](ctx);
  return { stage, ...r, scoring: scoreCategory(r) };
}

export function finalize(results) {
  let total = 0, wsum = 0;
  const cats = {};
  for (const [stage, r] of Object.entries(results)) {
    cats[stage] = r.scoring;
    if (r.scoring.score !== null) { total += r.scoring.score * WEIGHTS[stage]; wsum += WEIGHTS[stage]; }
  }
  const overall = wsum ? Math.round(total / wsum) : null;
  const band = overall === null ? "unknown" : overall >= 90 ? "excellent" : overall >= 70 ? "good" : overall >= 50 ? "needsWork" : "poor";
  const allFindings = Object.entries(results).flatMap(([stage, r]) => r.findings.map(f => ({ stage, ...f })));
  const sevRank = { Critical: 0, Warning: 1, Info: 2, Pass: 3 };
  const actions = allFindings.filter(f => f.severity === "Critical" || f.severity === "Warning")
    .sort((a, b) => sevRank[a.severity] - sevRank[b.severity])
    .map(f => ({ ...f, bucket: f.severity === "Critical" ? "blockers" : (["title", "metaDesc", "canonical", "altCoverage", "sitemapExists", "llmsTxt", "securityHeaders"].includes(f.code) ? "quickWins" : "strategic") }));
  const psiOk = !!(results.performance && results.performance.meta && results.performance.meta.psi !== null);
  const unknowns = ["indexation", "traffic", "jsRendering"];
  if (!psiOk) unknowns.push("psiField");
  const confidence = psiOk ? "High" : "Medium";
  return { overall, band, cats, findings: allFindings, actions, confidence, unknowns,
    scope: "Single-page Worker scan using the skill report-card weights (25/20/15/15/10/10/5). Not the full multi-page audit and not the scoring.json CLI weights — never average the two scopes." };
}
