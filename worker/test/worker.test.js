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

        if (sql.startsWith("INSERT INTO site_daily_stats")) {
          const [day, sessions] = values;
          const row = database.stats.get(day) || { day, views: 0, sessions: 0, downloads: 0 };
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
        if (sql.startsWith("SELECT day, views, sessions, downloads FROM site_daily_stats")) {
          const [startDay] = values;
          return {
            results: [...database.stats.values()]
              .filter(row => row.day >= startDay)
              .sort((a, b) => a.day.localeCompare(b.day))
          };
        }

        throw new Error("Unexpected SQL in test: " + sql);
      },
      async first() {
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
  assert.equal(data.today.downloads, 2);
  assert.equal(data.totals.downloads, 2);
});

test("statistics endpoints are unavailable without the D1 binding", async () => {
  const stats = await worker.fetch(statsRequest(), env);
  const heartbeat = await worker.fetch(postJson("/v1/site/heartbeat", {
    sessionId: "90bd0d8e-8c16-4d3d-9f31-9d0f1e4ccfd6"
  }), env);
  assert.equal(stats.status, 503);
  assert.equal(heartbeat.status, 503);
});
