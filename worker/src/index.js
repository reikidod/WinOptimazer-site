function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers
    }
  });
}

function fail(message, status = 400) {
  return json({ error: message }, status);
}

function allowedOrigins(env) {
  return (env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
}

function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin)
    return request.method === "GET" && new URL(request.url).pathname === "/health";
  return allowedOrigins(env).includes(origin);
}

function cors(request, env) {
  const origin = request.headers.get("Origin");
  const headers = {
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400"
  };

  if (origin && allowedOrigins(env).includes(origin))
    headers["Access-Control-Allow-Origin"] = origin;

  return headers;
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function dayOffset(day, offset) {
  const date = new Date(day + "T00:00:00.000Z");
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function validUuid(value) {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function hashSession(day, sessionId) {
  const input = new TextEncoder().encode(day + ":" + sessionId);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
}

async function readBodyText(request, maxBytes = 1024) {
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    const error = new Error("Request body too large");
    error.status = 413;
    throw error;
  }

  const reader = request.body?.getReader();
  if (!reader) return "";

  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      try { await reader.cancel(); } catch { /* the request may already be closed */ }
      const error = new Error("Request body too large");
      error.status = 413;
      throw error;
    }
    chunks.push(value);
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function readBody(request) {
  const text = await readBodyText(request);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON body");
  }
}

async function readJsonBody(request) {
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().startsWith("application/json"))
    return { error: fail("Content-Type must be application/json", 415) };

  try {
    return { input: await readBody(request) };
  } catch (error) {
    return error?.status === 413
      ? { error: fail("Request body too large", 413) }
      : { error: fail("Invalid JSON body") };
  }
}

async function recordVisit(request, env) {
  if (!env.DB)
    return fail("Statistics database is not configured", 503);

  const body = await readJsonBody(request);
  if (body.error) return body.error;
  const input = body.input;

  if (!validUuid(input.sessionId))
    return fail("A valid tab sessionId is required");

  const day = todayUtc();
  const sessionHash = await hashSession(day, input.sessionId);

  const inserted = await env.DB.prepare(
    "INSERT OR IGNORE INTO site_daily_sessions (day, session_hash) VALUES (?, ?)"
  ).bind(day, sessionHash).run();

  const isNewSession = Number(inserted.meta?.changes || 0) > 0;

  await env.DB.prepare(
    "INSERT INTO site_daily_stats (day, views, sessions, downloads) VALUES (?, 1, ?, 0) " +
    "ON CONFLICT(day) DO UPDATE SET " +
    "views = site_daily_stats.views + 1, " +
    "sessions = site_daily_stats.sessions + excluded.sessions"
  ).bind(day, isNewSession ? 1 : 0).run();

  return json({ accepted: true, day }, 202);
}

async function recordHeartbeat(request, env) {
  if (!env.DB)
    return fail("Statistics database is not configured", 503);

  const body = await readJsonBody(request);
  if (body.error) return body.error;
  const input = body.input;

  if (!validUuid(input.sessionId))
    return fail("A valid tab sessionId is required");

  const now = Math.floor(Date.now() / 1000);
  const sessionHash = await hashSession("active", input.sessionId);

  await env.DB.prepare(
    "INSERT INTO site_active_sessions (session_hash, last_seen) VALUES (?, ?) " +
    "ON CONFLICT(session_hash) DO UPDATE SET last_seen = excluded.last_seen " +
    "WHERE site_active_sessions.last_seen <= excluded.last_seen - 15"
  ).bind(sessionHash, now).run();

  const active = await env.DB.prepare(
    "SELECT COUNT(*) AS active FROM site_active_sessions WHERE last_seen >= ?"
  ).bind(now - 90).first();

  return json({ accepted: true, activeNow: Number(active?.active || 0) }, 202);
}

async function readDownloadBody(request) {
  const contentType = request.headers.get("Content-Type") || "";
  if (contentType.toLowerCase().startsWith("application/json"))
    return readJsonBody(request);

  if (contentType.toLowerCase().startsWith("text/plain")) {
    try {
      return { input: JSON.parse(await readBodyText(request)) };
    } catch (error) {
      return error?.status === 413
        ? { error: fail("Request body too large", 413) }
        : { error: fail("Invalid JSON body") };
    }
  }

  return { error: fail("Content-Type must be application/json or text/plain", 415) };
}

