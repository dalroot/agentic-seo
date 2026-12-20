#!/usr/bin/env python3
"""Compare robots.txt and llms.txt signals for AI crawlers."""

from __future__ import annotations

import argparse
import json

from seo_common import fetch_robots, fetch_url, normalize_url, origin, robots_allowed


AI_TRAINING = ["GPTBot", "ClaudeBot", "Google-Extended", "Applebot-Extended",
               "CCBot", "Meta-ExternalAgent", "Amazonbot", "Bytespider",
               "MistralAI-Training", "AI2Bot"]
AI_SEARCH = ["OAI-SearchBot", "Claude-SearchBot", "PerplexityBot",
             "Meta-WebIndexer", "Amzn-SearchBot", "DuckAssistBot", "MistralAI-Index"]
AI_FETCH = ["ChatGPT-User", "Claude-User", "Perplexity-User", "Meta-ExternalFetcher"]

CRAWLER_GROUPS = {"training": AI_TRAINING, "search": AI_SEARCH, "fetch": AI_FETCH}
AI_CRAWLERS = AI_TRAINING + AI_SEARCH + AI_FETCH

# Blocking a search crawler removes the site from AI answers (Warning).
# Blocking training or user-triggered fetch crawlers is an owner choice (Info).
BLOCKED_SEVERITY = {"search": "warning", "training": "info", "fetch": "info"}


def matrix(site: str, paths: list[str] | None = None, timeout: int = 15) -> dict:
    base = origin(site)
    paths = paths or ["/", "/llms.txt", "/sitemap.xml"]
    robots = fetch_robots(base, timeout=timeout)
    llms = fetch_url(base + "/llms.txt", timeout=timeout, max_bytes=500_000)
    rows = []
    for group, crawlers in CRAWLER_GROUPS.items():
        for crawler in crawlers:
            decisions = {}
            allowed_all = True
            for path in paths:
                url = normalize_url(path, base)
                allowed, rule = robots_allowed(robots.get("parsed"), url, crawler)
                decisions[path] = {"allowed": allowed, "rule": rule}
                allowed_all = allowed_all and allowed
            rows.append({
                "crawler": crawler,
                "group": group,
                "policy": "allowed" if allowed_all else "restricted",
                "blocked_severity": None if allowed_all else BLOCKED_SEVERITY[group],
                "paths": decisions,
                "llms_txt_available": llms.get("status") == 200,
                "alignment": "documented" if llms.get("status") == 200 and allowed_all else "robots_only" if not allowed_all else "allowed_without_llms_txt",
            })
    return {"site": base, "robots_url": robots["url"], "robots_status": robots["fetch"].get("status"), "llms_txt_url": base + "/llms.txt", "llms_txt_status": llms.get("status"), "rows": rows}


def main() -> None:
    parser = argparse.ArgumentParser(description="Build AI crawler policy matrix")
    parser.add_argument("site")
    parser.add_argument("--path", action="append", help="Path to test; repeatable")
    parser.add_argument("--timeout", type=int, default=15)
    parser.add_argument("--json", "-j", action="store_true")
    args = parser.parse_args()
    result = matrix(args.site, args.path, args.timeout)
    print(json.dumps(result, indent=2) if args.json else "\n".join(f"{r['crawler']}\t{r['group']}\t{r['policy']}\t{r['alignment']}" for r in result["rows"]))


if __name__ == "__main__":
    main()
