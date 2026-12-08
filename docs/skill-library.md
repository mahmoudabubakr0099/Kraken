# Skill library — the 272 skills from the reel, catalogued

Generated from `~/.config/opencode/skill-library/index.json` (2026-12-08T16:54:59).
Nothing here is auto-loaded: this file is the search index, and only eight of these
skills ship enabled (see `vendor/harness/skills/Claude/`). Use it to find a skill, then
copy its directory into `~/.config/opencode/skills/Claude/<id>/`.

| repo | skills | license |
|---|---|---|
| [Donchitos/Claude-Code-Game-Studios](https://github.com/Donchitos/Claude-Code-Game-Studios) | 78 | MIT |
| [thedotmack/claude-mem](https://github.com/thedotmack/claude-mem) | 47 | Apache-2.0 |
| [mattpocock/skills](https://github.com/mattpocock/skills) | 40 | MIT |
| [AgriciDaniel/claude-seo](https://github.com/AgriciDaniel/claude-seo) | 40 | MIT |
| [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) | 29 | Apache-2.0 |
| [anthropics/skills](https://github.com/anthropics/skills) | 20 | none — local use only |
| [obra/superpowers](https://github.com/obra/superpowers) | 15 | MIT |
| [Leonxlnx/taste-skill](https://github.com/Leonxlnx/taste-skill) | 1 | MIT |
| [blader/humanizer](https://github.com/blader/humanizer) | 1 | MIT |
| [mvanhorn/last30days-skill](https://github.com/mvanhorn/last30days-skill) | 1 | MIT |

## Install one

```sh
cp -r ~/.config/opencode/skill-library/<repo>/<path> ~/.config/opencode/skills/Claude/<id>/
# then check it loads: opencode run -m opencode/subq-savant-1.4-free "list skills containing <id>"
```

## AgriciDaniel/claude-seo

| id | description | license | path |
|---|---|---|---|
| `seo` | Comprehensive SEO analysis for any website or business type. Full site audits, single-page analysis, technical SEO (crawlability, indexability, Core W | MIT | `AgriciDaniel_claude-seo/skills/seo` |
| `seo-agentic` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-agentic` |
| `seo-ahrefs` | Ahrefs API analyst (extension). Reads referring domains, backlinks, organic keywords, and content explorer data via the tested @ahrefs/mcp@0.0.11 serv | MIT | `AgriciDaniel_claude-seo/extensions/ahrefs/skills/seo-ahrefs` |
| `seo-audit` | Run a full-site SEO audit and return a scored, prioritized report. Use only for site-wide checks; use seo-page for one URL or seo-technical for a tech | MIT | `AgriciDaniel_claude-seo/skills/seo-audit` |
| `seo-backlinks` | Analyze a site's backlink profile, anchors, toxic signals, competitors, gaps, and disavow candidates. Use only when links or referring domains are the | MIT | `AgriciDaniel_claude-seo/skills/seo-backlinks` |
| `seo-bing` | Bing Webmaster Tools + IndexNow extension. Microsoft Copilot citations are fed by the Bing index; this skill makes Bing visibility, link data, and Ind | MIT | `AgriciDaniel_claude-seo/extensions/bing-webmaster/skills/seo-bing` |
| `seo-bing` | Bing Webmaster Tools + IndexNow extension. Microsoft Copilot citations are fed by the Bing index; this skill makes Bing visibility, link data, and Ind | MIT | `AgriciDaniel_claude-seo/skills/seo-bing` |
| `seo-cluster` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-cluster` |
| `seo-competitor-pages` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-competitor-pages` |
| `seo-content` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-content` |
| `seo-content-brief` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-content-brief` |
| `seo-dataforseo` | > | MIT | `AgriciDaniel_claude-seo/extensions/dataforseo/skills/seo-dataforseo` |
| `seo-dataforseo` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-dataforseo` |
| `seo-drift` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-drift` |
| `seo-ecommerce` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-ecommerce` |
| `seo-firecrawl` | > | MIT | `AgriciDaniel_claude-seo/extensions/firecrawl/skills/seo-firecrawl` |
| `seo-flow` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-flow` |
| `seo-geo` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-geo` |
| `seo-google` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-google` |
| `seo-hreflang` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-hreflang` |
| `seo-image-gen` | AI image generation for SEO assets: OG/social preview images, blog hero images, schema images, product photography, infographics. Powered by Gemini vi | MIT | `AgriciDaniel_claude-seo/extensions/banana/skills/seo-image-gen` |
| `seo-image-gen` | AI image generation for SEO assets: OG/social preview images, blog hero images, schema images, product photography, infographics. Powered by Gemini vi | MIT | `AgriciDaniel_claude-seo/skills/seo-image-gen` |
| `seo-images` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-images` |
| `seo-local` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-local` |
| `seo-maps` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-maps` |
| `seo-matomo` | Matomo Reporting API extension. Self-hosted or Matomo Cloud analytics as a GA4 alternative or complement. Organic traffic, landing pages, device / cou | MIT | `AgriciDaniel_claude-seo/extensions/matomo/skills/seo-matomo` |
| `seo-page` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-page` |
| `seo-plan` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-plan` |
| `seo-posthog` | PostHog MCP extension. PostHog analytics as a GA4 alternative or complement. Organic traffic, landing pages, device / country breakdowns, referrers, v | MIT | `AgriciDaniel_claude-seo/extensions/posthog/skills/seo-posthog` |
| `seo-posthog` | PostHog MCP extension. PostHog analytics as a GA4 alternative or complement. Organic traffic, landing pages, device / country breakdowns, referrers, v | MIT | `AgriciDaniel_claude-seo/skills/seo-posthog` |
| `seo-profound` | Profound LLM citation tracker (extension). Time-series brand citation rates across ChatGPT, Perplexity, and other LLMs. Pairs with seo-seranking for t | MIT | `AgriciDaniel_claude-seo/extensions/profound/skills/seo-profound` |
| `seo-programmatic` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-programmatic` |
| `seo-schema` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-schema` |
| `seo-seranking` | SE Ranking AI visibility analyst (extension). Tracks AI Share-of-Voice across ChatGPT, Gemini, Perplexity, AI Overviews, and AI Mode in a single query | MIT | `AgriciDaniel_claude-seo/extensions/seranking/skills/seo-seranking` |
| `seo-shopify` | Uncapped, sitemap-complete crawl of a Shopify storefront using the merchant's Crawler Access signature from a project-local .shopify-env, feeding the  | MIT | `AgriciDaniel_claude-seo/extensions/shopify/skills/seo-shopify` |
| `seo-shopify` | Uncapped, sitemap-complete crawl of a Shopify storefront using the merchant's Crawler Access signature from a project-local .shopify-env, feeding the  | MIT | `AgriciDaniel_claude-seo/skills/seo-shopify` |
| `seo-sitemap` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-sitemap` |
| `seo-sxo` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-sxo` |
| `seo-technical` | > | MIT | `AgriciDaniel_claude-seo/skills/seo-technical` |
| `seo-unlighthouse` | Multi-page Lighthouse audit via the MIT-licensed Unlighthouse CLI. Free-tier alternative to running PageSpeed against every URL on a site, no API quot | MIT | `AgriciDaniel_claude-seo/extensions/unlighthouse/skills/seo-unlighthouse` |

## Donchitos/Claude-Code-Game-Studios

| id | description | license | path |
|---|---|---|---|
| `adopt` | Brownfield audit — do existing artifacts actually work? Numbered migration plan. Unlike /project-stage-detect, checks compliance not existence. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/adopt` |
| `architecture-decision` | Create an ADR documenting a technical decision: context, alternatives considered, consequences. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/architecture-decision` |
| `architecture-review` | Traceability matrix mapping GDD requirements to ADRs. Finds gaps, cross-ADR conflicts, engine compatibility. PASS/CONCERNS/NOT ASSESSED/FAIL. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/architecture-review` |
| `art-bible` | Author the Art Bible — visual identity gating asset production. Run before /map-systems. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/art-bible` |
| `asset-audit` | Audit assets against naming conventions, file size budgets, format standards. Finds orphaned assets, missing references. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/asset-audit` |
| `asset-spec` | Per-asset visual specs plus AI generation prompts from GDDs and character profiles. After the art bible. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/asset-spec` |
| `balance-check` | Find balance outliers, broken progressions, degenerate strategies, economy imbalances in formulas and data. 'Check game balance'. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/balance-check` |
| `brainstorm` | Guides the user through finding and choosing a game concept. Use when the user wants game ideas, a new concept, a game jam idea, or to explore other d | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/brainstorm` |
| `bug-report` | Structured bug report from a description, or analyze code for potential bugs. Reproduction steps, severity. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/bug-report` |
| `bug-triage` | Re-evaluate open bugs — priority vs severity, assign to sprints, surface systemic trends. Run when the count grows. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/bug-triage` |
| `changelog` | Old name of /write-changelog. Prints one line, then runs /write-changelog. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/changelog` |
| `code-review` | Architectural review of written code: coding standards, SOLID, testability, performance. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/code-review` |
| `consistency-check` | Scan GDDs against the entity registry for cross-document conflicts. Grep-first approach targets conflicting sections, different stats. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/consistency-check` |
| `content-audit` | Audit GDD content counts against what's implemented — planned vs built. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/content-audit` |
| `create-architecture` | Author the architecture blueprint before code is written. Validates decisions against the pinned engine, flags knowledge gaps. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/create-architecture` |
| `create-control-manifest` | Builds a short list of must-do and never-do coding rules per system from accepted ADRs. Use when the user wants programmer rules or a cheat sheet from | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/create-control-manifest` |
| `create-epics` | Turns the GDDs and architecture into epics, one per architectural module. Use when the user wants to break the game into epics or plan the work before | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/create-epics` |
| `create-stories` | Breaks one epic into implementable stories with acceptance criteria. Use when the user wants stories for an epic or the next batch of work to build. N | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/create-stories` |
| `cut` | Proposes cuts and a polish list to finish the game from its brief and what is built; the person picks each cut. A game to sell also gets a release dat | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/cut` |
| `day-one-patch` | Day-one launch patch — focused fix for known issues found after gold master. Mini-sprint with QA gate and rollback. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/day-one-patch` |
| `design-review` | Reviews one design document for completeness, internal consistency, implementability, and design standards. Before handing to programmers. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/design-review` |
| `design-system` | Section-by-section GDD authoring for one system — walks through each required section, cross-references dependencies. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/design-system` |
| `dev-story` | Implements one story in code with tests, following its ADRs. Use when the user says to build, implement or start working on a story. Not for checking  | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/dev-story` |
| `estimate` | Estimate task effort from complexity, dependencies, velocity, risk. Structured estimate with confidence levels. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/estimate` |
| `gate-check` | Ready to advance between development stages? PASS/CONCERNS/NOT ASSESSED/FAIL with blockers and required artifacts. 'Can we move to production?' | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/gate-check` |
| `help` | Old name of /next-step. Prints one line, then runs /next-step. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/help` |
| `hotfix` | Emergency fix bypassing normal sprint process — hotfix branch, approvals tracked, backport verified, full audit trail. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/hotfix` |
| `launch-checklist` | Launch readiness across every department: code, content, store, marketing, community, infrastructure, legal, go/no-go sign-offs. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/launch-checklist` |
| `localize` | Localization pipeline — find hardcoded strings, extract string tables, cultural review, VO, RTL, enforce string freeze. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/localize` |
| `map-systems` | Decompose a concept into individual systems, map dependencies, prioritize design order, create the systems index. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/map-systems` |
| `milestone-review` | Milestone progress review — completeness, quality metrics, risk, go/no-go recommendation. At checkpoints or before a deadline. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/milestone-review` |
| `next-step` | Names the one next step: make a game, change it after play, grow it, or the next studio-mode step. Use when asked what to do next, or stuck. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/next-step` |
| `onboard` | Onboarding doc for a new contributor or agent — project state, conventions, priorities relevant to the specified role. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/onboard` |
| `patch-notes` | Player-facing patch notes from git history and changelogs. Translates developer language into player communication. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/patch-notes` |
| `perf-profile` | Performance profiling — find bottlenecks, measure against budgets, produce ranked optimization recommendations. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/perf-profile` |
| `playtest-report` | Structured playtest report template, or turn existing playtest notes into structured feedback. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/playtest-report` |
| `project-settings` | Shows or changes a project setting and where its value comes from. Use to check or set one. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/project-settings` |
| `project-stage-detect` | Analyze project state, detect stage, identify gaps, recommend next steps. 'Where are we in development?' | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/project-stage-detect` |
| `propagate-design-change` | Finds architecture decisions (ADRs) made stale by a changed GDD and walks through resolving each. Use when the user changed a number or rule in a GDD  | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/propagate-design-change` |
| `prototype` | Asks a few questions, writes a one-page brief, builds a playable browser game as one HTML folder it plays and screenshots; with an engine set, a throw | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/prototype` |
| `qa-plan` | QA test plan for a sprint — classifies stories by Logic/Integration/Visual/UI, covers automated tests, manual cases, smoke scope. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/qa-plan` |
| `quick-design` | Lightweight spec for small changes — tuning adjustments, minor mechanics. Embeds directly into stories; skips full GDD. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/quick-design` |
| `regression-suite` | Map test coverage to GDD critical paths, find fixed bugs lacking regression tests, flag drift from new features. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/regression-suite` |
| `release-checklist` | Pre-release checklist — build verification, certification requirements, store metadata, launch readiness. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/release-checklist` |
| `retrospective` | Sprint or milestone retrospective from completed work, velocity, blockers. Actionable insights for the next iteration. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/retrospective` |
| `reverse-document` | Writes missing design or architecture docs, or a game's brief, from code. Use when code or prototypes have no docs. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/reverse-document` |
| `review-all-gdds` | Holistic cross-GDD review — contradictions between systems, dominant strategies, economic imbalance, cognitive overload, pillar drift. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/review-all-gdds` |
| `scope-check` | Scope creep check — current scope versus the original plan. Flags additions, quantifies bloat, recommends cuts. 'Any scope creep?' Finishing a game fr | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/scope-check` |
| `security-audit` | Security audit — save tampering, cheat vectors, network exploits, data exposure, input validation. Before public or multiplayer release. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/security-audit` |
| `settings` | Old name of /project-settings. Prints one line, then runs /project-settings. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/settings` |
| `setup-engine` | Sets up and pins the engine version: web for a new project unless Godot, Unity or Unreal is named. Use to choose or upgrade it. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/setup-engine` |
| `skill-improve` | Improve a skill via a test-fix-retest loop — static checks, targeted fixes, keep or revert on score change. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/skill-improve` |
| `skill-test` | Validate skill files for structural compliance and behavioral correctness. Four modes: static linter, spec, category rubric, audit. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/skill-test` |
| `smoke-check` | Critical-path smoke gate before QA hand-off — runs the automated suite. A failed check means the build is not QA-ready. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/smoke-check` |
| `soak-test` | Soak test protocol for extended play — what to observe and log for slow leaks, fatigue, late-appearing edge cases. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/soak-test` |
| `sprint-plan` | New or updated sprint plan from the current milestone, completed work, and available capacity. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/sprint-plan` |
| `sprint-status` | Fast, concise sprint snapshot — burndown and emerging risks for situational awareness. 'How is the sprint going?' | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/sprint-status` |
| `start` | Guides a first-time user through onboarding and picks the right workflow. Use when the user is new, just cloned or installed the studio, has no idea o | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/start` |
| `story-done` | Closes a finished story: verifies each acceptance criterion, checks for design or ADR deviations and updates its status. Use when the user says a stor | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/story-done` |
| `story-readiness` | Checks whether a story is ready to implement: clear acceptance criteria, no open questions, valid ADR and dependencies. Use when the user asks if a st | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/story-readiness` |
| `team-audio` | Orchestrate the audio team — audio-director, sound-designer, technical-artist, gameplay-programmer — direction through implementation. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-audio` |
| `team-combat` | Orchestrate the combat team — game-designer, gameplay-programmer, ai-programmer, technical-artist, sound-designer, qa-tester — design through implemen | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-combat` |
| `team-level` | Orchestrate the level team — level-designer, narrative-director, world-builder, art-director, systems-designer, qa-tester — for complete area creation | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-level` |
| `team-live-ops` | Orchestrate the live-ops team — live-ops-designer, economy-designer, analytics-engineer, community-manager, writer — for a season or live event. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-live-ops` |
| `team-narrative` | Orchestrate the narrative team — narrative-director, writer, world-builder, level-designer — for story, world lore, narrative-driven levels. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-narrative` |
| `team-polish` | Orchestrate the polish team — performance-analyst, technical-artist, sound-designer, qa-tester — to optimize and harden a feature or area. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-polish` |
| `team-qa` | Orchestrate the QA team through a full testing cycle — qa-lead strategy and test plan, qa-tester case writing, execution, sign-off. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-qa` |
| `team-release` | Orchestrate the release team — release-manager, qa-lead, devops-engineer, producer — to execute a release from candidate to deployment. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-release` |
| `team-ui` | Orchestrate the UI team through the UX pipeline — authoring, visual design, implementation, review, polish. Uses /ux-design, /ux-review, studio templa | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/team-ui` |
| `tech-debt` | Track, categorize and prioritize technical debt across the codebase — scans for debt indicators, maintains a register. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/tech-debt` |
| `test-evidence-review` | Quality review of test files and evidence — goes beyond existence, evaluates assertion coverage. ADEQUATE/INCOMPLETE/MISSING/NOT ASSESSED per story. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/test-evidence-review` |
| `test-flakiness` | Find flaky tests from CI logs — aggregates pass rates, spots intermittent failures, recommends quarantine. After multiple runs. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/test-flakiness` |
| `test-helpers` | Generate engine-specific test helper libraries — assertion utilities, factory functions, mocks in the engine's test folder. Reduces boilerplate. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/test-helpers` |
| `test-setup` | Sets up the test framework and CI: tests/ directory, engine runner, GitHub Actions workflow. Use once, before the first sprint. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/test-setup` |
| `ux-design` | Section-by-section UX spec authoring for a screen, flow or HUD. Reads the player journey to provide context; also project-wide accessibility. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/ux-design` |
| `ux-review` | Validate a UX spec, HUD design or pattern library — accessibility, GDD alignment, readiness. APPROVED / NOT ASSESSED / NEEDS REVISION / MAJOR REVISION | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/ux-review` |
| `vertical-slice` | Pre-production validation — end-to-end build to confirm the full loop is achievable before committing to Production. After GDDs, architecture, UX spec | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/vertical-slice` |
| `write-changelog` | Writes a changelog from git commits and sprint data. Use for an internal or player-facing one. | MIT | `Donchitos_Claude-Code-Game-Studios/.claude/skills/write-changelog` |

## Leonxlnx/taste-skill

| id | description | license | path |
|---|---|---|---|
| `taste-skill` | >- | MIT | `Leonxlnx_taste-skill/skills/taste-skill` |

## anthropics/skills

| id | description | license | path |
|---|---|---|---|
| `academy-guide` | > | none | `anthropics_skills/skills/academy-guide` |
| `algorithmic-art` | Creating algorithmic art using p5.js with seeded randomness and interactive parameter exploration. Use this when users request creating art using code | none | `anthropics_skills/skills/algorithmic-art` |
| `brand-guidelines` | Applies Anthropic's official brand colors and typography to any sort of artifact that may benefit from having Anthropic's look-and-feel. Use it when b | none | `anthropics_skills/skills/brand-guidelines` |
| `canvas-design` | Create beautiful visual art in .png and .pdf documents using design philosophy. You should use this skill when the user asks to create a poster, piece | none | `anthropics_skills/skills/canvas-design` |
| `claude-api` | \|- | none | `anthropics_skills/skills/claude-api` |
| `discernment-nudge` | > | none | `anthropics_skills/skills/discernment-nudge` |
| `doc-coauthoring` | Guide users through a structured workflow for co-authoring documentation. Use when user wants to write documentation, proposals, technical specs, deci | none | `anthropics_skills/skills/doc-coauthoring` |
| `docx` | Use this skill whenever the user wants to create, read, edit, or manipulate Word documents (.docx files) or Word templates (.dotx files). Triggers inc | none | `anthropics_skills/skills/docx` |
| `frontend-design` | Guidance for distinctive, intentional visual design when building new UI or reshaping an existing one. Helps with aesthetic direction, typography, and | none | `anthropics_skills/skills/frontend-design` |
| `internal-comms` | A set of resources to help me write all kinds of internal communications, using the formats that my company likes to use. Claude should use this skill | none | `anthropics_skills/skills/internal-comms` |
| `mcp-builder` | Guide for creating high-quality MCP (Model Context Protocol) servers that enable LLMs to interact with external services through well-designed tools.  | none | `anthropics_skills/skills/mcp-builder` |
| `pdf` | Use this skill whenever the user wants to do anything with PDF files. This includes reading or extracting text/tables from PDFs, combining or merging  | none | `anthropics_skills/skills/pdf` |
| `pptx` | Use this skill any time a .pptx or .potx file is involved in any way — as input, output, or both. This includes: creating slide decks, pitch decks, or | none | `anthropics_skills/skills/pptx` |
| `skill-creator` | Create new skills, modify and improve existing skills, and measure skill performance. Use when users want to create a skill from scratch, edit, or opt | none | `anthropics_skills/skills/skill-creator` |
| `slack-gif-creator` | Knowledge and utilities for creating animated GIFs optimized for Slack. Provides constraints, validation tools, and animation concepts. Use when users | none | `anthropics_skills/skills/slack-gif-creator` |
| `template` | Replace with description of the skill and when Claude should use it. | none | `anthropics_skills/template` |
| `theme-factory` | Toolkit for styling artifacts with a theme. These artifacts can be slides, docs, reportings, HTML landing pages, etc. There are 10 pre-set themes with | none | `anthropics_skills/skills/theme-factory` |
| `web-artifacts-builder` | Suite of tools for creating elaborate, multi-component claude.ai HTML artifacts using modern frontend web technologies (React, Tailwind CSS, shadcn/ui | none | `anthropics_skills/skills/web-artifacts-builder` |
| `webapp-testing` | Toolkit for interacting with and testing local web applications using Playwright. Supports verifying frontend functionality, debugging UI behavior, ca | none | `anthropics_skills/skills/webapp-testing` |
| `xlsx` | Use this skill any time a spreadsheet file is the primary input or output. This means any task where the user wants to: open, read, edit, or fix an ex | none | `anthropics_skills/skills/xlsx` |

## blader/humanizer

| id | description | license | path |
|---|---|---|---|
| `blader_humanizer` | \| | MIT | `blader_humanizer` |

## heygen-com/hyperframes

| id | description | license | path |
|---|---|---|---|
| `canopy-part-title` | Leaves sweep through the frame and part to reveal the headline. HyperFrames block, 1920×1080, 12s, 11 variables. | Apache-2.0 | `heygen-com_hyperframes/registry/blocks/canopy-part-title` |
| `captions-overlay` | Overlay doctrine for captions in HyperFrames videos — the caption MODEL (drop / rail / embed) and the rule that captions are an OVERLAY composited on  | Apache-2.0 | `heygen-com_hyperframes/.agents/skills/captions-overlay` |
| `captions-overlay` | Overlay doctrine for captions in HyperFrames videos — the caption MODEL (drop / rail / embed) and the rule that captions are an OVERLAY composited on  | Apache-2.0 | `heygen-com_hyperframes/.claude/skills/captions-overlay` |
| `changelog-video` | Turn a weekly changelog .md into a finished branded changelog video (square 1080, ~45-60s, Annie VO, animated brand background, mock-UI visualizations | Apache-2.0 | `heygen-com_hyperframes/.agents/skills/changelog-video` |
| `changelog-video` | Turn a weekly changelog .md into a finished branded changelog video (square 1080, ~45-60s, Annie VO, animated brand background, mock-UI visualizations | Apache-2.0 | `heygen-com_hyperframes/.claude/skills/changelog-video` |
| `code-slice-hero` | A tiled headline surface flips cell by cell under a sweeping depth field to reveal the rear headline. HyperFrames block, 1920×1080, 8s, 18 variables. | Apache-2.0 | `heygen-com_hyperframes/registry/blocks/code-slice-hero` |
| `cuboid-carousel` | A chain of bevelled cuboids rides a travelling wave as a content carousel. HyperFrames block, 1920×1080, 6.666666666666667s, 40 variables. | Apache-2.0 | `heygen-com_hyperframes/registry/blocks/cuboid-carousel` |
| `cut-the-curve` | The technique catalog: five velocity-matched SEAMS (zoom-through, INVERSE zoom-through, cut-the-curve, waterfall cut, rack-focus blur-cut) plus the tw | Apache-2.0 | `heygen-com_hyperframes/.agents/skills/cut-the-curve` |
| `cut-the-curve` | The technique catalog: five velocity-matched SEAMS (zoom-through, INVERSE zoom-through, cut-the-curve, waterfall cut, rack-focus blur-cut) plus the tw | Apache-2.0 | `heygen-com_hyperframes/.claude/skills/cut-the-curve` |
| `figma` | Bring Figma into a HyperFrames video - rendered assets, brand tokens, components, storyboard frames as reconstructed motion (frames read as states, no | Apache-2.0 | `heygen-com_hyperframes/skills/figma` |
| `frost-sequence-camera-orbit` | An orbiting camera follows an ice logo as it breaks apart, reforms into two text moments, and fades. HyperFrames block, 1920×1080, 22.5s, 216 variable | Apache-2.0 | `heygen-com_hyperframes/registry/blocks/frost-sequence-camera-orbit` |
| `glass-shard-title` | Glass shards fly in through fog and tile themselves into the headline. HyperFrames block, 1920×1080, 12.16s, 19 variables. | Apache-2.0 | `heygen-com_hyperframes/registry/blocks/glass-shard-title` |
| `hyperframes` | Read first to make, edit, animate or render any video with HyperFrames (HTML rendered to video), including launch films, explainers, music videos, cha | Apache-2.0 | `heygen-com_hyperframes/skills/hyperframes` |
| `hyperframes-cli` | HyperFrames CLI - scaffold, check frames, edit timelines, preview, render, share and project history; read JSON and recover from failures. | Apache-2.0 | `heygen-com_hyperframes/skills/hyperframes-cli` |
| `hyperframes-registry` | About 450 ready-made HyperFrames blocks and components installed as editable source - transitions, overlays, titles, kinetic type, captions, charts, m | Apache-2.0 | `heygen-com_hyperframes/skills/hyperframes-registry` |
| `media-use` | Get or make any media for a HyperFrames video - music, sound effects, images, icons, logos, voiceover, avatar and generated video, transcripts, cutout | Apache-2.0 | `heygen-com_hyperframes/skills/media-use` |
| `motion-doctrine` | GATEWAY — load FIRST before composing any HyperFrames animation or video. The high-level motion law that makes a multi-scene video feel like ONE conti | Apache-2.0 | `heygen-com_hyperframes/.agents/skills/motion-doctrine` |
| `motion-doctrine` | GATEWAY — load FIRST before composing any HyperFrames animation or video. The high-level motion law that makes a multi-scene video feel like ONE conti | Apache-2.0 | `heygen-com_hyperframes/.claude/skills/motion-doctrine` |
| `orbit-card` | A single feature card orbits a dot sphere on approved Blender camera motion. HyperFrames block, 1920×1080, 10s, 4 variables. | Apache-2.0 | `heygen-com_hyperframes/registry/blocks/orbit-card` |
| `oversized-cursor` | House-style oversized macOS cursor technique for HyperFrames launch videos. Load whenever a scene involves cursors or a pointer-led action, when kicki | Apache-2.0 | `heygen-com_hyperframes/.agents/skills/oversized-cursor` |
| `oversized-cursor` | House-style oversized macOS cursor technique for HyperFrames launch videos. Load whenever a scene involves cursors or a pointer-led action, when kicki | Apache-2.0 | `heygen-com_hyperframes/.claude/skills/oversized-cursor` |
| `registry-pinned-command` |  | Apache-2.0 | `heygen-com_hyperframes/scripts/fixtures/registry-pinned-command` |
| `remotion-to-hyperframes` | Bring existing video code or footage into HyperFrames and verify it frame by frame against the original - Remotion first, also Motion Canvas, Lottie,  | Apache-2.0 | `heygen-com_hyperframes/skills/remotion-to-hyperframes` |
| `reverse-any-video` | Rebuild any video file as an editable HyperFrames project - motion graphics, talking heads, live action or AI-generated footage - checked against the  | Apache-2.0 | `heygen-com_hyperframes/skills/reverse-any-video` |
| `seam-craft` | Render-correctness doctrine for scene-to-scene seams in HyperFrames launch videos — the prerequisites that make transitions composite correctly on the | Apache-2.0 | `heygen-com_hyperframes/.agents/skills/seam-craft` |
| `seam-craft` | Render-correctness doctrine for scene-to-scene seams in HyperFrames launch videos — the prerequisites that make transitions composite correctly on the | Apache-2.0 | `heygen-com_hyperframes/.claude/skills/seam-craft` |
| `slideshow` | Build a HyperFrames slideshow to present live - slides, fragment reveals, branching hotspots and presenter mode with speaker notes, served by `hyperfr | Apache-2.0 | `heygen-com_hyperframes/skills/slideshow` |
| `style-sampling` | Make a new episode in a proven video style - Collage Explainer, Finance Explainer, Animated Science Explainer, 3D Brand Explainer, 3D True Crime - on  | Apache-2.0 | `heygen-com_hyperframes/skills/style-sampling` |
| `wireframe-portal-title` | A wireframe portal bursts open, the title comes through, then its letters swap into a second phrase. HyperFrames block, 1920×1080, 8s, 9 variables. | Apache-2.0 | `heygen-com_hyperframes/registry/blocks/wireframe-portal-title` |

## mattpocock/skills

| id | description | license | path |
|---|---|---|---|
| `ask-matt` | Ask which skill or flow fits your situation. A router over the skills in this repo. | MIT | `mattpocock_skills/skills/engineering/ask-matt` |
| `chief-of-staff` | Delegate the work to fresh subagents and remember what it taught you in a dated wiki, so the next session picks up the thread. | MIT | `mattpocock_skills/skills/in-progress/chief-of-staff` |
| `claude-handoff` | Hand the current conversation off to a fresh background agent that picks up the work immediately. | MIT | `mattpocock_skills/skills/in-progress/claude-handoff` |
| `code-review` | Review the changes since a fixed point (commit, branch, tag, or merge-base) along two axes: Standards (does the code follow this repo's documented cod | MIT | `mattpocock_skills/skills/engineering/code-review` |
| `codebase-design` | Shared vocabulary for designing deep modules. Use when the user wants to design or improve a module's interface, find deepening opportunities, decide  | MIT | `mattpocock_skills/skills/engineering/codebase-design` |
| `diagnosing-bugs` | Diagnosis loop for hard bugs and performance regressions. Use when the user says "diagnose"/"debug this", or reports something broken/throwing/failing | MIT | `mattpocock_skills/skills/engineering/diagnosing-bugs` |
| `domain-modeling` | Build and sharpen a project's domain model. Use when discussing codebase terminology, writing or editing a GLOSSARY.md, or recording or editing an ADR | MIT | `mattpocock_skills/skills/engineering/domain-modeling` |
| `git-guardrails-claude-code` | Set up Claude Code hooks to block dangerous git commands (push, reset --hard, clean, branch -D, etc.) before they execute. Use when user wants to prev | MIT | `mattpocock_skills/skills/misc/git-guardrails-claude-code` |
| `grill-me` | A relentless interview to sharpen a plan or design. | MIT | `mattpocock_skills/skills/productivity/grill-me` |
| `grill-with-docs` | A relentless interview to sharpen a plan or design, which also creates docs (ADR's and glossary) as we go. | MIT | `mattpocock_skills/skills/engineering/grill-with-docs` |
| `grilling` | Grill the user relentlessly about a plan, decision, or idea. Use when the user wants to stress-test their thinking, or uses any 'grill' trigger phrase | MIT | `mattpocock_skills/skills/productivity/grilling` |
| `handoff` | Compact the current conversation into a handoff document for another agent to pick up. | MIT | `mattpocock_skills/skills/productivity/handoff` |
| `implement` | Implement a piece of work based on a spec or set of tickets. | MIT | `mattpocock_skills/skills/engineering/implement` |
| `implement-spec` | Implement the result of /to-spec and /to-tickets in code. | MIT | `mattpocock_skills/skills/engineering/implement-spec` |
| `improve-codebase-architecture` | Scan a codebase for deepening opportunities, present them as a visual HTML report, then grill through whichever one you pick. | MIT | `mattpocock_skills/skills/engineering/improve-codebase-architecture` |
| `loop-me` | Grill me about specs for the workflows I want to build, within this workspace. | MIT | `mattpocock_skills/skills/in-progress/loop-me` |
| `migrate-to-shoehorn` | Migrate test files from `as` type assertions to @total-typescript/shoehorn. Use when user mentions shoehorn, wants to replace `as` in tests, or needs  | MIT | `mattpocock_skills/skills/misc/migrate-to-shoehorn` |
| `perfect-docs` | The target state for a library's documentation site: quick starts, Learn, Guides and Reference, one home per fact, concepts taught in learning-graph o | MIT | `mattpocock_skills/skills/in-progress/perfect-docs` |
| `pr` | Use when writing a PR body. | MIT | `mattpocock_skills/skills/engineering/pr` |
| `prototype` | Build a throwaway prototype to answer a design question. Use when the user wants to sanity-check whether a state model or logic feels right, or explor | MIT | `mattpocock_skills/skills/engineering/prototype` |
| `research` | Investigate a question against high-trust primary sources and capture the findings as a Markdown file in the repo. Use when the user wants a topic res | MIT | `mattpocock_skills/skills/engineering/research` |
| `retro` | Conduct a retrospective on a coding session. | MIT | `mattpocock_skills/skills/engineering/retro` |
| `scaffold-exercises` | Create exercise directory structures with sections, problems, solutions, and explainers that pass linting. Use when user wants to scaffold exercises,  | MIT | `mattpocock_skills/skills/misc/scaffold-exercises` |
| `setup-matt-pocock-skills` | Configure this repo for the engineering skills: set up its issue tracker, triage label vocabulary, and domain doc layout. Run once before first use of | MIT | `mattpocock_skills/skills/engineering/setup-matt-pocock-skills` |
| `setup-pre-commit` | Set up Husky pre-commit hooks with lint-staged (Prettier), type checking, and tests in the current repo. Use when user wants to add pre-commit hooks,  | MIT | `mattpocock_skills/skills/misc/setup-pre-commit` |
| `setup-ts-deep-modules` | Wire dependency-cruiser into a TypeScript repo so each package is a deep module, with implementation hidden in subfolders and reachable only through i | MIT | `mattpocock_skills/skills/in-progress/setup-ts-deep-modules` |
| `software-factory` | Shared language for designing a software factory: the tasks it runs and the services it plugs into. | MIT | `mattpocock_skills/skills/in-progress/software-factory` |
| `tdd` | Test-driven development. Use when the user wants to build features or fix bugs test-first, mentions "red-green-refactor", or wants integration tests. | MIT | `mattpocock_skills/skills/engineering/tdd` |
| `teach` | Teach the user a new skill or concept, within this workspace. | MIT | `mattpocock_skills/skills/productivity/teach` |
| `to-questionnaire` | Turn a decision you can't fully answer into a questionnaire for someone else to fill in. | MIT | `mattpocock_skills/skills/productivity/to-questionnaire` |
| `to-spec` | Turn the current conversation into a spec and publish it to the project issue tracker: no interview, just synthesis of what you've already discussed. | MIT | `mattpocock_skills/skills/engineering/to-spec` |
| `to-tickets` | Break a plan, spec, or the current conversation into a set of tracer-bullet tickets, each declaring its blocking edges, published to the configured tr | MIT | `mattpocock_skills/skills/engineering/to-tickets` |
| `triage` | Move issues and external PRs through a state machine of triage roles, categorise, verify, grill if needed, and write agent-ready briefs. | MIT | `mattpocock_skills/skills/engineering/triage` |
| `wait-what` | Stop. That last message did not land: re-pitch it. | MIT | `mattpocock_skills/skills/productivity/wait-what` |
| `wayfinder` | Plan a huge chunk of work (more than one agent session can hold) as a shared map of decision tickets on your issue tracker, and resolve them one at a  | MIT | `mattpocock_skills/skills/engineering/wayfinder` |
| `wizard` | Generate an interactive bash wizard that walks a human through steps only they can perform. Use when provisioning infrastructure, setting up credentia | MIT | `mattpocock_skills/skills/engineering/wizard` |
| `writing-beats` | Writing, exploit; assemble raw material into a journey of beats, grounding each term before a beat leans on it. | MIT | `mattpocock_skills/skills/in-progress/writing-beats` |
| `writing-for-agents` | Writing documents for agents. Use when creating or editing skills, or modifying AGENTS.md or CLAUDE.md. | MIT | `mattpocock_skills/skills/productivity/writing-for-agents` |
| `writing-fragments` | Writing, explore: mine raw fragments, no structure yet. | MIT | `mattpocock_skills/skills/in-progress/writing-fragments` |
| `writing-shape` | Writing, exploit: shape raw material into an article, paragraph by paragraph. | MIT | `mattpocock_skills/skills/in-progress/writing-shape` |

## mvanhorn/last30days-skill

| id | description | license | path |
|---|---|---|---|
| `last30days` | Research the last 30 days; doctor diagnoses broken sources. | MIT | `mvanhorn_last30days-skill/skills/last30days` |

## obra/superpowers

| id | description | license | path |
|---|---|---|---|
| `brainstorming` | You MUST use this before any creative work - creating features, building components, adding functionality, modifying behavior, or planning anything ne | MIT | `obra_superpowers/skills/brainstorming` |
| `diagnosing-superpowers` | Use when a superpowers session went wrong and your human partner wants to know why — repeated work, ignored plans, stumbles, poor results, a skill tha | MIT | `obra_superpowers/skills/diagnosing-superpowers` |
| `dispatching-parallel-agents` | Use when facing 2+ independent tasks that can be worked on without shared state or sequential dependencies | MIT | `obra_superpowers/skills/dispatching-parallel-agents` |
| `executing-plans` | Use when executing an implementation plan in the current session as the implementer yourself — your human partner chose inline execution, or no subage | MIT | `obra_superpowers/skills/executing-plans` |
| `finishing-a-development-branch` | Use when implementation is complete, all tests pass, and you need to decide how to integrate the work | MIT | `obra_superpowers/skills/finishing-a-development-branch` |
| `receiving-code-review` | Use when receiving code review feedback, before implementing suggestions, especially if feedback seems unclear or technically questionable - requires  | MIT | `obra_superpowers/skills/receiving-code-review` |
| `requesting-code-review` | Use when completing tasks, implementing major features, or before merging to verify work meets requirements | MIT | `obra_superpowers/skills/requesting-code-review` |
| `subagent-driven-development` | Use when executing implementation plans with independent tasks in the current session | MIT | `obra_superpowers/skills/subagent-driven-development` |
| `systematic-debugging` | Use when encountering any bug, test failure, or unexpected behavior, before proposing fixes | MIT | `obra_superpowers/skills/systematic-debugging` |
| `test-driven-development` | Use when implementing any feature or bugfix, before writing implementation code | MIT | `obra_superpowers/skills/test-driven-development` |
| `using-git-worktrees` | Use when starting feature work that needs isolation from current workspace or before executing implementation plans - ensures an isolated workspace ex | MIT | `obra_superpowers/skills/using-git-worktrees` |
| `using-superpowers` | Use when starting any conversation - establishes how to find and use skills, requiring skill invocation before ANY response including clarifying quest | MIT | `obra_superpowers/skills/using-superpowers` |
| `verification-before-completion` | Use when about to claim work is complete, fixed, or passing, before committing or creating PRs - requires running verification commands and confirming | MIT | `obra_superpowers/skills/verification-before-completion` |
| `writing-plans` | Use when you have a spec or requirements for a multi-step task, before touching code | MIT | `obra_superpowers/skills/writing-plans` |
| `writing-skills` | Use when creating new skills, editing existing skills, or verifying skills work before deployment | MIT | `obra_superpowers/skills/writing-skills` |

## thedotmack/claude-mem

| id | description | license | path |
|---|---|---|---|
| `agent-cost-report` | >- | Apache-2.0 | `thedotmack_claude-mem/claude-mem-cursor/skills/agent-cost-report` |
| `agent-cost-report` | >- | Apache-2.0 | `thedotmack_claude-mem/claude-mem-grok-bot/skills/agent-cost-report` |
| `agent-cost-report` | >- | Apache-2.0 | `thedotmack_claude-mem/cowork/skills/agent-cost-report` |
| `agent-cost-report` | >- | Apache-2.0 | `thedotmack_claude-mem/openclaw/skills/agent-cost-report` |
| `agent-cost-report` | >- | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/agent-cost-report` |
| `babysit` | Watch a pull request or review cycle until it is ready to merge. Use when asked to babysit, monitor, or keep checking PR comments, reviews, and CI unt | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/babysit` |
| `backup-setup` | Set up, check, or restore local claude-mem database snapshots. Use when the user says "set up backups", "back up my memories", "backup status", or "re | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/backup-setup` |
| `build` | Fully automate a coding task with make-plan, do, and babysit. | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/build` |
| `build-and-release` | Fully automate building and releasing a coding task. | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/build-and-release` |
| `ccs-align` | Run the CCS Align seat's hourly breathing cycle — prove the local claude-mem worker is healthy, pull needle observations through search → timeline → g | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/ccs-align` |
| `childhood` | Babysit a shipped release after merge, publication, or deployment. Verify published packages, production behavior, installed plugins, and late CI or u | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/childhood` |
| `cloud-sync` | Set up or check claude-mem cloud sync with cmem.ai Pro. Use when the user says "set up cloud sync", "sync my memories", "cmem pro", "cloud backup", "s | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/cloud-sync` |
| `community-sweep` | Land community pull requests as the contributor and answer community issues on thedotmack/claude-mem. Takes stock of every open PR (the owner's own in | Apache-2.0 | `thedotmack_claude-mem/.claude/skills/community-sweep` |
| `dashboard-chat-best-practices` | Apply dashboard-grade chat UX patterns in the Eve chat template. Use when changing Next.js Cache Components/PPR behavior, static shell layout, Suspens | Apache-2.0 | `thedotmack_claude-mem/integrations/eve/template/.agents/skills/dashboard-chat-best-practices` |
| `design-is` | Audit a design against Dieter Rams' ten "Good design is..." principles, then hand off a /make-plan prompt for one of three outcomes — new design, refi | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/design-is` |
| `do` |  | Apache-2.0 | `thedotmack_claude-mem/openclaw/skills/do` |
| `do` | Execute a phased implementation plan using subagents. Use when asked to execute, run, or carry out a plan — especially one created by make-plan. | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/do` |
| `eve-chat-template-eve` | Work safely on Eve-specific internals in the Eve chat template. Use when changing the Eve agent, withEve routes, eveChannel auth, useEveAgent, ClientS | Apache-2.0 | `thedotmack_claude-mem/integrations/eve/template/.agents/skills/eve-chat-template-eve` |
| `handoff` | Generate a HANDOFF.md that captures goal, current state, files touched, failed attempts, and next steps — so a fresh Claude session can continue exact | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/handoff` |
| `host-observer` | >- | Apache-2.0 | `thedotmack_claude-mem/claude-mem-grok-bot/skills/host-observer` |
| `how-it-works` | Explain how claude-mem captures observations, when memory injection kicks in, and where data lives. Use when the user asks "how does claude-mem work?" | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/how-it-works` |
| `install` | >- | Apache-2.0 | `thedotmack_claude-mem/claude-mem-cursor/skills/install` |
| `install` | >- | Apache-2.0 | `thedotmack_claude-mem/claude-mem-grok-bot/skills/install` |
| `knowledge-agent` | Build and query AI-powered knowledge bases from claude-mem observations. Use when users want to create focused "brains" from their observation history | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/knowledge-agent` |
| `learn-codebase` | Prime a codebase by reading every source file in full. Use when starting work on a new or unfamiliar project, or when the user asks to "learn the code | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/learn-codebase` |
| `make-plan` |  | Apache-2.0 | `thedotmack_claude-mem/openclaw/skills/make-plan` |
| `make-plan` | Create a detailed, phased implementation plan with documentation discovery. Use when asked to plan a feature, task, or multi-step implementation — esp | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/make-plan` |
| `mem-search` | >- | Apache-2.0 | `thedotmack_claude-mem/claude-mem-cursor/skills/mem-search` |
| `mem-search` | >- | Apache-2.0 | `thedotmack_claude-mem/claude-mem-grok-bot/skills/mem-search` |
| `mem-search` | > | Apache-2.0 | `thedotmack_claude-mem/cowork/skills/mem-search` |
| `mem-search` | Smart search (default). Search claude-mem's persistent cross-session memory database in three steps — search, timeline, then selected get_observations | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/mem-search` |
| `mem-setup` | > | Apache-2.0 | `thedotmack_claude-mem/cowork/skills/mem-setup` |
| `mode-creator` | Interactively create, install, activate, and verify custom claude-mem modes, including domain-specific observation types, concept tags, optional Teleg | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/mode-creator` |
| `oh-my-issues` | Cluster a GitHub issue backlog by root cause into a small set of plan-master issues, redirect children with a standardized comment, and bundle archite | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/oh-my-issues` |
| `openclaw` |  | Apache-2.0 | `thedotmack_claude-mem/openclaw` |
| `owner-goals` | Map what the owner wants from the prompts they typed themselves (prompts an agent wrote are left out), then sort it into focus areas, asks and rules,  | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/owner-goals` |
| `pathfinder` | Map a codebase into feature-grouped flowcharts, identify duplicated concerns across features, and propose a unified architecture. Use when asked to "f | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/pathfinder` |
| `release` | Fully automate a release with version-bump and childhood. | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/release` |
| `request-progress` | Group recent conversations into overall requests, review each one's progress from memory, sort each into one of the owner's focus areas and group each | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/request-progress` |
| `screenpipe` | Search screen and audio history recorded by Screenpipe and optionally save selected context into claude-mem. Use when the user asks to recall desktop  | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/screenpipe` |
| `smart-explore` | Token-optimized structural code search using tree-sitter AST parsing. Use instead of reading full files when you need to understand code structure, fi | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/smart-explore` |
| `standup` | Facilitate a read-only standup across git worktrees, branches, or PRs to compare changes and produce one consolidation plan. | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/standup` |
| `timeline-report` | Generate a "Journey Into [Project]" narrative report analyzing a project's entire development history from claude-mem's timeline. Use when asked for a | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/timeline-report` |
| `version-bump` | Maintainer release workflow for the thedotmack/claude-mem repository only. Handles version increments across package.json, marketplace.json, plugin.js | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/version-bump` |
| `weekly-digests` | Generate a serial week-by-week narrative digest of a project's full claude-mem timeline. Splits the timeline into per-ISO-week files, then runs one co | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/weekly-digests` |
| `what-the` | What the? Use when the user wants a plain-English breakdown of something technical — the who, what, where, why, and when. | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/what-the` |
| `wowerpoint` | Turn one document into a kawaii NotebookLM slide deck. Use for "wowerpoint this", "make a deck about <file>", "turn this report into slides", or any r | Apache-2.0 | `thedotmack_claude-mem/plugin/skills/wowerpoint` |