function classifyReleaseAsset(name) {
  if (typeof name !== "string" || !name.startsWith("WinOptimizer-"))
    return null;
  if (/\.exe$/i.test(name)) return "installer";
  if (/\.zip$/i.test(name)) return "portable";
  return null;
}

async function fetchPublishedReleasePages(env) {
  const releases = [];
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "WinOptimizer-Site-Statistics"
  };
  if (env.GITHUB_TOKEN)
    headers.Authorization = "Bearer " + env.GITHUB_TOKEN;

  for (let page = 1; page <= 5; page++) {
    const response = await fetch(
      "https://api.github.com/repos/reikidod/WinOptimazer/releases?per_page=100&page=" + page,
      { headers }
    );
    if (!response.ok)
      throw new Error("GitHub Releases API returned HTTP " + response.status);

    const batch = await response.json();
    if (!Array.isArray(batch))
      throw new Error("GitHub Releases API returned an invalid response");

    releases.push(...batch);
    if (batch.length < 100) return releases;
  }

  throw new Error("GitHub release pagination limit reached; refusing a partial snapshot");
}

async function cleanupExpiredAnalytics(env, now = Math.floor(Date.now() / 1000)) {
  if (!env.DB)
    throw new Error("Statistics database is not configured");

  const today = new Date(now * 1000).toISOString().slice(0, 10);
  // Expensive table maintenance runs hourly instead of on every page view or heartbeat.
  await Promise.all([
    env.DB.prepare("DELETE FROM site_daily_sessions WHERE day < ?").bind(today).run(),
    env.DB.prepare("DELETE FROM site_active_sessions WHERE last_seen < ?").bind(now - 120).run(),
    env.DB.prepare("DELETE FROM site_download_events WHERE created_at < ?")
      .bind(now - 30 * 24 * 60 * 60).run(),
    env.DB.prepare("DELETE FROM github_download_snapshots WHERE captured_at < ?")
      .bind(now - 45 * 24 * 60 * 60).run()
  ]);
}

async function syncGitHubReleaseDownloads(env, capturedAt = Math.floor(Date.now() / 1000)) {
  if (!env.DB)
    throw new Error("Statistics database is not configured");

  // Fetch every page before writing anything, so API errors never create partial snapshots.
  const releases = await fetchPublishedReleasePages(env);
  const assets = [];

  for (const release of releases) {
    if (release.draft || !Array.isArray(release.assets)) continue;
    for (const asset of release.assets) {
      const kind = classifyReleaseAsset(asset.name);
      if (!kind || asset.state !== "uploaded" || !Number.isInteger(asset.id)) continue;
      assets.push({
        id: asset.id,
        tagName: String(release.tag_name || "unknown").slice(0, 128),
        publishedAt: typeof release.published_at === "string" ? release.published_at : null,
        name: asset.name.slice(0, 255),
        kind,
        downloads: Math.max(0, Number(asset.download_count) || 0)
      });
    }
  }

  const day = new Date(capturedAt * 1000).toISOString().slice(0, 10);
  let observed = 0;
  let newDownloads = 0;

  for (const asset of assets) {
    const previous = await env.DB.prepare(
      "SELECT download_count FROM github_release_asset_state WHERE asset_id = ?"
    ).bind(asset.id).first();

    // The first observation establishes a lifetime baseline; it is not misrepresented as a download today.
    const delta = previous
      ? Math.max(0, asset.downloads - Number(previous.download_count || 0))
      : 0;

    await env.DB.prepare(
      "INSERT INTO github_release_asset_state " +
      "(asset_id, tag_name, published_at, asset_name, asset_kind, download_count, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(asset_id) DO UPDATE SET " +
      "tag_name = excluded.tag_name, published_at = excluded.published_at, " +
      "asset_name = excluded.asset_name, asset_kind = excluded.asset_kind, " +
      "download_count = excluded.download_count, updated_at = excluded.updated_at"
    ).bind(
      asset.id, asset.tagName, asset.publishedAt, asset.name, asset.kind, asset.downloads, capturedAt
    ).run();

    await env.DB.prepare(
      "INSERT INTO github_download_snapshots " +
      "(captured_at, asset_id, tag_name, asset_kind, delta, cumulative) VALUES (?, ?, ?, ?, ?, ?)"
    ).bind(capturedAt, asset.id, asset.tagName, asset.kind, delta, asset.downloads).run();

    if (delta > 0) {
      await env.DB.prepare(
        "INSERT INTO site_daily_stats (day, views, sessions, downloads, github_downloads) " +
        "VALUES (?, 0, 0, 0, ?) ON CONFLICT(day) DO UPDATE SET " +
        "github_downloads = site_daily_stats.github_downloads + excluded.github_downloads"
      ).bind(day, delta).run();
      newDownloads += delta;
    }
    observed++;
  }

  return { observedAssets: observed, newDownloads, capturedAt };
}

