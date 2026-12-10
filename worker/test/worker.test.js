import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const origin = "https://reikidod.github.io";
const env = { ALLOWED_ORIGINS: origin };

class FakeD1 {
  constructor() {
    this.sessions = new Set();
    this.stats = new Map();
    this.active = new Map();
    this.downloadEvents = new Map();
    this.releaseAssets = new Map();
    this.downloadSnapshots = [];
  }

  prepare(sql) {
    const database = this;
    let values = [];

    return {
      bind(...args) {
        values = args;
        return this;
      },
      async run() {
        if (sql.startsWith("DELETE FROM site_daily_sessions")) {
          const [minimumDay] = values;
          for (const key of [...database.sessions]) {
            if (key.split("|")[0] < minimumDay)
              database.sessions.delete(key);
          }
          return { meta: { changes: 0 } };
        }

        if (sql.startsWith("INSERT OR IGNORE INTO site_daily_sessions")) {
          const [day, hash] = values;
          const key = day + "|" + hash;
          if (database.sessions.has(key))
            return { meta: { changes: 0 } };
          database.sessions.add(key);
          return { meta: { changes: 1 } };
        }

        if (sql.startsWith("INSERT INTO github_release_asset_state")) {
          const [assetId, tagName, publishedAt, assetName, assetKind, downloadCount, updatedAt] = values;
          database.releaseAssets.set(Number(assetId), {
            asset_id: Number(assetId),
            tag_name: tagName,
            published_at: publishedAt,
            asset_name: assetName,
            asset_kind: assetKind,
            download_count: Number(downloadCount),
            updated_at: Number(updatedAt)
          });
          return { meta: { changes: 1 } };
        }

        if (sql.startsWith("INSERT INTO github_download_snapshots")) {
          const [capturedAt, assetId, tagName, assetKind, delta, cumulative] = values;
          database.downloadSnapshots.push({
            captured_at: Number(capturedAt),
            asset_id: Number(assetId),
            tag_name: tagName,
            asset_kind: assetKind,
            delta: Number(delta),
            cumulative: Number(cumulative)
          });
          return { meta: { changes: 1 } };
        }

        if (sql.startsWith("DELETE FROM github_download_snapshots")) {
          const [minimumTime] = values;
          database.downloadSnapshots = database.downloadSnapshots.filter(row => row.captured_at >= minimumTime);
          return { meta: { changes: 0 } };
        }

        if (sql.startsWith("INSERT INTO site_daily_stats") && sql.includes("github_downloads")) {
          const [day, downloads] = values;
          const row = database.stats.get(day) || {
            day, views: 0, sessions: 0, downloads: 0, github_downloads: 0
          };
          row.github_downloads += Number(downloads);
          database.stats.set(day, row);
          return { meta: { changes: 1 } };
        }

        if (sql.startsWith("INSERT INTO site_daily_stats")) {
          const [day, sessions] = values;
          const row = database.stats.get(day) || {
            day, views: 0, sessions: 0, downloads: 0, github_downloads: 0
          };
          row.views += 1;
          row.sessions += Number(sessions);
          database.stats.set(day, row);
          return { meta: { changes: 1 } };
        }

        if (sql.startsWith("DELETE FROM site_active_sessions")) {
          const [minimumTime] = values;
          for (const [hash, lastSeen] of database.active) {
            if (lastSeen < minimumTime) database.active.delete(hash);
          }
          return { meta: { changes: 0 } };
        }

        if (sql.startsWith("INSERT INTO site_active_sessions")) {
          const [hash, lastSeen] = values;
          const previous = database.active.get(hash);
          if (previous === undefined || previous <= Number(lastSeen) - 15) {
            database.active.set(hash, Number(lastSeen));
            return { meta: { changes: 1 } };
          }
          return { meta: { changes: 0 } };
        }

        if (sql.startsWith("DELETE FROM site_download_events")) {
          const [minimumTime] = values;
          for (const [eventId, event] of database.downloadEvents) {
            if (event.createdAt < minimumTime) database.downloadEvents.delete(eventId);
          }
          return { meta: { changes: 0 } };
        }

        if (sql.startsWith("INSERT OR IGNORE INTO site_download_events")) {
          const [eventId, day, asset, createdAt] = values;
          if (database.downloadEvents.has(eventId))
            return { meta: { changes: 0 } };
          database.downloadEvents.set(eventId, { day, asset, createdAt });
          const row = database.stats.get(day) || { day, views: 0, sessions: 0, downloads: 0 };
          row.downloads += 1; // Mirrors the migration's AFTER INSERT trigger.
          database.stats.set(day, row);
          return { meta: { changes: 1 } };
        }

        throw new Error("Unexpected SQL in test: " + sql);
      },
      async all() {
        if (sql.startsWith("SELECT day, views, sessions, downloads, github_downloads FROM site_daily_stats")) {
          const [startDay] = values;
          return {
            results: [...database.stats.values()]
              .filter(row => row.day >= startDay)
              .sort((a, b) => a.day.localeCompare(b.day))
          };
        }

        if (sql.startsWith("SELECT captured_at, asset_kind, delta FROM github_download_snapshots")) {
          const [startAt, endAt] = values;
          return {
            results: database.downloadSnapshots
              .filter(row => row.captured_at >= startAt && row.captured_at <= endAt)
              .sort((a, b) => a.captured_at - b.captured_at)
          };
        }

        if (sql.startsWith("SELECT tag_name, published_at, asset_kind, SUM(download_count) AS downloads FROM github_release_asset_state")) {
          const grouped = new Map();
          for (const asset of database.releaseAssets.values()) {
            const key = asset.tag_name + "|" + (asset.published_at || "") + "|" + asset.asset_kind;
            const row = grouped.get(key) || {
              tag_name: asset.tag_name,
              published_at: asset.published_at,
              asset_kind: asset.asset_kind,
              downloads: 0
            };
            row.downloads += asset.download_count;
            grouped.set(key, row);
          }
          return { results: [...grouped.values()] };
        }

        throw new Error("Unexpected SQL in test: " + sql);
      },
      async first() {
        if (sql.startsWith("SELECT download_count FROM github_release_asset_state")) {
          const [assetId] = values;
          const asset = database.releaseAssets.get(Number(assetId));
          return asset ? { download_count: asset.download_count } : null;
        }

        if (sql.startsWith("SELECT COALESCE(SUM(download_count), 0) AS downloads FROM github_release_asset_state")) {
          return {
            downloads: [...database.releaseAssets.values()]
              .reduce((sum, asset) => sum + asset.download_count, 0)
          };
        }

        if (sql.startsWith("SELECT COUNT(*) AS active FROM site_active_sessions")) {
          const [minimumTime] = values;
          return {
            active: [...database.active.values()].filter(lastSeen => lastSeen >= minimumTime).length
          };
        }

        throw new Error("Unexpected SQL in test: " + sql);
      }
    };
  }
}

