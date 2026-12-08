---
name: SearXNG
description: Search the web through the self-hosted private SearXNG MCP instead of a hosted search API. Use for current facts, docs, news, and source discovery; supports SearXNG operators and time/category filters.
---

# SearXNG (private web search)

The `SearXNG` MCP exposes a self-hosted SearXNG meta-search instance. It returns
ranked results with title, URL, snippet, engine, and publication date, and it
does not require an external search account.

Tools:

- `searxng_search` - query the instance.
- `searxng_health` - check that the instance is reachable.

## When to use

Use it for web research — current facts, official docs, release notes, news, and
finding source URLs — **before** a hosted `websearch`. After it returns URLs,
open the most authoritative ones with `webfetch` (or `browse`) and cite the page,
not just the snippet.

Do not use it for repository questions that the code, git history, or Graphify
can answer.

## Calling it

```json
{
  "query": "opencode mcp configuration",
  "categories": "general,it",
  "language": "en",
  "time_range": "month",
  "max_results": 8
}
```

Options: `query` (required), `categories` (comma-separated, e.g. general, news,
it, science), `language` (code or `all`), `time_range` (day|week|month|year),
`pageno`, `max_results` (1-25), `safesearch` (0|1|2).

SearXNG query syntax works: `"exact phrase"`, `-exclude`, `site:example.com`,
`!engine` (e.g. `!wikipedia`), `!category`, `:language`.

## Workflow

1. Search with precise terms; add `categories`/`time_range` to narrow.
2. Read the returned snippets to choose primary sources (official docs, source
   repos, standards, first-party announcements) over aggregators.
3. `webfetch` the chosen URLs for the full text. Verify claims in the page.
4. Cite each claim with URL and access date; separate verified facts from
   inference.
5. If results are thin, retry with broader terms, another category/language, or
   an engine operator before giving up.

## Limits and failure

- The instance is private, but queries still go to upstream search engines.
  Never include secrets, tokens, customer data, or private file contents.
- Results are candidates, not proof. Snippets can be stale or wrong; open the page.
- Search engines rate-limit and change markup; a single empty or partial result
  is not evidence that nothing exists.
- If a call reports the instance is unreachable, run `searxng_health`, check the
  SearXNG container, then fall back to `websearch`/`webfetch` and say so.
- If it reports "did not return JSON", add `json` to `search.formats` in the
  instance's `settings.yml` and restart it.