async function recordDownload(request, env) {
  if (!env.DB)
    return fail("Statistics database is not configured", 503);

  const body = await readDownloadBody(request);
  if (body.error) return body.error;
  const input = body.input;

  if (!validUuid(input.eventId))
    return fail("A valid eventId is required");

  // Only count the primary public installer link. Never accept arbitrary URLs or asset names.
  if (input.asset !== "stable-installer")
    return fail("Unsupported download asset");

  const now = Math.floor(Date.now() / 1000);
  const day = todayUtc();

  const inserted = await env.DB.prepare(
    "INSERT OR IGNORE INTO site_download_events (event_id, day, asset, created_at) VALUES (?, ?, ?, ?)"
  ).bind(input.eventId, day, input.asset, now).run();

  return json({ accepted: true, counted: Number(inserted.meta?.changes || 0) > 0, day }, 202);
}

async function readStatistics(url, env) {
  if (!env.DB)
    return fail("Statistics database is not configured", 503);

  const requestedDays = Number(url.searchParams.get("days") || 30);
  const daysCount = Number.isFinite(requestedDays)
    ? Math.max(1, Math.min(90, Math.trunc(requestedDays)))
    : 30;

  const today = todayUtc();
  const startDay = dayOffset(today, -(daysCount - 1));
  const result = await env.DB.prepare(
    "SELECT day, views, sessions, downloads, github_downloads FROM site_daily_stats WHERE day >= ? ORDER BY day ASC"
  ).bind(startDay).all();

  const byDay = new Map(
    (result.results || []).map(row => [
      row.day,
      {
        day: row.day,
        views: Number(row.views) || 0,
        sessions: Number(row.sessions) || 0,
        downloads: Number(row.github_downloads) || 0,
        downloadClicks: Number(row.downloads) || 0
      }
    ])
  );

  const daily = Array.from({ length: daysCount }, (_, index) => {
    const day = dayOffset(startDay, index);
    return byDay.get(day) || { day, views: 0, sessions: 0, downloads: 0, downloadClicks: 0 };
  });

  const totalViews = daily.reduce((sum, row) => sum + row.views, 0);
  const totalSessions = daily.reduce((sum, row) => sum + row.sessions, 0);
  const totalDownloads = daily.reduce((sum, row) => sum + row.downloads, 0);
  const totalDownloadClicks = daily.reduce((sum, row) => sum + row.downloadClicks, 0);
  const todayRow = byDay.get(today) || {
    day: today, views: 0, sessions: 0, downloads: 0, downloadClicks: 0
  };
  const now = Math.floor(Date.now() / 1000);
  const active = await env.DB.prepare(
    "SELECT COUNT(*) AS active FROM site_active_sessions WHERE last_seen >= ?"
  ).bind(now - 90).first();
  const lifetime = await env.DB.prepare(
    "SELECT COALESCE(SUM(download_count), 0) AS downloads FROM github_release_asset_state"
  ).first();

  return json({
    days: daysCount,
    today: todayRow,
    totals: {
      views: totalViews,
      sessions: totalSessions,
      downloads: totalDownloads,
      downloadClicks: totalDownloadClicks,
      lifetimeDownloads: Number(lifetime?.downloads || 0)
    },
    activeNow: Number(active?.active || 0),
    daily
  });
}

