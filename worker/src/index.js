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

async function readBody(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 1024) throw new Error("Request body too large");
  return request.json();
}

async function readJsonBody(request) {
  const contentType = request.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("application/json"))
    return { error: fail("Content-Type must be application/json", 415) };

  try {
    return { input: await readBody(request) };
  } catch {
    return { error: fail("Invalid JSON body") };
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

  // Keep only today's one-way session hashes. Historical reporting uses daily aggregates.
  await env.DB.prepare("DELETE FROM site_daily_sessions WHERE day < ?")
    .bind(day)
    .run();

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

  // A tab is considered online for 90 seconds after its last heartbeat.
  // Limit writes from the same tab to one update per 15 seconds.
  await env.DB.prepare("DELETE FROM site_active_sessions WHERE last_seen < ?")
    .bind(now - 120)
    .run();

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
  if (contentType.toLowerCase().includes("application/json"))
    return readJsonBody(request);

  if (contentType.toLowerCase().startsWith("text/plain")) {
    try {
      const text = await request.text();
      if (text.length > 1024) return { error: fail("Request body too large", 413) };
      return { input: JSON.parse(text) };
    } catch {
      return { error: fail("Invalid JSON body") };
    }
  }

  return { error: fail("Content-Type must be application/json or text/plain", 415) };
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

  // Event identifiers are retained for 30 days solely for request idempotency.
  await env.DB.prepare("DELETE FROM site_download_events WHERE created_at < ?")
    .bind(now - 30 * 24 * 60 * 60)
    .run();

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
    "SELECT day, views, sessions, downloads FROM site_daily_stats WHERE day >= ? ORDER BY day ASC"
  ).bind(startDay).all();

  const byDay = new Map(
    (result.results || []).map(row => [
      row.day,
      {
        day: row.day,
        views: Number(row.views) || 0,
        sessions: Number(row.sessions) || 0,
        downloads: Number(row.downloads) || 0
      }
    ])
  );

  const daily = Array.from({ length: daysCount }, (_, index) => {
    const day = dayOffset(startDay, index);
    return byDay.get(day) || { day, views: 0, sessions: 0, downloads: 0 };
  });

  const totalViews = daily.reduce((sum, row) => sum + row.views, 0);
  const totalSessions = daily.reduce((sum, row) => sum + row.sessions, 0);
  const totalDownloads = daily.reduce((sum, row) => sum + row.downloads, 0);
  const todayRow = byDay.get(today) || { day: today, views: 0, sessions: 0, downloads: 0 };
  const now = Math.floor(Date.now() / 1000);
  const active = await env.DB.prepare(
    "SELECT COUNT(*) AS active FROM site_active_sessions WHERE last_seen >= ?"
  ).bind(now - 90).first();

  return json({
    days: daysCount,
    today: todayRow,
    totals: { views: totalViews, sessions: totalSessions, downloads: totalDownloads },
    activeNow: Number(active?.active || 0),
    daily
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
  }
};
