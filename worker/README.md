# WinOptimizer site statistics

This Cloudflare Worker provides a privacy-conscious counter for the public website. It is not connected to the desktop app and does not synchronize themes or device identities.

## What is counted

- **Page views** — each page load on the site where `site-stats.js` is installed.
- **Tab sessions** — one random tab session per UTC day. Opening another tab creates a separate session; this is not a count of people.
- **Active tabs** — a heartbeat is sent every 30 seconds while a tab is visible. A tab is considered active for 90 seconds after its last heartbeat.
- **Actual release downloads** — the Worker reads GitHub Releases `assets[].download_count` for `WinOptimizer-*.exe` installer assets and `WinOptimizer-*.zip` portable assets. This is GitHub's completed asset-download counter, not a website click counter.
- **Download-link clicks** — retained as a separate, weaker signal. It is never added to or presented as a completed download.
- **Daily aggregates** — page views, tab sessions, actual GitHub downloads and link clicks are stored separately in D1. Download snapshots are collected hourly; the site can display 24-hour, 7-day and 30-day periods plus per-release totals.

The browser creates random UUIDs. The Worker stores only a SHA-256 hash of a tab session for daily deduplication and a short-lived hash for online presence. Download event UUIDs are retained for 30 days only to make repeated delivery of the same event idempotent. IP addresses, user agents, URLs, device IDs, email addresses and account credentials are not stored by this application. Daily aggregate counts are retained.

The online figure is an approximate number of active browser tabs, not a count of unique visitors or authenticated users. GitHub's cumulative asset counters provide lifetime totals per published file. The hourly collector establishes the initial cumulative baseline without incorrectly counting historic downloads as new downloads today; 24-hour, 7-day and 30-day history starts accumulating after the collector is enabled. Missing snapshots are not reconstructed retroactively.

## Cloudflare configuration

The Worker uses the existing D1 database `winoptimizer-theme-sync`, binding `DB`, and the allowed origins `https://winoptimizer.com`, `https://www.winoptimizer.com` and `https://reikidod.github.io`.

From the `worker` directory, apply the additive D1 migration first, then deploy the Worker after reviewing the diff. This avoids deploying code that expects columns not yet present:

```sh
npx wrangler d1 migrations apply winoptimizer-theme-sync --remote
npx wrangler deploy
```

The migrations add the site-statistics tables, separate link-click counts, and the GitHub release asset state/snapshot tables. Migration `0004_github_release_downloads.sql` adds the actual-download aggregate without dropping or modifying the earlier theme-pairing tables. Apply migrations only after confirming the Worker is configured for the intended D1 database.

All request bodies are capped at 1 KiB while streaming, not just by trusting the optional `Content-Length` header. Browser POST requests without an allowed `Origin` are rejected. A per-tab heartbeat write is throttled to one update every 15 seconds, and download events are idempotent by event UUID. Expired session hashes, active-tab records, download-event IDs and download snapshots are cleaned by the hourly scheduled handler, not by every visitor request; this avoids repeated table-wide DELETE work on the hot request path.

CORS is not authentication: non-browser clients can forge an `Origin` header or generate new UUIDs. Before treating page-view counters as abuse-resistant, configure a Cloudflare edge rate-limiting rule for `api.winoptimizer.com`:
- Match `POST` requests under `/v1/site/*`.
- Suggested starting threshold: 60 requests per 60 seconds per source IP.
- Action: block for 60 seconds; tune after observing legitimate traffic.

This edge rule uses the source IP for rate limiting, but the Worker does not persist IP addresses in D1. The hourly scheduled Worker reads public GitHub Releases API data; set the optional `GITHUB_TOKEN` Worker secret to use an authenticated API quota.

For a repository-driven deployment, add the GitHub Actions secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, then run **Actions → Site Statistics Worker → Run workflow** on `main`. The manual deployment job runs tests first, applies pending D1 migrations, and then deploys the Worker. Normal pushes only run tests; they do not deploy Worker code.

## API

- `GET /health` — health check.
- `POST /v1/site/visit` — body: `{ "sessionId": "<uuid>" }`; increments page views and increments tab sessions once per tab/day.
- `POST /v1/site/heartbeat` — body: `{ "sessionId": "<uuid>" }`; refreshes the tab's online presence.
- `POST /v1/site/download` — body: `{ "eventId": "<uuid>", "asset": "stable-installer" }`; counts one installer-link activation per event UUID.
- `GET /v1/site/stats?days=30` — public daily page views, sessions, actual GitHub downloads, separate link clicks, 30-day totals and cumulative lifetime downloads; accepted range is 1–90 days.
- `GET /v1/site/downloads?period=24h|7d|30d` — hourly or daily actual-download series, split into installer and portable ZIP.
- `GET /v1/site/releases` — cumulative GitHub download counts grouped by release tag and asset type.

Browser POST requests are restricted to configured website origins. Statistics are approximate tab sessions, not verified people.

## Local checks

```sh
npm test
```

Tests use Node's built-in test runner and an in-memory D1 substitute; they cover hourly GitHub polling, baseline handling, delta de-duplication, period series, release breakdown, oversized streamed payloads and API failures. No third-party packages are required.