async function readDownloadSeries(url, env) {
  if (!env.DB)
    return fail("Statistics database is not configured", 503);

  const period = url.searchParams.get("period") || "7d";
  if (!["24h", "7d", "30d"].includes(period))
    return fail("Period must be 24h, 7d or 30d");

  const now = Math.floor(Date.now() / 1000);
  const hourly = period === "24h";
  const bucketSeconds = hourly ? 60 * 60 : 24 * 60 * 60;
  const count = hourly ? 24 : period === "7d" ? 7 : 30;
  const firstBucket = hourly
    ? now - count * bucketSeconds
    : Math.floor(now / bucketSeconds) * bucketSeconds - (count - 1) * bucketSeconds;
  const rows = await env.DB.prepare(
    "SELECT captured_at, asset_kind, delta FROM github_download_snapshots " +
    "WHERE captured_at >= ? AND captured_at <= ? ORDER BY captured_at ASC"
  ).bind(firstBucket, now).all();

  const buckets = new Map();
  for (let index = 0; index < count; index++) {
    const bucket = firstBucket + index * bucketSeconds;
    buckets.set(index, { bucket, installer: 0, portable: 0, downloads: 0 });
  }

  for (const row of rows.results || []) {
    const bucketIndex = hourly
      ? Math.min(count - 1, Math.floor((Number(row.captured_at) - firstBucket) / bucketSeconds))
      : Math.floor(Number(row.captured_at) / bucketSeconds) -
        Math.floor(firstBucket / bucketSeconds);
    const target = buckets.get(bucketIndex);
    if (!target) continue;
    const delta = Math.max(0, Number(row.delta) || 0);
    if (row.asset_kind === "installer") target.installer += delta;
    if (row.asset_kind === "portable") target.portable += delta;
    target.downloads += delta;
  }

  const series = [...buckets.values()].map(point => ({
    ...point,
    label: hourly
      ? new Date(point.bucket * 1000).toISOString().slice(11, 16)
      : new Date(point.bucket * 1000).toISOString().slice(0, 10)
  }));

  return json({
    period,
    total: series.reduce((sum, point) => sum + point.downloads, 0),
    installer: series.reduce((sum, point) => sum + point.installer, 0),
    portable: series.reduce((sum, point) => sum + point.portable, 0),
    series
  });
}

async function readReleaseDownloads(env) {
  if (!env.DB)
    return fail("Statistics database is not configured", 503);

  const result = await env.DB.prepare(
    "SELECT tag_name, published_at, asset_kind, SUM(download_count) AS downloads " +
    "FROM github_release_asset_state GROUP BY tag_name, published_at, asset_kind " +
    "ORDER BY published_at DESC, tag_name DESC"
  ).all();

  const releases = new Map();
  for (const row of result.results || []) {
    if (!releases.has(row.tag_name)) {
      releases.set(row.tag_name, {
        tag: row.tag_name,
        publishedAt: row.published_at,
        installer: 0,
        portable: 0,
        total: 0
      });
    }
    const release = releases.get(row.tag_name);
    const downloads = Number(row.downloads) || 0;
    if (row.asset_kind === "installer") release.installer += downloads;
    if (row.asset_kind === "portable") release.portable += downloads;
    release.total += downloads;
  }

  const items = [...releases.values()];
  return json({
    totals: {
      installer: items.reduce((sum, item) => sum + item.installer, 0),
      portable: items.reduce((sum, item) => sum + item.portable, 0),
      downloads: items.reduce((sum, item) => sum + item.total, 0)
    },
    releases: items
  });
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (!originAllowed(request, env))
    return fail("Origin not allowed", 403);

  if (request.method === "OPTIONS")
    return new Response(null, { status: 204, headers: cors(request, env) });

  if (request.method === "GET" && path === "/health")
    return json({ status: "ok", service: "winoptimizer-site-statistics" });

  if (request.method === "POST" && path === "/v1/site/visit")
    return recordVisit(request, env);

  if (request.method === "POST" && path === "/v1/site/heartbeat")
    return recordHeartbeat(request, env);

  if (request.method === "POST" && path === "/v1/site/download")
    return recordDownload(request, env);

  if (request.method === "GET" && path === "/v1/site/stats")
    return readStatistics(url, env);

  if (request.method === "GET" && path === "/v1/site/downloads")
    return readDownloadSeries(url, env);

  if (request.method === "GET" && path === "/v1/site/releases")
    return readReleaseDownloads(env);

  return fail("Not found", 404);
}

export default {
  async fetch(request, env) {
    try {
      const response = await handle(request, env);
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(cors(request, env)))
        headers.set(key, value);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return fail("Internal server error", 500);
    }
  },

  async scheduled(controller, env) {
    const now = Math.floor(Date.now() / 1000);
    const results = await Promise.allSettled([
      cleanupExpiredAnalytics(env, now),
      syncGitHubReleaseDownloads(env, now)
    ]);

    const cleanupResult = results[0];
    const syncResult = results[1];
    if (cleanupResult.status === "rejected") throw cleanupResult.reason;
    if (syncResult.status === "rejected") throw syncResult.reason;
    return syncResult.value;
  }
};