function postJson(path, payload, requestOrigin = origin) {
  return new Request("https://stats.example.test" + path, {
    method: "POST",
    headers: {
      Origin: requestOrigin,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });
}

function visitRequest(sessionId, requestOrigin = origin) {
  return postJson("/v1/site/visit", { sessionId }, requestOrigin);
}

function statsRequest(days = 30) {
  return new Request("https://stats.example.test/v1/site/stats?days=" + days, {
    headers: { Origin: origin }
  });
}

function beaconDownloadRequest(payload) {
  return new Request("https://stats.example.test/v1/site/download", {
    method: "POST",
    headers: {
      Origin: origin,
      "Content-Type": "text/plain;charset=UTF-8"
    },
    body: JSON.stringify(payload)
  });
}

test("health endpoint reports the site statistics service", async () => {
  const response = await worker.fetch(
    new Request("https://stats.example.test/health"),
    env
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    status: "ok",
    service: "winoptimizer-site-statistics"
  });
});

test("health response includes no-store and security headers", async () => {
  const response = await worker.fetch(new Request("https://stats.example.test/health"), env);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
});

test("CORS only grants the configured website origin", async () => {
  const allowed = await worker.fetch(statsRequest(), { ...env, DB: new FakeD1() });
  assert.equal(allowed.headers.get("access-control-allow-origin"), origin);

  const deniedRequest = new Request("https://stats.example.test/v1/site/stats", {
    headers: { Origin: "https://attacker.example" }
  });
  const deniedResponse = await worker.fetch(deniedRequest, { ...env, DB: new FakeD1() });
  assert.equal(deniedResponse.status, 403);

  const noOriginRequest = new Request("https://stats.example.test/v1/site/visit", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: "90bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6" })
  });
  const noOriginResponse = await worker.fetch(noOriginRequest, { ...env, DB: new FakeD1() });
  assert.equal(noOriginResponse.status, 403);
});

test("visit endpoint rejects invalid session identifiers", async () => {
  const response = await worker.fetch(visitRequest("not-a-guid"), { ...env, DB: new FakeD1() });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "A valid tab sessionId is required" });
});

