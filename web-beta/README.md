# Agentic SEO — Web Beta (experimental)

> **Status: Beta / experimental.** This folder contains a browser-based
> front end for the Agentic SEO audit. It does **not** replace the stable
> skill (`SKILL.md` + `scripts/`), which remains the reference
> implementation. Expect rough edges; findings here are homepage-scoped
> and carry explicit confidence labels.

Live demo: https://agentic-seo-audit.apominer.workers.dev

## What it is

- `index.html` — the standalone audit UI (enter a URL, get a scored
  report with evidence, prioritized findings, and growth suggestions).
- `worker/` — the Cloudflare Worker that serves the UI and runs the
  audit (`GET /api/audit?url=...`, `GET /api/stage?url=...&stage=...`).

The web engine implements the same rubric weights as the skill scorecard
(Technical 25 / Content 20 / On-Page 15 / Schema 15 / Performance 10 /
Images 10 / GEO 5), the Chain-of-Thought scoring protocol from
`resources/references/llm-audit-rubric.md`, and the December 2026 accuracy
updates: three-group AI crawler policy (training / search / fetch), FAQ
rich results ended 7 May 2026, deprecated rich-result types, Bing
verification tag, agent-readable files, and IndexNow checks.

## Scope limits (read before trusting a score)

- Homepage checks only — multi-page issues (missing canonicals on inner
  pages, orphan pages) are out of scope.
- No Search Console / analytics data: indexation, rankings, and traffic
  are reported as Unknown, never guessed.
- PageSpeed field data needs a Google API key; without one, performance
  is scored from response signals and labeled Likely.
- Raw HTML is read as-is; JS-rendered SPAs need the skill scripts
  (`scripts/javascript_render_audit.py`) as the reference.

## Run your own

```bash
cd worker
npx wrangler deploy
```

Then open the Worker URL and audit any public site. The UI in
`index.html` is the same file the Worker serves (embedded in
`worker/src/frontend.js` for deployment).
