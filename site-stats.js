(() => {
  const API = "https://api.winoptimizer.com";
  const SESSION_KEY = "winoptimizer.siteStats.tabSession.v1";
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  const createUuid = () => {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    return hex.slice(0, 8) + "-" + hex.slice(8, 12) + "-" + hex.slice(12, 16) + "-" +
      hex.slice(16, 20) + "-" + hex.slice(20);
  };

  const getSessionId = () => {
    try {
      const saved = sessionStorage.getItem(SESSION_KEY);
      if (saved && uuidPattern.test(saved)) return saved;
      const value = createUuid();
      sessionStorage.setItem(SESSION_KEY, value);
      return value;
    } catch {
      try { return createUuid(); }
      catch { return null; }
    }
  };

  const numberFormat = new Intl.NumberFormat("ru-RU");
  const setText = (id, value) => {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
  };

  const postJson = async (path, payload, keepalive = false) => {
    const response = await fetch(API + path, {
      method: "POST",
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      keepalive,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "HTTP " + response.status);
    }
    return response.json().catch(() => ({}));
  };

  const trackPageView = async () => {
    const sessionId = getSessionId();
    if (!sessionId) throw new Error("Не удалось создать идентификатор сессии.");
    await postJson("/v1/site/visit", { sessionId }, true);
  };

  const sendHeartbeat = async () => {
    if (document.visibilityState !== "visible") return;
    const sessionId = getSessionId();
    if (!sessionId) return;

    const data = await postJson("/v1/site/heartbeat", { sessionId }, true);
    if (typeof data.activeNow === "number")
      setText("siteStatsOnline", numberFormat.format(data.activeNow));
  };

  const trackDownloadClicks = () => {
    document.querySelectorAll("[data-download-asset]").forEach(link => {
      link.addEventListener("click", () => {
        const asset = link.getAttribute("data-download-asset");
        if (!asset) return;

        // This records a download start (a click), not a confirmed completed file transfer.
        const payload = JSON.stringify({ eventId: createUuid(), asset });
        if (typeof navigator.sendBeacon === "function") {
          const queued = navigator.sendBeacon(
            API + "/v1/site/download",
            new Blob([payload], { type: "text/plain;charset=UTF-8" })
          );
          if (queued) return;
        }
        void postJson("/v1/site/download", JSON.parse(payload), true).catch(() => {
          // Analytics must never interfere with the actual GitHub download.
        });
      }, { capture: true });
    });
  };

  const renderChart = (rows, rootId, valueKey) => {
    const root = document.getElementById(rootId);
    if (!root) return;

    root.replaceChildren();
    root.style.gridTemplateColumns = `repeat(${Math.max(1, rows.length)}, minmax(0, 1fr))`;
    root.style.minWidth = rows.length > 12 ? `${rows.length * 30}px` : "0";
    const values = rows.map(row => Math.max(0, Number(row[valueKey]) || 0));
    const max = Math.max(1, ...values);

    rows.forEach((row, index) => {
      const column = document.createElement("div");
      column.className = "site-stats-bar-column";

      const value = document.createElement("span");
      value.className = "site-stats-bar-value";
      value.textContent = numberFormat.format(values[index]);

      const track = document.createElement("div");
      track.className = "site-stats-bar-track";
      track.setAttribute("aria-hidden", "true");

      const bar = document.createElement("div");
      bar.className = "site-stats-bar";
      bar.style.height = Math.max(values[index] > 0 ? 5 : 0, values[index] / max * 100) + "%";
      track.append(bar);

      const label = document.createElement("span");
      label.className = "site-stats-bar-label";
      if (row.label) {
        label.textContent = row.label;
      } else {
        const date = new Date(row.day + "T00:00:00Z");
        label.textContent = new Intl.DateTimeFormat("ru-RU", {
          day: "2-digit", month: "2-digit", timeZone: "UTC"
        }).format(date);
      }

      column.append(value, track, label);
      root.append(column);
    });
  };

  const loadDownloadSeries = async (period = "7d") => {
    const response = await fetch(API + "/v1/site/downloads?period=" + encodeURIComponent(period), {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers: { Accept: "application/json" }
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const data = await response.json();
    renderChart(data.series || [], "siteStatsDownloadsChart", "downloads");
    setText("siteStatsDownloadsPeriodTotal", numberFormat.format(data.total || 0));
    return data;
  };

  const loadReleaseStatistics = async () => {
    const response = await fetch(API + "/v1/site/releases", {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers: { Accept: "application/json" }
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const data = await response.json();
    setText("siteStatsLifetimeDownloads", numberFormat.format(data.totals?.downloads || 0));

    const root = document.getElementById("siteStatsReleases");
    if (!root) return data;
    root.replaceChildren();

    const releases = Array.isArray(data.releases) ? data.releases : [];
    if (!releases.length) {
      const empty = document.createElement("p");
      empty.className = "site-stats-loading";
      empty.textContent = "Ожидаем первый опрос GitHub Releases.";
      root.append(empty);
      return data;
    }

    const table = document.createElement("table");
    table.className = "site-stats-release-table";
    const head = document.createElement("thead");
    const headerRow = document.createElement("tr");
    ["Версия", "Установщик", "Портативная", "Всего"].forEach(value => {
      const cell = document.createElement("th");
      cell.scope = "col";
      cell.textContent = value;
      headerRow.append(cell);
    });
    head.append(headerRow);
    const body = document.createElement("tbody");

    releases.slice(0, 20).forEach(release => {
      const row = document.createElement("tr");
      [release.tag, numberFormat.format(release.installer || 0),
        numberFormat.format(release.portable || 0), numberFormat.format(release.total || 0)]
        .forEach(value => {
          const cell = document.createElement("td");
          cell.textContent = String(value);
          row.append(cell);
        });
      body.append(row);
    });

    table.append(head, body);
    root.append(table);
    return data;
  };

  const loadStatistics = async () => {
    const response = await fetch(API + "/v1/site/stats?days=30", {
      method: "GET",
      mode: "cors",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers: { Accept: "application/json" }
    });

    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      throw new Error(payload.error || "HTTP " + response.status);
    }

    const data = await response.json();
    setText("siteStatsViewsToday", numberFormat.format(data.today?.views || 0));
    setText("siteStatsSessionsToday", numberFormat.format(data.today?.sessions || 0));
    setText("siteStatsDownloadsToday", numberFormat.format(data.today?.downloads || 0));
    setText("siteStatsViews30", numberFormat.format(data.totals?.views || 0));
    setText("siteStatsDownloads30", numberFormat.format(data.totals?.downloads || 0));
    setText("siteStatsLifetimeDownloads", numberFormat.format(data.totals?.lifetimeDownloads || 0));
    setText("siteStatsOnline", numberFormat.format(data.activeNow || 0));
    const lastSevenDays = (data.daily || []).slice(-7);
    renderChart(lastSevenDays, "siteStatsChart", "views");
    setText("siteStatsUpdated", "Обновлено: " + new Intl.DateTimeFormat("ru-RU", {
      hour: "2-digit", minute: "2-digit"
    }).format(new Date()));
    setText("siteStatsStatus", "Счётчик работает. Онлайн-показатель обновляется по сигналам активных вкладок.");
  };

  const initialize = async () => {
    trackDownloadClicks();

    const results = await Promise.allSettled([
      trackPageView(),
      sendHeartbeat(),
      loadStatistics(),
      loadDownloadSeries("7d"),
      loadReleaseStatistics()
    ]);
    if (results.some(result => result.status === "rejected")) {
      setText("siteStatsStatus", "Часть статистики временно недоступна. Работа сайта и загрузок не затронута.");
    }

    document.querySelectorAll("[data-download-period]").forEach(button => {
      button.addEventListener("click", () => {
        const period = button.getAttribute("data-download-period");
        if (!period) return;
        document.querySelectorAll("[data-download-period]").forEach(item => {
          const selected = item === button;
          item.classList.toggle("active", selected);
          item.setAttribute("aria-pressed", selected ? "true" : "false");
        });
        void loadDownloadSeries(period).catch(() => {
          setText("siteStatsStatus", "Не удалось обновить график загрузок. Попробуйте позже.");
        });
      });
    });

    // Tabs send a lightweight heartbeat only while visible. Release counters are refreshed less often.
    window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void sendHeartbeat().catch(() => {});
      void loadStatistics().catch(() => {});
    }, 30_000);
    window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      const selected = document.querySelector("[data-download-period].active");
      void loadDownloadSeries(selected?.getAttribute("data-download-period") || "7d").catch(() => {});
      void loadReleaseStatistics().catch(() => {});
    }, 5 * 60_000);

    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible")
        void sendHeartbeat().catch(() => {});
    });
  };

  void initialize();
})();