test("one tab session counts once per day while each page load counts as a view", async () => {
  const DB = new FakeD1();
  const sessionId = "90bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6";

  const first = await worker.fetch(visitRequest(sessionId), { ...env, DB });
  const second = await worker.fetch(visitRequest(sessionId), { ...env, DB });
  const otherTab = await worker.fetch(
    visitRequest("a0bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6"),
    { ...env, DB }
  );

  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(otherTab.status, 202);

  const stats = await worker.fetch(statsRequest(7), { ...env, DB });
  const payload = await stats.json();
  assert.equal(payload.today.views, 3);
  assert.equal(payload.today.sessions, 2);
  assert.equal(payload.totals.views, 3);
  assert.equal(payload.totals.sessions, 2);
  assert.equal(payload.today.downloads, 0);
  assert.equal(payload.today.downloadClicks, 0);
  assert.equal(payload.activeNow, 0);
  assert.equal(payload.daily.length, 7);
});

test("heartbeat counts active tabs and de-duplicates the same tab", async () => {
  const DB = new FakeD1();
  const firstId = "90bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6";
  const secondId = "a0bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6";

  const first = await worker.fetch(postJson("/v1/site/heartbeat", { sessionId: firstId }), { ...env, DB });
  const repeated = await worker.fetch(postJson("/v1/site/heartbeat", { sessionId: firstId }), { ...env, DB });
  const second = await worker.fetch(postJson("/v1/site/heartbeat", { sessionId: secondId }), { ...env, DB });

  assert.equal(first.status, 202);
  assert.equal(repeated.status, 202);
  assert.equal(second.status, 202);
  assert.equal((await second.json()).activeNow, 2);
});

test("download events count once per idempotency key and reject unknown assets", async () => {
  const DB = new FakeD1();
  const eventId = "90bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6";
  const payload = { eventId, asset: "stable-installer" };

  const first = await worker.fetch(beaconDownloadRequest(payload), { ...env, DB });
  const duplicate = await worker.fetch(postJson("/v1/site/download", payload), { ...env, DB });
  const other = await worker.fetch(postJson("/v1/site/download", {
    eventId: "a0bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6",
    asset: "stable-installer"
  }), { ...env, DB });
  const rejected = await worker.fetch(postJson("/v1/site/download", {
    eventId: "b0bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6",
    asset: "arbitrary-url"
  }), { ...env, DB });

  assert.equal(first.status, 202);
  assert.equal(duplicate.status, 202);
  assert.equal(other.status, 202);
  assert.equal(rejected.status, 400);

  const stats = await worker.fetch(statsRequest(7), { ...env, DB });
  const data = await stats.json();
  assert.equal(data.today.downloads, 0);
  assert.equal(data.today.downloadClicks, 2);
  assert.equal(data.totals.downloads, 0);
  assert.equal(data.totals.downloadClicks, 2);
});

test("statistics endpoints are unavailable without the D1 binding", async () => {
  const stats = await worker.fetch(statsRequest(), env);
  const heartbeat = await worker.fetch(postJson("/v1/site/heartbeat", {
    sessionId: "90bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6"
  }), env);
  assert.equal(stats.status, 503);
  assert.equal(heartbeat.status, 503);
});

