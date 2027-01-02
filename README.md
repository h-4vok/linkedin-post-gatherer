# linkedin-post-gatherer

Chrome/Brave extension project for harvesting raw LinkedIn feed posts, filtering non-organic content, and exporting a final local `JSON` payload for later AI analysis.

## Current Direction

- Platform: `Manifest V3`
- Browsers: `Chrome`, `Brave`
- Stack: `JavaScript` + `Vite`
- UI: floating control console plus popup backup, with quick target presets, live metrics, and activity log
- AI validation: optional Gemini AI Studio review from the popup, launched manually as a chunked bulk job with fallback states
- AI prioritization: separate Gemini pass after validation that ranks the most promising interested posts with a business-specific prompt/model
- Debugging: popup previews for feed dumps, raw/enriched exports, and ignored-post samples
- Product mode: local collection and local export only

This repo is intentionally documented as a browser extension, not as a backend worker. The current phase focuses on user-triggered LinkedIn crawling, noise filtering, human-like scrolling, tab-scoped collection state, and final export. It does not send emails, post comments, or sync to external APIs.

Collected post batches are scoped to the current browser tab/session. Persistent local storage is reserved for lightweight UI preferences such as the floating panel position.
Author enrichment cache for BL-002 is persisted in `chrome.storage.local` only when at least one useful author signal is found, so empty transient resolutions can be retried on later runs.

## MVP Behavior

- Extract `author`, `author_network_proximity`, `reposted_by`, `post_text`, `posted_time`, `link`, `is_repost`, `type`, `extracted_at`, and visible engagement snapshots from eligible feed posts
- Read `post_text` from LinkedIn's preloaded expandable text box when present, without clicking `more`
- Preserve LinkedIn's relative post age in `posted_time` when a clear value such as `4h` or `2w` is present
- Start and stop crawling explicitly from the floating panel or popup instead of auto-collecting on feed load
- Skip promoted posts, polls, and suggested content
- Scroll in randomized increments between `400px` and `600px`
- Wait randomized delays between `1.5s` and `3.5s`
- Stop automatically at a user-defined accepted-post target with default `50` and supported range `1-200`
- When LinkedIn stops yielding new accepted posts, pause for up to `20s` and retry multiple times before declaring the feed stalled
- Export a local file named `linkedin_crawl_result_[yyyymmdd-hhmmss].json`
- Use `Download Result` in the LinkedIn panel to fetch the latest stable dataset snapshot: raw, enriched, raw+AI, or enriched+AI
- Run author enrichment and AI validation as separate manual passes from the LinkedIn panel, each with explicit `Run` and `Cancel` controls
- Use `Run Full` from the LinkedIn panel to execute `Start`, author enrichment, AI validation, and AI prioritization in sequence without exporting automatically
- Enrich author metadata with `author_role`, `author_followers`, and `author_weight`
- Enriched exports may classify authors as `trivial` when enrichment does not find followers or a strong enough role signal to support a meaningful priority
- Author enrichment skips cache writes when both role and followers are missing, logs that no cacheable signals were found, and retries that author in future enrichment runs
- Optionally enrich each captured post with `interest_validation` using Gemini AI Studio
- Run AI validation manually after capture in fixed sequential chunks, with retry/backoff on quota and rate pressure
- Run AI prioritization manually after validation to rank only the posts already marked interested
- Provider overload or other retryable failures that exhaust attempts are exported as `interest_validation.status: "unresolved"` instead of counted as a completed classification
- The default AI validation prompt rejects posts whose dominant goal is sales, PR, upsell, demo booking, offers, lead generation, product or feature launches, or commercial CTAs
- Custom Gemini prompts saved by the user are preserved; only the previous built-in default prompt migrates silently to the current default

## Expected Workflow

1. Load the extension locally in a Chromium browser.
2. Open LinkedIn and choose a target post count in the floating panel or popup.
3. Use quick presets such as `25`, `50`, or `100`, or type a custom target.
4. Press `Start` to begin crawler-driven scrolling and collection.
5. Watch the hero metric, status badge, long-wait counter, and activity log as collection progresses.
6. Press `Stop` at any time or let the crawler stop automatically at the target.
7. Optionally use `Run Full` to run collection, enrichment, AI validation, and AI prioritization as one sequence; `Stop` pauses the active stage and `Resume` continues it.
8. Optionally configure Gemini in the popup and run AI validation for the captured batch once the crawler stops.
9. Run author enrichment, AI validation, and AI prioritization sequentially from the LinkedIn panel as needed, then use `Download Result` to export the latest composed `JSON` snapshot.

## Standard Commands

- `npm run dev`
- `npm run build`
- `npm run lint`
- `npm run format`
- `npm run format:write`
- `npm run prepush`
- `npm test`

## Docs Map

- `ENGINEERING_PLAYBOOK.md`: reusable engineering policy
- `REPO_WORK_RULES.md`: repo-specific working rules
- `DELIVERY_CHECKLIST.md`: close-out checklist
- `CODEX_PROJECT.md`: runtime contracts and architecture intent
- `CODEX_STRUCTURE.md`: expected code layout
- `DECISIONS.md`: ADRs
- `docs/debugging/linkedin-feed-dump.md`: manual DOM drift debugging runbook
- `docs/diagrams/`: architecture and flow diagrams