test("hourly scheduled cleanup expires old analytics rows outside request paths", async () => {
  const DB = new FakeD1();
  const now = Math.floor(Date.now() / 1000);
  const today = new Date(now * 1000).toISOString().slice(0, 10);
  DB.sessions.add("2020-01-01|old-session-hash");
  DB.sessions.add(today + "|current-session-hash");
  DB.active.set("expired-tab", now - 300);
  DB.active.set("active-tab", now - 30);
  DB.downloadEvents.set("expired-event", { createdAt: now - 31 * 24 * 60 * 60 });
  DB.downloadEvents.set("current-event", { createdAt: now });
  DB.downloadSnapshots.push(
    { captured_at: now - 46 * 24 * 60 * 60, asset_id: 1, tag_name: "v1", asset_kind: "installer", delta: 1, cumulative: 1 },
    { captured_at: now, asset_id: 2, tag_name: "v2", asset_kind: "portable", delta: 0, cumulative: 0 }
  );

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("[]", {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });

  try {
    await worker.scheduled({ scheduledTime: Date.now() }, { ...env, DB });

    assert.equal(DB.sessions.has("2020-01-01|old-session-hash"), false);
    assert.equal(DB.sessions.has(today + "|current-session-hash"), true);
    assert.equal(DB.active.has("expired-tab"), false);
    assert.equal(DB.active.has("active-tab"), true);
    assert.equal(DB.downloadEvents.has("expired-event"), false);
    assert.equal(DB.downloadEvents.has("current-event"), true);
    assert.equal(DB.downloadSnapshots.length, 1);
    assert.equal(DB.downloadSnapshots[0].asset_id, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scheduled GitHub sync records real installer and portable download deltas once", async () => {
  const DB = new FakeD1();
  const originalFetch = globalThis.fetch;
  const releases = [{
    tag_name: "v1.2.3",
    published_at: "2026-12-01T10:00:00Z",
    draft: false,
    assets: [
      { id: 101, name: "WinOptimizer-Setup.exe", state: "uploaded", download_count: 10 },
      { id: 102, name: "WinOptimizer-win-x64.zip", state: "uploaded", download_count: 4 },
      { id: 103, name: "checksums.txt", state: "uploaded", download_count: 99 }
    ]
  }];

  globalThis.fetch = async (url, options) => {
    assert.match(String(url), /api\.github\.com\/repos\/reikidod\/WinOptimazer\/releases/);
    assert.equal(options.headers.Accept, "application/vnd.github+json");
    return new Response(JSON.stringify(releases), {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  try {
    await worker.scheduled({ scheduledTime: Date.now() }, { ...env, DB });
    assert.equal(DB.releaseAssets.size, 2);
    assert.equal(DB.downloadSnapshots.length, 2);
    assert.equal(DB.downloadSnapshots.reduce((sum, row) => sum + row.delta, 0), 0);

    releases[0].assets[0].download_count = 13;
    releases[0].assets[1].download_count = 6;
    await worker.scheduled({ scheduledTime: Date.now() }, { ...env, DB });
    await worker.scheduled({ scheduledTime: Date.now() }, { ...env, DB });

    const daily = [...DB.stats.values()];
    assert.equal(daily.reduce((sum, row) => sum + row.github_downloads, 0), 5);
    assert.equal(DB.downloadSnapshots.reduce((sum, row) => sum + row.delta, 0), 5);

    const statsResponse = await worker.fetch(statsRequest(30), { ...env, DB });
    const stats = await statsResponse.json();
    assert.equal(stats.today.downloads, 5);
    assert.equal(stats.totals.downloads, 5);
    assert.equal(stats.totals.lifetimeDownloads, 19);

    const releaseResponse = await worker.fetch(
      new Request("https://stats.example.test/v1/site/releases", { headers: { Origin: origin } }),
      { ...env, DB }
    );
    const releaseStats = await releaseResponse.json();
    assert.equal(releaseStats.totals.installer, 13);
    assert.equal(releaseStats.totals.portable, 6);
    assert.equal(releaseStats.releases[0].total, 19);

    const seriesResponse = await worker.fetch(
      new Request("https://stats.example.test/v1/site/downloads?period=24h", { headers: { Origin: origin } }),
      { ...env, DB }
    );
    const series = await seriesResponse.json();
    assert.equal(series.total, 5);
    assert.equal(series.installer, 3);
    assert.equal(series.portable, 2);
    assert.equal(series.series.length, 24);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("visit endpoint enforces streamed body size limits", async () => {
  const request = new Request("https://stats.example.test/v1/site/visit", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: "x".repeat(2_000) })
  });
  const DB = new FakeD1();
  const response = await worker.fetch(request, { ...env, DB });

  assert.equal(response.status, 413);
  assert.equal(DB.stats.size, 0);
});

test("download beacon enforces streamed body size limits", async () => {
  const request = new Request("https://stats.example.test/v1/site/download", {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "text/plain;charset=UTF-8" },
    body: JSON.stringify({ eventId: "90bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6", asset: "stable-installer", padding: "x".repeat(2_000) })
  });
  const DB = new FakeD1();
  const response = await worker.fetch(request, { ...env, DB });

  assert.equal(response.status, 413);
  assert.equal(DB.downloadEvents.size, 0);
});

test("download analytics rejects unsupported periods", async () => {
  const response = await worker.fetch(
    new Request("https://stats.example.test/v1/site/downloads?period=all", { headers: { Origin: origin } }),
    { ...env, DB: new FakeD1() }
  );
  assert.equal(response.status, 400);
});

test("GitHub release API errors do not create a partial snapshot", async () => {
  const DB = new FakeD1();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("rate limited", { status: 403 });
  try {
    await assert.rejects(() => worker.scheduled({ scheduledTime: Date.now() }, { ...env, DB }));
    assert.equal(DB.releaseAssets.size, 0);
    assert.equal(DB.downloadSnapshots.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
