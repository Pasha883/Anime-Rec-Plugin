/* Akane v0.12.9 — персональные кросс-доменные рекомендации на главных страницах AnimeLib, MangaLib и RanobeLib.
 *
 * token (localStorage) -> умный загрузчик папок (/bookmarks/folder/{userId} по Site-Id 5, 1, 3)
 *   -> сервер рекомендаций (через background SW) -> бережный резолв карточек (токен-бакет + словарь)
 *   -> чистая семантическая фабрика карточек (SVG ★, WN/LN и пиксель-арт переливание).
 */
(() => {
  "use strict";

  // LibGroup requests stay in the content script. Only recommendation queries go to the worker.
  const ANILIB_HOSTS = ["https://api.cdnlibs.org/api", "https://hapi.hentaicdn.org/api"];

  const SECTION_ID = "ruby-recs";
  const STYLE_ID = "ruby-recs-style";
  const BUILD_VERSION = "0.12.9";
  const LIB_CACHE_SCHEMA = 1;
  const TITLE = "Рекомендации от Akane";
  const LOADING_TITLE = "Akane готовит Вам рекомендации";

  const SERVER_TOP_K = 44;        // сколько тайтлов просим у модели (с запасом под фильтры и до 28 карточек)
  const DEFAULT_MAX_CARDS = 21;   // 21 карточка = ровно 3 полных экрана по 7 карточек в контейнере 1114px!
  const PROGRESSIVE_BATCH = 8;    // прогрессивная отрисовка первых 8 карточек без ожидания всего пула
  const MAX_HISTORY = 200;        // длина секвенциального окна истории
  const MAX_PAGES = 15;           // максимум страниц пагинации на одну папку
  const SKELETON_COUNT = 10;      // число карточек Zero-CLS скелетона
  const SEARCH_CONCURRENCY = 2;   // бережная параллельность поиска карточек
  const MIN_SEARCH_GAP_MS = 150;  // минимальный глобальный интервал между поисковыми запросами (токен-бакет)
  const MAX_429_RETRIES = 2;      // до 2 повторов на том же хосте с общим cooldown без фоллбэка на hapi

  function currentMaxCards() {
    const n = Math.round(Number(SETTINGS?.maxCards));
    return Number.isFinite(n) && n >= 8 ? Math.min(28, n) : DEFAULT_MAX_CARDS;
  }

  function currentPoolTarget() {
    return Math.min(28, Math.max(24, currentMaxCards() + 4));
  }

  const ST = { WATCHING: 21, PLANNED: 22, DROPPED: 23, COMPLETED: 24, FAVORITE: 25, REWATCHING: 26, ONHOLD: 27 };
  const OLD_STATUS_MAP = {
    1: ST.WATCHING,
    2: ST.PLANNED,
    3: ST.DROPPED,
    4: ST.COMPLETED,
    5: ST.FAVORITE,
    6: ST.REWATCHING,
    7: ST.ONHOLD,
  };

  const SITE_CONFIGS = {
    anime: {
      key: "anime",
      label: "AnimeLib",
      shortLabel: "Аниме",
      siteId: "5",
      searchPath: "/anime",
      mediaTypes: ["anime"],
      pathSegment: "anime",
      fallbackType: "Аниме",
      folders: [ST.WATCHING, ST.DROPPED, ST.COMPLETED, ST.FAVORITE, ST.REWATCHING, ST.ONHOLD],
      statusMap: null,
      accent: "#7e57c2",
    },
    manga: {
      key: "manga",
      label: "MangaLib",
      shortLabel: "Манга",
      siteId: "1",
      searchPath: "/manga",
      mediaTypes: ["manga", "oneshot"],
      pathSegment: "manga",
      fallbackType: "Манга",
      folders: [1, 3, 4, 5, 6, 7],
      statusMap: OLD_STATUS_MAP,
      accent: "#ff9100",
    },
    ranobe: {
      key: "ranobe",
      label: "RanobeLib",
      shortLabel: "Ранобэ",
      siteId: "3",
      searchPath: "/manga",
      mediaTypes: ["ranobe"],
      pathSegment: "book",
      fallbackType: "Ранобэ",
      folders: [1, 3, 4, 5, 6, 7],
      statusMap: OLD_STATUS_MAP,
      accent: "#2196f3",
    },
  };

  const MODES = [
    {
      id: "personal",
      label: "Для вас",
      hint: "Лучшие попадания во вкус без прямых сиквелов и адаптаций просмотренного",
      params: { dedup_franchise: true, strict: false, dp_min_novel: 0, pop_debias: 0.0 },
    },
    {
      id: "franchise",
      label: "С франшизами",
      hint: "Непросмотренные продолжения, фильмы, спин-оффы и первоисточники любимых вселенных в балансе с новинками",
      params: { dedup_franchise: false, strict: false, dp_min_novel: 16, dp_max_direct: 16, pop_debias: 0.0 },
    },
    {
      id: "gems",
      label: "Редкие находки",
      hint: "Строго новые вселенные с подавлением мейнстрима — культовые и нишевые тайтлы по глубокому совпадению вкуса",
      params: { dedup_franchise: true, strict: true, dp_min_novel: 0, pop_debias: 0.70 },
    },
  ];

  function detectSite() {
    const dataId = String(document.documentElement?.dataset?.id || "").trim();
    if (dataId === "1") return SITE_CONFIGS.manga;
    if (dataId === "3") return SITE_CONFIGS.ranobe;
    if (dataId === "5") return SITE_CONFIGS.anime;
    const h = String(location.hostname || "").toLowerCase();
    if (h.includes("mangalib")) return SITE_CONFIGS.manga;
    if (h.includes("ranobelib")) return SITE_CONFIGS.ranobe;
    if (h.includes("animelib") || h.includes("anilib")) return SITE_CONFIGS.anime;
    return null;
  }

  if (!detectSite()) return;
  const HISTORY_SITES = [SITE_CONFIGS.anime, SITE_CONFIGS.manga, SITE_CONFIGS.ranobe];

  // === settings & IPC =========================================================
  let SETTINGS = RubySettings.DEFAULTS;
  const settingsReady = RubySettings.getSettings()
    .then((s) => {
      SETTINGS = s;
      return s;
    })
    .catch(() => SETTINGS);
  RubySettings.onSettingsChanged((s) => {
    SETTINGS = s;
    activeRunId++;
    rebuildFromSettings();
  });
  RubySettings.onPulse(() => {
    activeRunId++;
    rebuildFromSettings({ forceNetwork: true });
  });

  if (chrome?.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg?.type === "OPEN_RUBY_SETTINGS") {
        const tok = findToken();
        const uid = tok && userIdFromToken(tok);
        openSettings(uid || null);
      }
    });
  }

  function bg(o) {
    return new Promise((res) => {
      try {
        chrome.runtime.sendMessage({ type: "AKANE_RECOMMEND", ...o }, (resp) => {
          if (chrome.runtime?.lastError) {
            res({ ok: false, status: 0, error: chrome.runtime.lastError.message });
            return;
          }
          res(resp || { ok: false, status: 0 });
        });
      } catch (e) {
        res({ ok: false, status: 0, error: String(e) });
      }
    });
  }

  // === Rate-Limit Safe LibGroup Client (Shared 429 Cooldown + Paced Token Bucket) ===
  // Важно: api.cdnlibs.org и hapi.hentaicdn.org делят общий лимит ~60 req/min на IP!
  // Поэтому при HTTP 429 НЕ переключаем хост (иначе шторм запросов удваивается), а выставляем
  // общий rateLimitUntil для всех активных воркеров. Фоллбэк на второй хост — только при 403 / 5xx / сбое сети.
  let anilibHost = 0;
  let rateLimitUntil = 0;
  let nextSearchSlotAt = 0;

  const sleepMs = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

  function parseRetryAfterMs(resp, retryIdx) {
    const fallback = retryIdx === 0 ? 1800 : 3500;
    try {
      const ra = resp?.headers?.get?.("Retry-After") || resp?.headers?.get?.("retry-after");
      if (ra) {
        const secs = Number(ra);
        if (Number.isFinite(secs) && secs > 0) {
          return Math.min(15000, Math.max(fallback, Math.ceil(secs * 1000)));
        }
        const dateMs = Date.parse(ra);
        if (Number.isFinite(dateMs) && dateMs > Date.now()) {
          return Math.min(15000, Math.max(fallback, dateMs - Date.now()));
        }
      }
    } catch (_) {}
    return fallback;
  }

  async function waitCooldown(shouldAbort) {
    while (Date.now() < rateLimitUntil) {
      if (shouldAbort?.()) return false;
      await sleepMs(rateLimitUntil - Date.now());
    }
    return !shouldAbort?.();
  }

  async function acquirePacedSlot(shouldAbort) {
    for (;;) {
      if (shouldAbort?.()) return false;
      const now = Date.now();
      if (now < rateLimitUntil) {
        await sleepMs(rateLimitUntil - now);
        continue;
      }
      if (now < nextSearchSlotAt) {
        await sleepMs(nextSearchSlotAt - now);
        continue;
      }
      nextSearchSlotAt = Date.now() + MIN_SEARCH_GAP_MS;
      return true;
    }
  }

  async function anilib(path, headers, opts = {}) {
    const { timeoutMs = 14000, paced = false, shouldAbort = null } =
      typeof opts === "number" ? { timeoutMs: opts } : opts || {};
    let last = { ok: false, status: 0, json: null };

    for (let k = 0; k < ANILIB_HOSTS.length; k++) {
      const i = (anilibHost + k) % ANILIB_HOSTS.length;
      let retry429 = 0;

      for (;;) {
        const ready = paced ? await acquirePacedSlot(shouldAbort) : await waitCooldown(shouldAbort);
        if (!ready) return { ok: false, status: 0, aborted: true, json: null };

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        try {
          const r = await fetch(ANILIB_HOSTS[i] + path, {
            method: "GET",
            headers,
            credentials: "omit",
            referrerPolicy: "origin-when-cross-origin",
            signal: ctrl.signal,
          });
          const text = await r.text();
          let json = null;
          if (text) {
            try { json = JSON.parse(text); } catch (_) {}
          }
          last = { ok: r.ok, status: r.status, json };

          if (r.ok && json) {
            anilibHost = i;
            return last;
          }

          if (r.status === 429) {
            const retryMs = parseRetryAfterMs(r, retry429);
            rateLimitUntil = Math.max(rateLimitUntil, Date.now() + retryMs);
            if (retry429 < MAX_429_RETRIES) {
              retry429++;
              continue; // ждём общий rateLimitUntil и повторяем ТОТ ЖЕ хост (0 дублей на hapi!)
            }
            return last; // исчерпали повторы 429 — возвращаем без фоллбэка на второй хост
          }

          // 400/401/404/422 — клиентская ошибка, второй хост вернёт то же самое
          if (r.status >= 400 && r.status < 500 && r.status !== 403) {
            return last;
          }

          // 403 или 5xx -> переключаемся во внешнем цикле на второй хост
          break;
        } catch (_) {
          // сетевой сбой / CORS / таймаут -> переключаемся на второй хост
          break;
        } finally {
          clearTimeout(timer);
        }
      }
    }
    return last;
  }

  // === auth ===================================================================
  const JWT_RE = /eyJ[\w-]+\.[\w-]+\.[\w-]+/;
  function findToken() {
    try {
      const t = JSON.parse(localStorage.getItem("auth") || "null")?.token?.access_token;
      if (typeof t === "string" && JWT_RE.test(t)) return t.match(JWT_RE)[0];
    } catch (_) {}
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i) || "";
        if (key.startsWith("ruby:")) continue;
        const m = (localStorage.getItem(key) || "").match(JWT_RE);
        if (m) return m[0];
      }
    } catch (_) {}
    return null;
  }

  function userIdFromToken(t) {
    try {
      let b64 = t.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4 !== 0) b64 += "=";
      const sub = JSON.parse(atob(b64))?.sub;
      return sub != null && String(sub).trim() !== "" ? String(sub).trim() : null;
    } catch (_) {
      return null;
    }
  }

  const authHeaders = (t, site) => ({
    Authorization: "Bearer " + t,
    "Site-Id": site.siteId,
    Accept: "application/json",
  });

  // === Smart Cross-Site Library Loader ========================================
  const BOOST = new Set([ST.FAVORITE, ST.REWATCHING]);
  const CORE = new Set([ST.WATCHING, ST.COMPLETED, ST.ONHOLD]);
  const SEEN_STATUSES = new Set([ST.WATCHING, ST.DROPPED, ST.COMPLETED, ST.FAVORITE, ST.REWATCHING, ST.ONHOLD]);

  function tsOf(it) {
    const v = it?.updated_at ?? it?.created_at ?? it?.updatedAt ?? it?.createdAt;
    if (v == null) return 0;
    if (typeof v === "number") return v < 1e12 ? v * 1000 : v;
    const p = Date.parse(v);
    return Number.isFinite(p) ? p : 0;
  }

  function mediaName(md) {
    return String(md?.name || md?.eng_name || md?.rus_name || "").trim();
  }

  function mediaKey(site, md, name) {
    const aid = Number(md?.anilist_id ?? md?.anilistId ?? md?.anilistID);
    if (Number.isInteger(aid) && aid > 0) return `${site.key}:al:${aid}`;
    const slug = md?.slug_url || md?.slug;
    if (slug) return `${site.key}:slug:${slug}`;
    return `${site.key}:name:${String(name).toLowerCase().trim()}`;
  }

  function mediaValue(md, name) {
    const aid = Number(md?.anilist_id ?? md?.anilistId ?? md?.anilistID);
    return Number.isInteger(aid) && aid > 0 ? aid : name;
  }

  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/ё/g, "е")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();

  function classifyDiscoveredFolder(site, folder) {
    const fid = Number(folder?.id);
    const name = String(folder?.name || "").trim();
    if (fid === 2 || fid === 22 || /^(в планах|запланировано)$/i.test(name)) {
      return ST.PLANNED; // tier -1 -> пропускаем
    }
    if (Boolean(folder?.is_abandoned) || fid === 3 || fid === 23 || /^брошено$/i.test(name)) {
      return ST.DROPPED; // tier 0 -> голова
    }
    if (fid === 5 || fid === 6 || fid === 25 || fid === 26 || /любим|пересматр|перечит/i.test(name)) {
      return ST.FAVORITE; // tier 2 -> хвост
    }
    return ST.WATCHING; // tier 1 -> обычные + любые пользовательские папки (>50)
  }

  function normalizedStatus(site, raw, fallbackSemanticStatus) {
    if (fallbackSemanticStatus && SEEN_STATUSES.has(fallbackSemanticStatus)) {
      const mappedRaw = Number.isFinite(Number(raw)) ? (site.statusMap?.[Number(raw)] || Number(raw)) : 0;
      if (BOOST.has(mappedRaw) || BOOST.has(fallbackSemanticStatus)) return ST.FAVORITE;
      if (mappedRaw === ST.DROPPED && fallbackSemanticStatus === ST.DROPPED) return ST.DROPPED;
      return fallbackSemanticStatus;
    }
    const v = Number.isFinite(Number(raw)) ? Number(raw) : fallbackSemanticStatus;
    return site.statusMap?.[v] || v;
  }

  function watchedKeysForSite(site, md, name, status) {
    if (!SEEN_STATUSES.has(status)) return [];
    const keys = [];
    const aid = Number(md?.anilist_id ?? md?.anilistId ?? md?.anilistID);
    if (Number.isInteger(aid) && aid > 0) keys.push(`al:${aid}`);
    const slug = md?.slug_url || md?.slug;
    if (slug) keys.push(`${site.key}:slug:${slug}`);
    if (name) keys.push(`${site.key}:name:${norm(name)}`);
    return keys;
  }

  function recKeys(m, siteKey) {
    const keys = [];
    const aid = Number(m?.anilist_id ?? m?.anilistId ?? m?.anilistID);
    if (Number.isInteger(aid) && aid > 0) keys.push(`al:${aid}`);
    const slug = m?.slug_url || m?.slug;
    if (slug) {
      keys.push(`${siteKey}:slug:${slug}`);
      keys.push(`slug:${slug}`); // совместимость со старыми записями кеша 0.11.1
    }
    for (const nm of [m?.name, m?.rus_name, m?.eng_name]) {
      if (nm) {
        keys.push(`${siteKey}:name:${norm(nm)}`);
        keys.push(`name:${norm(nm)}`);
      }
    }
    return keys;
  }

  async function mapLimit(arr, limit, fn) {
    if (!arr.length) return [];
    const out = new Array(arr.length);
    let i = 0;
    const worker = async () => {
      while (i < arr.length) {
        const idx = i++;
        out[idx] = await fn(arr[idx], idx);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, arr.length) }, worker));
    return out;
  }

  async function fetchFolderPages(tok, userId, site, folderId, tracker) {
    const all = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await anilib(
        `/bookmarks?user_id=${encodeURIComponent(userId)}&status=${encodeURIComponent(folderId)}&page=${page}`,
        authHeaders(tok, site)
      );
      if (!r.ok) {
        tracker.recordErr(r.status);
        break;
      }
      const data = r?.json?.data;
      if (!Array.isArray(data)) {
        tracker.recordErr(r.status);
        break;
      }
      tracker.bookmarkOk++;
      if (!data.length) break;
      if (page > 1 && all.length && data[0]?.id && data[0]?.id === all[0]?.id) break;
      all.push(...data);

      const meta = r.json?.meta || {};
      const links = r.json?.links || {};
      const hasNext = Boolean(
        meta.next_page_url ||
          links.next ||
          meta.has_next_page === true ||
          (Number(meta.current_page) > 0 && Number(meta.last_page) > Number(meta.current_page))
      );
      if (!hasNext) break;
    }
    return all;
  }

  let inFlightLib = null;

  async function fetchLibraryImpl(tok, userId, { forceNetwork = false } = {}) {
    const libTtlMs = (Number(SETTINGS.refreshHours) || 6) * 3600e3;
    if (!forceNetwork) {
      try {
        const cachedLib = await RubySettings.getLibCache(userId);
        if (
          cachedLib &&
          (cachedLib.schema === LIB_CACHE_SCHEMA || Boolean(cachedLib.version)) &&
          Array.isArray(cachedLib.history) &&
          cachedLib.history.length > 0 &&
          Date.now() - Number(cachedLib.builtAt || 0) < libTtlMs
        ) {
          return {
            history: cachedLib.history,
            watched: Array.isArray(cachedLib.watched) ? cachedLib.watched : [],
            countsBySite: cachedLib.countsBySite || { anime: 0, manga: 0, ranobe: 0 },
            anyApiOk: true,
            lastStatus: 200,
          };
        }
      } catch (_) {}
    }

    const tracker = {
      folderOk: 0,
      bookmarkOk: 0,
      lastStatus: 0,
      recordErr(st) {
        const code = Number(st) || 0;
        if (code === 401 || this.lastStatus !== 401) {
          if (code > 0 || this.lastStatus === 0) this.lastStatus = code;
        }
      },
    };

    // 1) Умное обнаружение непустых папок через /bookmarks/folder/${userId} (включая кастомные >50)
    const jobs = [];
    await Promise.all(
      HISTORY_SITES.map(async (site) => {
        const r = await anilib(`/bookmarks/folder/${encodeURIComponent(userId)}`, authHeaders(tok, site));
        const list = Array.isArray(r?.json?.data)
          ? r.json.data
          : Array.isArray(r?.json)
            ? r.json
            : null;

        if (r.ok && Array.isArray(list)) {
          tracker.folderOk++;
          const sidNum = Number(site.siteId);
          for (const f of list) {
            if (!(Number(f?.count) > 0)) continue;
            if (Array.isArray(f.site_ids) && f.site_ids.length > 0) {
              if (!f.site_ids.map(Number).includes(sidNum)) continue;
            }
            const semStatus = classifyDiscoveredFolder(site, f);
            if (semStatus === ST.PLANNED) continue; // не качаем «В планах»
            jobs.push({ site, folderId: f.id, semStatus });
          }
        } else {
          tracker.recordErr(r.status);
          // Фоллбэк на фиксированные системные папки, только если роут папок недоступен (не 401/403/429)
          if (r.status !== 401 && r.status !== 403 && r.status !== 429) {
            for (const fid of site.folders) {
              const semStatus = site.statusMap?.[fid] || fid;
              if (semStatus !== ST.PLANNED) jobs.push({ site, folderId: fid, semStatus });
            }
          }
        }
      })
    );

    // 2) Бережно загружаем страницы только непустых папок (3 потока, чтобы не съедать лимит 60 req/min)
    const results = await mapLimit(jobs, 3, async (job) => {
      const data = await fetchFolderPages(tok, userId, job.site, job.folderId, tracker);
      return { ...job, data };
    });

    const items = [];
    const watched = new Set();
    let seq = 0;

    for (const { site, folderId, semStatus, data } of results) {
      if (!Array.isArray(data) || !data.length) continue;
      for (const it of data) {
        const md = it?.media || it || {};
        const name = mediaName(md);
        const val = mediaValue(md, name);
        if (!val) continue;
        const st = normalizedStatus(site, it?.status, semStatus);
        items.push({
          key: mediaKey(site, md, name || String(val)),
          value: val,
          name,
          ts: tsOf(it),
          status: st,
          folder: folderId,
          site: site.key,
          seq: seq++,
        });
        for (const k of watchedKeysForSite(site, md, name, st)) watched.add(k);
      }
    }

    const anyApiOk =
      tracker.lastStatus !== 401 &&
      (tracker.bookmarkOk > 0 || (tracker.folderOk > 0 && jobs.length === 0));

    if (!items.length) {
      return {
        history: [],
        watched: [...watched],
        countsBySite: { anime: 0, manga: 0, ranobe: 0 },
        anyApiOk,
        lastStatus: tracker.lastStatus,
      };
    }

    const byKey = new Map();
    for (const x of items) {
      let e = byKey.get(x.key);
      if (!e) {
        e = { name: x.name, value: x.value, ts: x.ts, seq: x.seq, statuses: new Set(), site: x.site };
        byKey.set(x.key, e);
      }
      if (x.ts >= e.ts) {
        e.name = x.name;
        if (typeof x.value === "number" || typeof e.value !== "number") e.value = x.value;
      } else if (typeof x.value === "number" && typeof e.value !== "number") {
        e.value = x.value;
      }
      e.ts = Math.max(e.ts, x.ts);
      e.statuses.add(x.status);
    }

    const tierOf = (statuses) => {
      const a = [...statuses];
      if (a.some((v) => BOOST.has(v))) return 2;
      if (a.some((v) => CORE.has(v))) return 1;
      if (a.includes(ST.DROPPED)) return 0;
      if (a.every((v) => v === ST.PLANNED)) return -1;
      return 1;
    };

    const entries = [...byKey.values()]
      .map((e) => ({ value: e.value, ts: e.ts, seq: e.seq, site: e.site, tier: tierOf(e.statuses) }))
      .filter((e) => e.tier >= 0);

    const countsBySite = { anime: 0, manga: 0, ranobe: 0 };
    for (const e of entries) {
      if (countsBySite[e.site] !== undefined) countsBySite[e.site]++;
    }

    entries.sort((a, b) => a.tier - b.tier || a.ts - b.ts || a.seq - b.seq);
    const history = entries.slice(-MAX_HISTORY).map((x) => x.value);
    const watchedArr = [...watched];

    if (history.length > 0) {
      try {
        await RubySettings.setLibCache(userId, {
          builtAt: Date.now(),
          schema: LIB_CACHE_SCHEMA,
          version: BUILD_VERSION,
          history,
          watched: watchedArr,
          countsBySite,
        });
      } catch (_) {}
    }

    return {
      history,
      watched: watchedArr,
      countsBySite,
      anyApiOk: true,
      lastStatus: 200,
    };
  }

  async function fetchLibrary(tok, userId, { forceNetwork = false } = {}) {
    if (!forceNetwork && inFlightLib && inFlightLib.userId === userId) {
      return inFlightLib.promise;
    }
    const promise = fetchLibraryImpl(tok, userId, { forceNetwork }).finally(() => {
      if (inFlightLib && inFlightLib.promise === promise) {
        inFlightLib = null;
      }
    });
    inFlightLib = { userId, promise };
    return promise;
  }

  // === Unreleased («Анонс») & Commercial / Promo / Music Clip («CMs», «Клип», «Неизвестный») Filters ===
  const JUNK_TEXT_RE =
    /\b(?:cms?|pvs?|commercials?|promos?|trailers?)\b|--cms?(?:-|$)|рекламн\w*\s+ролик|\bреклама\b|проморолик|трейлер|тизер/i;
  const DERIVATIVE_SUFFIX_RE =
    /\b(?:cms?|pvs?|commercials?|promos?|trailers?|recaps?)\b|рекламн\w*\s+ролик|проморолик|трейлер|тизер|рекап/i;

  function isReleasedRecObj(recObj) {
    if (!recObj || typeof recObj !== "object") return false;
    const curYear = new Date().getFullYear();
    const y = Number(recObj.year);
    if (Number.isFinite(y) && y > curYear) return false;
    const st = String(recObj.status || "").trim();
    if (st && /not[_\s-]?yet[_\s-]?released|unreleased|announced|анонс/i.test(st)) return false;
    return true;
  }

  function isReleasedMedia(m) {
    if (!m || typeof m !== "object") return false;
    if (Number(m?.status?.id) === 3) return false;
    const stLabel = String(
      m?.status?.label || m?.status?.name || (typeof m?.status === "string" ? m.status : "") || ""
    ).trim();
    if (stLabel && /анонс|не выш|upcoming|announced|not[_\s-]?yet/i.test(stLabel)) {
      return false;
    }

    const curYear = new Date().getFullYear();
    const numYear = Number(m?.year ?? m?.recYear);
    if (Number.isFinite(numYear) && numYear > curYear) return false;

    const rawDate = String(m?.releaseDateString || m?.releaseDate || m?.release_date || "").trim();
    if (rawDate) {
      const years = [...rawDate.matchAll(/\b(19\d{2}|20\d{2})\b/g)].map((x) => Number(x[1]));
      if (years.length > 0 && years.every((y) => y > curYear)) {
        return false;
      }
      if (!/^\d{4}$/.test(rawDate)) {
        const parsed = Date.parse(rawDate);
        if (Number.isFinite(parsed) && parsed > Date.now() + 2 * 86400e3) {
          return false;
        }
      }
    }

    if (m?.items_count && typeof m.items_count === "object" && m.items_count.uploaded === 0) {
      return false;
    }
    return true;
  }

  function isJunkOrPromoRecObj(recObj) {
    if (!recObj || typeof recObj !== "object") return false;
    const fmt = String(recObj.format || recObj.anilist_format || "").trim();
    if (/^music$/i.test(fmt)) return true;
    for (const f of [recObj.title, recObj.title_ru]) {
      if (f && JUNK_TEXT_RE.test(String(f))) return true;
    }
    return false;
  }

  function isJunkOrPromoMedia(m) {
    if (!m || typeof m !== "object") return false;
    const tid = m?.type && typeof m.type === "object" ? m.type.id : undefined;
    if (tid !== undefined && tid !== null && tid !== "" && Number(tid) === 0) return true;
    if (Number(tid) === 22) return true;

    const tLabel = String(
      (typeof m?.type === "object" ? m.type?.label || m.type?.name : m?.type) || m?.kind || ""
    ).trim();
    if (tLabel && (/^неизвестн/i.test(tLabel) || /^клип$|^music$/i.test(tLabel))) {
      return true;
    }

    for (const field of [m.name, m.rus_name, m.eng_name, m.slug_url, m.slug]) {
      if (field && JUNK_TEXT_RE.test(String(field))) return true;
    }
    return false;
  }

  function passesActiveMediaFilters(m) {
    if (!m || typeof m !== "object") return false;
    if (SETTINGS.hideUnreleased !== false && !isReleasedMedia(m)) return false;
    if (SETTINGS.hideJunk !== false && isJunkOrPromoMedia(m)) return false;
    return true;
  }

  function passesActiveRecFilters(recObj) {
    if (!recObj || typeof recObj !== "object") return false;
    if (SETTINGS.hideUnreleased !== false && !isReleasedRecObj(recObj)) return false;
    if (SETTINGS.hideJunk !== false && isJunkOrPromoRecObj(recObj)) return false;
    return true;
  }

  function significantTokens(str) {
    return norm(str)
      .split(/\s+/)
      .filter((w) => w.length >= 2);
  }

  // Защита от подмены отсутствующего основного произведения его рекламным CM/PV/Recap-роликом
  // или случайным нерелевантным результатом поиска (даже если hideJunk выключен!).
  function hasCandidateRelevance(d, recObj) {
    const targetAid = Number(recObj?.anilist_id);
    const candAid = Number(d?.anilist_id ?? d?.anilistId ?? d?.anilistID);
    if (Number.isInteger(targetAid) && targetAid > 0 && Number.isInteger(candAid) && candAid > 0) {
      if (candAid === targetAid) return true;
    }

    const recText = `${recObj?.title || ""} ${recObj?.title_ru || ""}`;
    const candText = `${d?.name || ""} ${d?.eng_name || ""} ${d?.rus_name || ""} ${d?.slug_url || ""}`;
    if (!DERIVATIVE_SUFFIX_RE.test(recText) && DERIVATIVE_SUFFIX_RE.test(candText)) {
      return false;
    }

    const recToks = new Set([
      ...significantTokens(recObj?.title),
      ...significantTokens(recObj?.title_ru),
    ]);
    if (!recToks.size) return true;

    const candToks = [
      ...significantTokens(d?.name),
      ...significantTokens(d?.eng_name),
      ...significantTokens(d?.rus_name),
      ...significantTokens(String(d?.slug_url || d?.slug || "").replace(/^\d+--/, "")),
    ];
    return candToks.some((t) => recToks.has(t));
  }

  // === Server Recommendations, Persistent Media Dict & Paced Resolution =======
  async function getRecItems(history, site, modeObj) {
    const reqBody = {
      history,
      media_types: site.mediaTypes,
      top_k: SERVER_TOP_K,
      dedup_franchise: modeObj.params.dedup_franchise,
      strict: modeObj.params.strict,
      dp_min_novel: modeObj.params.dp_min_novel,
      pop_debias: modeObj.params.pop_debias ?? 0.0,
      exclude_unreleased: Boolean(SETTINGS.hideUnreleased !== false),
      exclude_junk: Boolean(SETTINGS.hideJunk !== false),
    };
    if (modeObj.params.dp_max_direct != null) {
      reqBody.dp_max_direct = modeObj.params.dp_max_direct;
    }

    const r = await bg({
      body: JSON.stringify(reqBody),
      timeoutMs: 20000,
    });
    if (!r?.ok) throw new Error("Проверьте локальный сервер AKANE на 127.0.0.1:8002.");
    if (!Array.isArray(r?.json?.recs)) throw new Error("Неожиданный формат ответа AKANE.");
    return r.json.recs
      .map((x) => (typeof x === "string" ? { title: x } : x))
      .filter((x) => x && (x.title || x.title_ru || x.anilist_id) && passesActiveRecFilters(x));
  }

  function pickCandidate(data, recObj, siteId) {
    if (!Array.isArray(data) || !data.length) return null;
    const valid = data.filter((d) => {
      if (!d || !(d.slug_url || d.slug)) return false;
      const ds = d.site ?? d.site_id;
      if (ds != null && String(ds) !== String(siteId)) return false;
      if (!passesActiveMediaFilters(d)) return false;
      if (!hasCandidateRelevance(d, recObj)) return false;
      return true;
    });
    if (!valid.length) return null;

    const targetAid = Number(recObj?.anilist_id);
    if (Number.isInteger(targetAid) && targetAid > 0) {
      const byAid = valid.find((d) => Number(d.anilist_id) === targetAid);
      if (byAid) return byAid;
    }

    const targets = [recObj?.title, recObj?.title_ru].map(norm).filter(Boolean);
    if (targets.length) {
      for (const d of valid) {
        const cands = [d.name, d.eng_name, d.rus_name].map(norm).filter(Boolean);
        if (targets.some((t) => cands.includes(t))) return d;
      }
      const pref = valid.filter((d) => {
        const cands = [d.name, d.eng_name, d.rus_name].map(norm).filter(Boolean);
        return targets.some((t) =>
          cands.some((c) => t.length >= 4 && (c.startsWith(t + " ") || t.startsWith(c + " ")))
        );
      });
      if (pref.length) {
        pref.sort((a, b) => String(a.name || a.rus_name || "").length - String(b.name || b.rus_name || "").length);
        return pref[0];
      }
    }

    return valid[0];
  }

  const sessionSearchCache = new Map();

  async function resolveMedia(recObj, site, { shouldAbort = null } = {}) {
    if (shouldAbort?.()) return { media: null, status: 0, aborted: true };
    const primaryQ = String(recObj?.title || recObj?.title_ru || "").trim();
    const secondaryQ = String(recObj?.title_ru || "").trim();
    const headers = { "Site-Id": site.siteId, Accept: "application/json" };
    let lastStatus = 0;

    const searchOne = async (q) => {
      if (!q || shouldAbort?.()) return [];
      const cacheKey = `${site.siteId}:${norm(q)}`;
      const mem = sessionSearchCache.get(cacheKey);
      if (mem && Date.now() - mem.ts < 10 * 60e3) {
        return mem.data;
      }
      const r = await anilib(
        `${site.searchPath}?site_id[]=${encodeURIComponent(site.siteId)}&fields[]=rate_avg&fields[]=rate&q=${encodeURIComponent(q)}`,
        headers,
        { paced: true, shouldAbort }
      );
      if (r?.status) lastStatus = r.status;
      if (r?.ok && Array.isArray(r?.json?.data)) {
        sessionSearchCache.set(cacheKey, { ts: Date.now(), data: r.json.data });
        return r.json.data;
      }
      return [];
    };

    let data = await searchOne(primaryQ);
    let m = pickCandidate(data, recObj, site.siteId);
    if (!m && !shouldAbort?.() && lastStatus !== 429 && secondaryQ && norm(secondaryQ) !== norm(primaryQ)) {
      data = await searchOne(secondaryQ);
      m = pickCandidate(data, recObj, site.siteId);
    }
    return { media: m || null, recObj, status: lastStatus, aborted: Boolean(shouldAbort?.()) };
  }

  // Сохраняем edition (WN/LN/N), status/releaseDateString, rating и recGroup в кеш без раздувания памяти!
  function slimMedia(m, recObj) {
    const c = m.cover || {};
    const out = {
      slug_url: m.slug_url,
      slug: m.slug,
      name: m.name,
      rus_name: m.rus_name || recObj?.title_ru || null,
      eng_name: m.eng_name,
      rate_avg: m.rate_avg,
      rate: m.rate,
      rating: m.rating
        ? { average: m.rating.average, averageFormated: m.rating.averageFormated }
        : null,
      type: m.type
        ? typeof m.type === "object"
          ? { id: m.type.id ?? null, label: m.type.label, name: m.type.name }
          : { id: null, label: String(m.type) }
        : null,
      kind: m.kind,
      status: m.status
        ? typeof m.status === "object"
          ? { id: m.status.id ?? null, label: m.status.label || m.status.name || "" }
          : { id: null, label: String(m.status) }
        : null,
      releaseDateString: String(m.releaseDateString || m.releaseDate || ""),
      edition: m.edition
        ? { id: m.edition.id, slug: m.edition.slug, short_name: m.edition.short_name, name: m.edition.name }
        : null,
      anilist_id: m.anilist_id ?? m.anilistId ?? m.anilistID ?? recObj?.anilist_id ?? null,
      recGroup: recObj?.group || null,
      recMediaType: recObj?.media_type || null,
      recAvg: recObj?.avg ?? null,
      cover: { default: c.default, md: c.md, thumbnail: c.thumbnail, preview: c.preview, url: c.url },
    };
    if (m.items_count && typeof m.items_count === "object" && "uploaded" in m.items_count) {
      out.items_count = { uploaded: m.items_count.uploaded };
    }
    return out;
  }

  function mediaDictKeys(siteId, recObj, slim = null) {
    const keys = [];
    const pushAid = (v) => {
      const n = Number(v);
      if (Number.isInteger(n) && n > 0) {
        const k = `${siteId}:al:${n}`;
        if (!keys.includes(k)) keys.push(k);
      }
    };
    const pushTitle = (v) => {
      const nt = norm(v);
      if (nt && nt.length >= 2) {
        const k = `${siteId}:${nt}`;
        if (!keys.includes(k)) keys.push(k);
      }
    };
    pushAid(recObj?.anilist_id);
    if (slim) pushAid(slim?.anilist_id);
    pushTitle(recObj?.title);
    pushTitle(recObj?.title_ru);
    if (slim) {
      pushTitle(slim?.name);
      pushTitle(slim?.eng_name);
      pushTitle(slim?.rus_name);
    }
    return keys;
  }

  function lookupMediaDict(dict, siteId, recObj) {
    if (!dict || typeof dict !== "object") return null;
    const now = Date.now();
    const ttl = RubySettings.MEDIA_DICT_TTL_MS || 14 * 24 * 3600e3;
    for (const k of mediaDictKeys(siteId, recObj, null)) {
      const entry = dict[k];
      if (!entry || typeof entry !== "object") continue;
      const ts = Number(entry.t || 0);
      const m = entry.m || entry;
      if (!("status" in m) && !("releaseDateString" in m)) {
        delete dict[k];
        continue;
      }
      if (m.type && typeof m.type === "object" && !("id" in m.type)) {
        delete dict[k];
        continue;
      }
      if (!passesActiveMediaFilters(m) || !hasCandidateRelevance(m, recObj)) {
        continue;
      }
      if (ts > 0 && now - ts < ttl && m && (m.slug_url || m.slug)) {
        entry.t = now;
        return m;
      }
    }
    return null;
  }

  function storeMediaDict(dict, siteId, recObj, slim) {
    if (!dict || !slim || !(slim.slug_url || slim.slug)) return;
    const now = Date.now();
    const staticSlim = { ...slim, recGroup: null };
    for (const k of mediaDictKeys(siteId, recObj, staticSlim)) {
      dict[k] = { t: now, m: staticSlim };
    }
  }

  async function buildPool(recItems, site, { watchedArr = [], shouldAbort = null, onProgress = null } = {}) {
    const dict = await RubySettings.getMediaDict().catch(() => ({}));
    let dictDirty = false;
    let lastStatus = 0;
    let hitRateLimit = false;
    let progressiveFired = false;

    const watchedSet = SETTINGS.filterWatched && Array.isArray(watchedArr) && watchedArr.length
      ? new Set(watchedArr)
      : null;

    const isWatchedCandidate = (recObj) => {
      if (!watchedSet) return false;
      const aid = Number(recObj?.anilist_id);
      if (Number.isInteger(aid) && aid > 0 && watchedSet.has(`al:${aid}`)) return true;
      for (const t of [recObj?.title, recObj?.title_ru]) {
        if (t && watchedSet.has(`${site.key}:name:${norm(t)}`)) return true;
      }
      return false;
    };

    const isWatchedSlim = (slim) => {
      if (!watchedSet) return false;
      return recKeys(slim, site.key).some((k) => watchedSet.has(k));
    };

    const pool = [];
    const seenSlugs = new Set();
    let cursor = 0;
    const poolTarget = currentPoolTarget();

    try {
      const worker = async () => {
        while (cursor < recItems.length && pool.length < poolTarget && !shouldAbort?.()) {
          const rankIdx = cursor++;
          const item = recItems[rankIdx];
          if (!item || !passesActiveRecFilters(item) || isWatchedCandidate(item)) continue;

          let slim = lookupMediaDict(dict, site.siteId, item);
          if (slim) {
            slim = {
              ...slim,
              recGroup: item?.group || null,
              recMediaType: item?.media_type || slim.recMediaType || null,
              recAvg: item?.avg ?? slim.recAvg ?? null,
            };
          } else {
            const res = await resolveMedia(item, site, { shouldAbort }).catch(() => null);
            if (res?.status === 429) hitRateLimit = true;
            if (res?.status) lastStatus = res.status;
            if (shouldAbort?.() || pool.length >= poolTarget) break;
            if (!res?.media) continue;
            slim = slimMedia(res.media, item);
            storeMediaDict(dict, site.siteId, item, slim);
            dictDirty = true;
          }

          if (shouldAbort?.() || pool.length >= poolTarget) break;
          if (!passesActiveMediaFilters(slim)) continue;
          const slug = slim.slug_url || slim.slug;
          if (!slug || seenSlugs.has(slug)) continue;
          if (isWatchedSlim(slim)) continue;

          seenSlugs.add(slug);
          pool.push({ slim, rankIdx });

          if (
            !progressiveFired &&
            pool.length >= PROGRESSIVE_BATCH &&
            typeof onProgress === "function" &&
            !shouldAbort?.()
          ) {
            progressiveFired = true;
            const firstBatch = pool
              .slice()
              .sort((a, b) => a.rankIdx - b.rankIdx)
              .slice(0, PROGRESSIVE_BATCH)
              .map((x) => x.slim);
            onProgress(firstBatch);
          }
        }
      };

      const nWorkers = Math.min(SEARCH_CONCURRENCY, recItems.length);
      if (nWorkers > 0) {
        await Promise.all(Array.from({ length: nWorkers }, worker));
      }
    } finally {
      if (dictDirty) {
        try {
          await RubySettings.saveMediaDict(dict);
        } catch (_) {}
      }
    }

    pool.sort((a, b) => a.rankIdx - b.rankIdx);
    return {
      pool: pool.map((x) => x.slim),
      exhausted: cursor >= recItems.length && pool.length < poolTarget,
      progressiveFired,
      lastStatus,
      hitRateLimit,
    };
  }

  function shuffled(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function selectFromEntry(entry, siteKey) {
    let pool = (entry?.pool || []).filter(passesActiveMediaFilters);
    if (SETTINGS.filterWatched && entry?.watched?.length) {
      const w = new Set(entry.watched);
      pool = pool.filter((m) => !recKeys(m, siteKey).some((k) => w.has(k)));
    }
    pool = SETTINGS.variety ? shuffled(pool) : pool.slice();
    return pool.slice(0, currentMaxCards());
  }

  // === Theme & Native Dec-2026 LibGroup CSS Variables =========================
  const isHome = () =>
    document.documentElement?.dataset?.rubyPreview === "true" ||
    /^\/(?:(?:ru|en)\/?)?$/i.test(location.pathname);

  function parseColor(str) {
    if (!str) return null;
    const m = String(str).match(/rgba?\(([^)]+)\)/i);
    if (m) {
      const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
      if (p.length >= 3 && p.slice(0, 3).every(Number.isFinite))
        return { r: p[0], g: p[1], b: p[2], a: p[3] == null ? 1 : p[3] };
    }
    return null;
  }

  const lumOf = (c) => {
    const f = (v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  };

  function isDarkTheme() {
    const dt = String(document.documentElement?.dataset?.theme || "").toLowerCase();
    if (dt === "light") return false;
    if (dt === "dark") return true;
    const t = parseColor(getComputedStyle(document.body || document.documentElement).color);
    if (t) return lumOf(t) > 0.5;
    return !matchMedia("(prefers-color-scheme: light)").matches;
  }

  const PALETTE = {
    dark: {
      surface: "#1c1c1e",
      surface2: "#26262a",
      border: "rgba(255,255,255,.12)",
      text: "#f2f2f3",
      textDim: "#8e8e93",
      backdrop: "rgba(0,0,0,.58)",
    },
    light: {
      surface: "#ffffff",
      surface2: "#f2f2f5",
      border: "rgba(15,18,28,.13)",
      text: "#18181b",
      textDim: "#686873",
      backdrop: "rgba(18,18,24,.38)",
    },
  };

  function applyTheme(site) {
    try {
      const root = document.documentElement;
      const p = isDarkTheme() ? PALETTE.dark : PALETTE.light;
      const set = (k, v) => root.style.setProperty(k, v);
      set("--ruby-accent", `var(--primary, ${site.accent})`);
      set("--ruby-on-accent", "#ffffff");
      set("--ruby-surface", `var(--foreground, ${p.surface})`);
      set("--ruby-surface-2", `var(--background-elevated-2, ${p.surface2})`);
      set("--ruby-border", `var(--border-base, ${p.border})`);
      set("--ruby-text", `var(--text-primary, ${p.text})`);
      set("--ruby-text-dim", `var(--text-secondary, ${p.textDim})`);
      set("--ruby-backdrop", p.backdrop);
    } catch (_) {}
  }

  function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${SECTION_ID} {
        grid-area: auto / 1 / auto / -1 !important;
        grid-column: 1 / -1 !important;
        width: 100% !important;
        max-width: none !important;
        min-width: 0 !important;
        box-sizing: border-box !important;
        position: relative !important;
        overflow: hidden !important;
        clear: both !important;
        background: var(--foreground, var(--ruby-surface, #1c1c1c));
        border-radius: var(--radius-section-block, 8px);
        color: var(--text-primary, var(--ruby-text, #f2f2f3));
      }

      #${SECTION_ID} .ruby-header {
        position: relative !important;
        display: flex !important;
        flex-direction: row !important;
        flex-wrap: wrap !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 8px 14px !important;
        padding: 12px 16px 0 !important;
        margin: 0 !important;
        box-sizing: border-box !important;
      }

      #${SECTION_ID} .ruby-title-group {
        display: inline-flex !important;
        flex-direction: row !important;
        flex-wrap: nowrap !important;
        align-items: center !important;
        gap: 10px !important;
        height: 28px !important;
        min-width: 0 !important;
        max-width: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
      }

      #${SECTION_ID} [data-ruby-title] {
        display: inline-flex !important;
        align-items: center !important;
        gap: 8px !important;
        height: 28px !important;
        min-width: 0 !important;
        visibility: visible !important;
        opacity: 1 !important;
        color: var(--text-primary, inherit) !important;
        font-size: 17.5px !important;
        font-weight: 600 !important;
        line-height: 22px !important;
        margin: 0 !important;
        padding: 0 !important;
      }

      #${SECTION_ID} [data-ruby-title-text] {
        display: block !important;
        line-height: 22px !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
      }

      #${SECTION_ID} .ruby-title-sparkle {
        width: 22px !important;
        height: 22px !important;
        display: block !important;
        flex-shrink: 0 !important;
        margin: 0 !important;
        padding: 0 !important;
        image-rendering: pixelated !important;
        image-rendering: crisp-edges !important;
      }

      #${SECTION_ID} .ruby-source-badge {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        height: 22px !important;
        padding: 0 9px !important;
        margin: 0 !important;
        box-sizing: border-box !important;
        font-size: 11.5px !important;
        font-weight: 500 !important;
        line-height: 1 !important;
        color: var(--text-secondary, var(--ruby-text-dim, #8e8e93)) !important;
        background: var(--background-fill-3, rgba(128, 128, 138, 0.14)) !important;
        border: 1px solid var(--border-light, rgba(128, 128, 138, 0.12)) !important;
        border-radius: 999px !important;
        white-space: nowrap !important;
        flex-shrink: 0 !important;
        user-select: none !important;
      }

      #${SECTION_ID} .ruby-controls {
        position: static !important;
        display: inline-flex !important;
        flex-direction: row !important;
        flex-wrap: nowrap !important;
        align-items: center !important;
        gap: 6px !important;
        height: 28px !important;
        margin: 0 !important;
        padding: 0 !important;
        max-width: 100% !important;
      }

      #${SECTION_ID} .ruby-mode-tabs {
        position: relative !important;
        display: inline-flex !important;
        flex-direction: row !important;
        flex-wrap: nowrap !important;
        align-items: center !important;
        gap: 2px !important;
        padding: 2px !important;
        margin: 0 !important;
        height: 28px !important;
        min-height: 28px !important;
        max-height: 28px !important;
        box-sizing: border-box !important;
        background: var(--background-fill-3, rgba(128, 128, 138, 0.14)) !important;
        border: 1px solid var(--border-light, rgba(128, 128, 138, 0.12)) !important;
        border-radius: 6px !important;
        overflow: hidden !important;
      }

      #${SECTION_ID} .ruby-mode-tabs::before,
      #${SECTION_ID} .ruby-mode-tabs::after,
      #${SECTION_ID} .ruby-mode-tab::before,
      #${SECTION_ID} .ruby-mode-tab::after,
      #${SECTION_ID} .ruby-icon-btn::before,
      #${SECTION_ID} .ruby-icon-btn::after,
      #${SECTION_ID} .ruby-gear::before,
      #${SECTION_ID} .ruby-gear::after {
        content: none !important;
        display: none !important;
      }

      #${SECTION_ID} .ruby-mode-tab {
        appearance: none !important;
        position: relative !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        border: 0 !important;
        margin: 0 !important;
        padding: 0 10px !important;
        height: 22px !important;
        min-height: 22px !important;
        max-height: 22px !important;
        box-sizing: border-box !important;
        font: inherit !important;
        font-size: 12px !important;
        font-weight: 500 !important;
        line-height: 1 !important;
        color: var(--text-secondary, #9a9aa2) !important;
        background: transparent !important;
        border-radius: 4px !important;
        cursor: pointer !important;
        white-space: nowrap !important;
        transition: background-color 0.15s ease, color 0.15s ease !important;
        user-select: none !important;
      }

      #${SECTION_ID} .ruby-mode-tab:hover:not(.is-active) {
        color: var(--text-primary, #f2f2f3) !important;
        background: var(--background-fill-4, rgba(128, 128, 138, 0.18)) !important;
      }

      #${SECTION_ID} .ruby-mode-tab.is-active {
        color: #ffffff !important;
        background: var(--btn-primary-filled, var(--primary, var(--ruby-accent, #7e57c2))) !important;
        font-weight: 600 !important;
        text-shadow: 0 1px 1px rgba(0, 0, 0, 0.18) !important;
      }

      /* Единая высота 28px на всех элементах управления шапки */
      #${SECTION_ID} .ruby-icon-btn,
      #${SECTION_ID} .ruby-gear {
        position: relative !important;
        width: 28px !important;
        height: 28px !important;
        min-width: 28px !important;
        min-height: 28px !important;
        max-width: 28px !important;
        max-height: 28px !important;
        flex: 0 0 28px !important;
        box-sizing: border-box !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        padding: 0 !important;
        margin: 0 !important;
        line-height: 1 !important;
        border-radius: 6px !important;
        border: 1px solid var(--btn-light-border, var(--border-base, rgba(128, 128, 138, 0.2))) !important;
        background: var(--btn-light-bg, var(--background-fill-3, rgba(128, 128, 138, 0.12))) !important;
        color: var(--btn-light-text, var(--text-secondary, #9a9aa2)) !important;
        cursor: pointer !important;
        transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease !important;
      }

      #${SECTION_ID} .ruby-icon-btn:hover:not(:disabled),
      #${SECTION_ID} .ruby-gear:hover {
        color: var(--text-primary, #ffffff) !important;
        background: var(--background-fill-4, rgba(128, 128, 138, 0.2)) !important;
        border-color: var(--border-base, rgba(128, 128, 138, 0.34)) !important;
      }

      #${SECTION_ID} .ruby-icon-btn:disabled {
        opacity: 0.55 !important;
        cursor: default !important;
      }

      #${SECTION_ID} .ruby-icon-btn svg {
        width: 12px !important;
        height: 12px !important;
        display: block !important;
        flex-shrink: 0 !important;
      }

      #${SECTION_ID} .ruby-gear svg {
        width: 14px !important;
        height: 14px !important;
        display: block !important;
        flex-shrink: 0 !important;
      }

      #${SECTION_ID}.is-loading .ruby-refresh-btn svg {
        animation: ruby-spin 0.8s linear infinite;
      }

      @keyframes ruby-spin {
        to { transform: rotate(360deg); }
      }

      #${SECTION_ID} .ruby-scroll-wrap {
        position: relative !important;
        width: 100% !important;
        max-width: none !important;
        min-width: 0 !important;
      }

      #${SECTION_ID} .ruby-scroll-row {
        display: flex !important;
        flex-wrap: nowrap !important;
        gap: 16px !important;
        padding: 12px 16px !important;
        min-height: 273px !important;
        width: 100% !important;
        box-sizing: border-box !important;
        overflow-x: auto !important;
        overflow-y: hidden !important;
        scrollbar-width: none !important;
        -ms-overflow-style: none !important;
      }

      #${SECTION_ID} .ruby-scroll-row::-webkit-scrollbar {
        display: none !important;
        width: 0 !important;
        height: 0 !important;
      }

      #${SECTION_ID} .ruby-card {
        width: 135px !important;
        min-width: 135px !important;
        max-width: 135px !important;
        flex: 0 0 135px !important;
        display: flex !important;
        flex-direction: column !important;
        position: relative !important;
        box-sizing: border-box !important;
        user-select: none;
      }

      #${SECTION_ID} .ruby-card {
        margin: 0 !important;
        padding: 0 !important;
      }

      #${SECTION_ID} .ruby-card .cover {
        display: block !important;
        position: relative !important;
        width: 100% !important;
        height: auto !important;
        margin: 0 !important;
        padding: 0 !important;
        border-radius: 6px !important;
        overflow: hidden !important;
        background: var(--background-elevated-2, #262629) !important;
        text-decoration: none !important;
        flex-shrink: 0 !important;
      }

      #${SECTION_ID} .ruby-card .cover__wrap {
        display: block !important;
        position: relative !important;
        width: 100% !important;
        height: 0 !important;
        margin: 0 !important;
        padding: 140% 0 0 0 !important;
        overflow: hidden !important;
      }

      #${SECTION_ID} .ruby-card .cover__img {
        position: absolute !important;
        inset: 0 !important;
        top: 0 !important;
        left: 0 !important;
        width: 100% !important;
        height: 100% !important;
        margin: 0 !important;
        padding: 0 !important;
        object-fit: cover !important;
        display: block !important;
        transition: transform 0.22s ease !important;
      }

      #${SECTION_ID} .ruby-card:hover .cover__img {
        transform: scale(1.03) !important;
      }

      /* Бейдж издания WN / LN / N (левый верхний угол, ровный отступ 6px, высота 20px) */
      #${SECTION_ID} .ruby-edition-badge {
        position: absolute !important;
        z-index: 6 !important;
        top: 6px !important;
        left: 6px !important;
        right: auto !important;
        bottom: auto !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        height: 20px !important;
        max-width: 44px !important;
        padding: 0 6px !important;
        margin: 0 !important;
        box-sizing: border-box !important;
        font-size: 11px !important;
        font-weight: 700 !important;
        line-height: 1 !important;
        letter-spacing: 0.4px !important;
        background: var(--primary-darken, #1976d2) !important;
        color: #ffffff !important;
        border-radius: 4px !important;
        box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.25), 0 1px 4px rgba(0, 0, 0, 0.5) !important;
        pointer-events: none !important;
        white-space: nowrap !important;
      }

      #${SECTION_ID} .ruby-edition-badge[data-edition="light-novel"] {
        background: #e65100 !important;
      }

      #${SECTION_ID} .ruby-edition-badge[data-edition="novel"] {
        background: #5e35b1 !important;
      }

      /* Изолированный нижний контейнер плашки «Франшиза» (сброс нативного top: 4px у .card-item-labels!) */
      #${SECTION_ID} .ruby-card .card-item-labels {
        position: absolute !important;
        z-index: 6 !important;
        top: auto !important;
        right: auto !important;
        left: 6px !important;
        bottom: 6px !important;
        width: auto !important;
        height: auto !important;
        max-width: calc(100% - 12px) !important;
        margin: 0 !important;
        padding: 0 !important;
        display: flex !important;
        flex-direction: row !important;
        align-items: center !important;
        justify-content: flex-start !important;
        gap: 4px !important;
        pointer-events: none !important;
      }

      #${SECTION_ID} .ruby-card .card-item-labels__item,
      #${SECTION_ID} .ruby-franchise-pill {
        position: static !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        height: 20px !important;
        max-width: 100% !important;
        padding: 0 6px !important;
        margin: 0 !important;
        box-sizing: border-box !important;
        font-size: 10.5px !important;
        font-weight: 600 !important;
        line-height: 1 !important;
        border-radius: 4px !important;
        background: rgba(15, 15, 18, 0.84) !important;
        border: 1px solid color-mix(in srgb, var(--primary, var(--ruby-accent, #7e57c2)) 55%, rgba(255, 255, 255, 0.18)) !important;
        color: #ffffff !important;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.4) !important;
        backdrop-filter: blur(4px) !important;
        -webkit-backdrop-filter: blur(4px) !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
      }

      /* Математически выровненная SVG-звезда ★ + цифры в правом верхнем углу обложки (отступ 6px, 20px) */
      #${SECTION_ID} .ruby-rating-badge {
        position: absolute !important;
        z-index: 6 !important;
        top: 6px !important;
        right: 6px !important;
        left: auto !important;
        bottom: auto !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        gap: 3.5px !important;
        height: 20px !important;
        max-width: 54px !important;
        padding: 0 6px !important;
        margin: 0 !important;
        border-radius: 4px !important;
        box-sizing: border-box !important;
        line-height: 1 !important;
        background: rgba(12, 12, 16, 0.78) !important;
        color: #ffffff !important;
        border: 1px solid rgba(255, 255, 255, 0.14) !important;
        box-shadow: 0 1px 4px rgba(0, 0, 0, 0.45) !important;
        backdrop-filter: blur(4px) !important;
        -webkit-backdrop-filter: blur(4px) !important;
        pointer-events: none !important;
        white-space: nowrap !important;
      }

      #${SECTION_ID} .ruby-rating-star-svg {
        width: 11px !important;
        height: 11px !important;
        display: block !important;
        flex-shrink: 0 !important;
        color: #fbbf24 !important;
      }

      #${SECTION_ID} .ruby-rating-badge__val {
        display: block !important;
        line-height: 1 !important;
        font-size: 11px !important;
        font-weight: 700 !important;
        font-variant-numeric: tabular-nums !important;
        color: #ffffff !important;
        transform: translateY(0);
      }

      #${SECTION_ID} .ruby-card .card-item-caption {
        display: block !important;
        width: 100% !important;
        margin: 6px 0 0 0 !important;
        padding: 0 !important;
        text-decoration: none !important;
        color: inherit !important;
      }

      #${SECTION_ID} .ruby-card .card-item-caption__main {
        margin: 0 !important;
        padding: 0 !important;
        font-size: 13px !important;
        font-weight: 600 !important;
        line-height: 18px !important;
        max-height: 36px !important;
        color: var(--text-primary, currentColor) !important;
        display: -webkit-box !important;
        -webkit-line-clamp: 2 !important;
        -webkit-box-orient: vertical !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
        word-break: break-word !important;
        transition: color 0.15s ease !important;
      }

      #${SECTION_ID} .ruby-card:hover .card-item-caption__main {
        color: var(--primary, var(--text-link, #7e57c2)) !important;
      }

      #${SECTION_ID} .ruby-card .card-item-caption__secondary {
        margin: 2px 0 0 0 !important;
        padding: 0 !important;
        font-size: 12px !important;
        font-weight: 400 !important;
        line-height: 16px !important;
        color: var(--text-secondary, #8e8e93) !important;
        white-space: nowrap !important;
        overflow: hidden !important;
        text-overflow: ellipsis !important;
      }

      /* Стрелки горизонтальной прокрутки ровно по вертикальному центру обложки (12 + 189/2 = 106.5px) */
      #${SECTION_ID} .ruby-scroll-arrow {
        position: absolute !important;
        z-index: 8 !important;
        top: 106.5px !important;
        transform: translateY(-50%) !important;
        width: 34px !important;
        height: 34px !important;
        margin: 0 !important;
        padding: 0 !important;
        line-height: 1 !important;
        box-sizing: border-box !important;
        border-radius: 50% !important;
        border: 1px solid var(--border-base, rgba(128, 128, 138, 0.25)) !important;
        background: var(--background-elevated-3, var(--foreground, #252528)) !important;
        color: var(--text-primary, #ffffff) !important;
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.34) !important;
        display: flex !important;
        align-items: center !important;
        justify-content: center !important;
        cursor: pointer !important;
        opacity: 0;
        pointer-events: none;
        transition: opacity 0.18s ease, transform 0.15s ease, border-color 0.15s ease !important;
      }

      #${SECTION_ID} .ruby-scroll-arrow._left { left: 8px; }
      #${SECTION_ID} .ruby-scroll-arrow._right { right: 8px; }

      #${SECTION_ID}:hover .ruby-scroll-arrow.is-available,
      #${SECTION_ID} .ruby-scroll-arrow.is-available:focus-visible {
        opacity: 0.96;
        pointer-events: auto;
      }

      #${SECTION_ID} .ruby-scroll-arrow:hover {
        border-color: var(--primary, var(--ruby-accent, #7e57c2)) !important;
        color: var(--primary, var(--ruby-accent, #7e57c2)) !important;
        transform: translateY(-50%) scale(1.05) !important;
      }

      @media (max-width: 650px) {
        #${SECTION_ID} .ruby-card {
          width: 115px !important;
          min-width: 115px !important;
          max-width: 115px !important;
          flex: 0 0 115px !important;
        }
        #${SECTION_ID} .ruby-scroll-row {
          gap: 12px !important;
          padding: 12px 12px 14px !important;
          min-height: 244px !important;
        }
        #${SECTION_ID} .ruby-header {
          padding: 10px 12px 0 !important;
          gap: 8px 10px !important;
        }
        #${SECTION_ID} .ruby-scroll-arrow {
          top: 92.5px !important;
        }
      }

      @media (max-width: 520px) {
        #${SECTION_ID} .ruby-source-badge {
          display: none !important;
        }
        #${SECTION_ID} .ruby-mode-tab {
          padding: 0 7px !important;
          font-size: 11.5px !important;
        }
      }

      /* Zero-CLS Shimmer Skeleton (273px exact height) */
      @keyframes ruby-shimmer {
        0% { background-position: 200% 0; }
        100% { background-position: -200% 0; }
      }

      #${SECTION_ID} .ruby-shimmer {
        background: linear-gradient(
          90deg,
          var(--background-fill-3, rgba(128, 128, 138, 0.13)) 25%,
          var(--background-fill-4, rgba(128, 128, 138, 0.24)) 50%,
          var(--background-fill-3, rgba(128, 128, 138, 0.13)) 75%
        );
        background-size: 200% 100%;
        animation: ruby-shimmer 1.5s ease-in-out infinite;
      }

      #${SECTION_ID} .ruby-skeleton-card { pointer-events: none; }
      #${SECTION_ID} .ruby-skeleton-line { height: 13px; border-radius: 4px; margin-top: 8px; width: 90%; }
      #${SECTION_ID} .ruby-skeleton-line._mid { height: 13px; margin-top: 5px; width: 72%; }
      #${SECTION_ID} .ruby-skeleton-line._sub { height: 11px; margin-top: 10px; width: 48%; }

      #${SECTION_ID}.is-skeleton .ruby-skeleton-card {
        opacity: 0.34;
        transition: opacity 0.18s ease;
      }

      /* Центрированная пиксель-арт анимация 3 сияющих звёзд поверх фонового скелетона (Zero-CLS 273px) */
      #${SECTION_ID} .ruby-loader-overlay {
        position: absolute;
        inset: 0;
        z-index: 7;
        display: none;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 8px;
        pointer-events: none;
        user-select: none;
      }

      #${SECTION_ID}.is-skeleton .ruby-loader-overlay {
        display: flex;
      }

      #${SECTION_ID} .ruby-pixel-loader {
        width: 92px !important;
        height: 92px !important;
        display: block !important;
        image-rendering: pixelated !important;
        image-rendering: crisp-edges !important;
        filter: drop-shadow(0 4px 16px rgba(33, 130, 255, 0.24));
      }

      #${SECTION_ID} .ruby-loader-caption {
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1.3;
        padding: 4px 12px;
        border-radius: 999px;
        color: var(--text-secondary, #9a9aa2);
        background: color-mix(in srgb, var(--foreground, #1c1c1c) 88%, transparent);
        border: 1px solid var(--border-light, rgba(128, 128, 138, 0.14));
        backdrop-filter: blur(4px);
      }

      #${SECTION_ID} .ruby-state-msg {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 6px;
        width: 100%;
        min-height: 249px;
        padding: 16px;
        box-sizing: border-box;
        text-align: center;
        color: var(--text-secondary, var(--ruby-text-dim, #8e8e93));
        font-size: 13.5px;
      }

      #${SECTION_ID} .ruby-state-msg__sub {
        font-size: 12px;
        opacity: 0.82;
      }

      /* Нативное меню настроек в точном дизайне LibGroup (декабрь 2026: .paper / .section-header / .btn) */
      .ruby-modal__backdrop {
        position: fixed !important;
        inset: 0 !important;
        background: var(--ruby-backdrop, rgba(0, 0, 0, 0.48)) !important;
        backdrop-filter: blur(2px) !important;
        -webkit-backdrop-filter: blur(2px) !important;
        display: flex !important;
        align-items: center !important;
        justify-content: center !important;
        z-index: 2147483000 !important;
        animation: ruby-fade 0.12s ease !important;
      }
      @keyframes ruby-fade { from { opacity: 0; } to { opacity: 1; } }

      .ruby-modal {
        width: min(368px, calc(100vw - 24px)) !important;
        max-height: calc(100vh - 24px) !important;
        display: flex !important;
        flex-direction: column !important;
        box-sizing: border-box !important;
        background: var(--foreground, var(--ruby-surface, #1c1c1c)) !important;
        color: var(--text-primary, var(--ruby-text, #f2f2f3)) !important;
        border: 1px solid var(--border-base, rgba(84, 84, 88, 0.65)) !important;
        border-radius: var(--radius-section-block, 8px) !important;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45) !important;
        padding: 0 !important;
        overflow: hidden !important;
        font: 400 13.5px/1.4 var(--font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif) !important;
      }

      .ruby-modal__head {
        display: flex !important;
        align-items: center !important;
        gap: 8px !important;
        padding: 10px 14px !important;
        min-height: 42px !important;
        margin: 0 !important;
        box-sizing: border-box !important;
        box-shadow: inset 0 -1px 0 var(--border-base, rgba(128, 128, 138, 0.2)) !important;
      }

      .ruby-modal__sparkle {
        width: 22px !important;
        height: 22px !important;
        display: block !important;
        flex-shrink: 0 !important;
        image-rendering: pixelated !important;
        image-rendering: crisp-edges !important;
      }

      .ruby-modal__title {
        font-size: 15px !important;
        font-weight: 600 !important;
        line-height: 1.25 !important;
        margin: 0 !important;
        flex: 1 !important;
        color: var(--text-primary, inherit) !important;
      }

      .ruby-modal__x {
        width: 26px !important;
        height: 26px !important;
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        padding: 0 !important;
        border: none !important;
        border-radius: 6px !important;
        background: transparent !important;
        color: var(--text-secondary, #8e8e93) !important;
        cursor: pointer !important;
        transition: background-color 0.14s ease, color 0.14s ease !important;
      }

      .ruby-modal__x:hover {
        background: var(--background-fill-3, rgba(128, 128, 138, 0.16)) !important;
        color: var(--text-primary, #ffffff) !important;
      }

      .ruby-modal__x svg {
        width: 12px !important;
        height: 12px !important;
        display: block !important;
      }

      .ruby-modal__body {
        display: block !important;
        overflow-y: auto !important;
        flex: 1 1 auto !important;
      }

      .ruby-row {
        display: flex !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 12px !important;
        padding: 9px 14px !important;
        border-bottom: 1px solid var(--border-light, rgba(128, 128, 138, 0.12)) !important;
      }

      .ruby-row:last-child {
        border-bottom: none !important;
      }

      .ruby-row__label {
        display: block !important;
        min-width: 0 !important;
      }

      .ruby-row__label b {
        display: block !important;
        font-size: 13.5px !important;
        font-weight: 500 !important;
        line-height: 1.3 !important;
        color: var(--text-primary, inherit) !important;
      }

      .ruby-row__hint {
        display: block !important;
        font-size: 12px !important;
        line-height: 1.3 !important;
        color: var(--text-secondary, #8e8e93) !important;
        margin-top: 2px !important;
      }

      .ruby-num {
        width: 58px !important;
        height: 28px !important;
        margin: 0 !important;
        flex: 0 0 58px !important;
        box-sizing: border-box !important;
        text-align: center !important;
        background: var(--background-fill-3, var(--background-fill-4, rgba(128, 128, 138, 0.14))) !important;
        color: var(--text-primary, inherit) !important;
        border: 1px solid var(--border-base, rgba(128, 128, 138, 0.24)) !important;
        border-radius: 6px !important;
        padding: 0 6px !important;
        font-size: 13px !important;
        font-weight: 500 !important;
        line-height: 26px !important;
        font-variant-numeric: tabular-nums !important;
        appearance: textfield !important;
        -moz-appearance: textfield !important;
      }

      .ruby-num::-webkit-inner-spin-button,
      .ruby-num::-webkit-outer-spin-button {
        -webkit-appearance: none !important;
        margin: 0 !important;
      }

      .ruby-num:focus {
        outline: none !important;
        border-color: var(--btn-primary-filled, var(--primary, #7e57c2)) !important;
      }

      .ruby-switch {
        position: relative !important;
        display: inline-block !important;
        width: 36px !important;
        height: 20px !important;
        flex: 0 0 36px !important;
        margin: 0 !important;
        padding: 0 !important;
        cursor: pointer !important;
      }

      .ruby-switch input {
        position: absolute !important;
        opacity: 0 !important;
        width: 0 !important;
        height: 0 !important;
      }

      .ruby-switch__track {
        position: absolute !important;
        inset: 0 !important;
        border-radius: 999px !important;
        background: var(--background-fill-4, var(--background-fill-2, rgba(128, 128, 138, 0.26))) !important;
        border: none !important;
        box-shadow: inset 0 0 0 1px var(--border-base, rgba(128, 128, 138, 0.24)) !important;
        box-sizing: border-box !important;
        transition: background-color 0.16s ease, box-shadow 0.16s ease !important;
      }

      .ruby-switch__thumb {
        position: absolute !important;
        top: 2px !important;
        left: 2px !important;
        width: 16px !important;
        height: 16px !important;
        border-radius: 50% !important;
        background: #ffffff !important;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35) !important;
        transition: transform 0.16s ease !important;
      }

      .ruby-switch input:checked ~ .ruby-switch__track {
        background: var(--btn-primary-filled, var(--primary, #7e57c2)) !important;
        box-shadow: none !important;
      }

      .ruby-switch input:checked ~ .ruby-switch__thumb {
        transform: translateX(16px) !important;
      }

      .ruby-modal__foot {
        padding: 10px 14px !important;
        background: var(--background-fill-2, var(--background-fill-4, rgba(128, 128, 138, 0.08))) !important;
        border-top: 1px solid var(--border-light, rgba(128, 128, 138, 0.12)) !important;
        display: flex !important;
        align-items: center !important;
        justify-content: space-between !important;
        gap: 10px !important;
      }

      .ruby-modal__ver {
        display: inline-flex !important;
        align-items: center !important;
        height: 30px !important;
        margin: 0 !important;
        padding: 0 !important;
        line-height: 1 !important;
        font-size: 11.5px !important;
        color: var(--text-secondary, #8e8e93) !important;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace !important;
        user-select: none !important;
      }

      .ruby-modal__btn {
        display: inline-flex !important;
        align-items: center !important;
        justify-content: center !important;
        height: 30px !important;
        margin: 0 !important;
        padding: 0 12px !important;
        box-sizing: border-box !important;
        border: none !important;
        border-radius: 6px !important;
        background: var(--btn-primary-filled, var(--primary, #7e57c2)) !important;
        color: #ffffff !important;
        font-size: 13px !important;
        font-weight: 600 !important;
        line-height: 1 !important;
        cursor: pointer !important;
        white-space: nowrap !important;
        transition: filter 0.14s ease, opacity 0.14s ease !important;
      }

      .ruby-modal__btn:hover:not(:disabled) {
        filter: brightness(1.08) !important;
      }

      .ruby-modal__btn:disabled {
        opacity: 0.65 !important;
        cursor: default !important;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  // === Clean Semantic Card Factory (Exact WN/LN/N Badges, Zero Stale Clones) ==
  // Не копируем чужие хэш-классы с горизонтальных inline-карточек (например «Продолжить смотреть» / «Сейчас смотрят»),
  // чтобы селекторы сайта никогда не ломали вёрстку .ruby-card!
  function readLiveCardSizingTokens() {
    return [];
  }

  const coverUrl = (m) => {
    const c = m?.cover || {};
    return c.default || c.md || c.thumbnail || c.preview || c.url || "";
  };

  function formatRating(m) {
    const rf = m?.rating?.averageFormated;
    if (rf != null) {
      const v = parseFloat(String(rf).replace(",", "."));
      if (Number.isFinite(v) && v > 0) return v >= 10 ? "10" : v.toFixed(1);
    }
    const avg = parseFloat(String(m?.rate_avg ?? m?.rate ?? 0));
    if (Number.isFinite(avg) && avg > 0) return avg >= 10 ? "10" : avg.toFixed(1);
    const alAvg = Number(m?.recAvg);
    if (Number.isFinite(alAvg) && alAvg > 0) {
      const scaled = alAvg > 10 ? alAvg / 10 : alAvg;
      return scaled >= 10 ? "10" : scaled.toFixed(1);
    }
    return "";
  }

  function formatTypeLabel(m, site) {
    const raw =
      m?.type?.label ||
      m?.type?.name ||
      (typeof m?.type === "string" ? m.type : "") ||
      m?.kind ||
      "";
    const clean = String(raw).trim();
    if (clean && !/^неизвестн/i.test(clean)) return clean;
    const mt = String(m?.recMediaType || "").toLowerCase();
    if (mt === "oneshot") return "Ваншот";
    if (mt === "manga") return "Манга";
    if (mt === "ranobe") return "Ранобэ";
    if (mt === "anime") return "Аниме";
    return site.fallbackType;
  }

  function buildCardElement(m, site, sizingTokens) {
    const slug = String(m?.slug_url || m?.slug || "").trim();
    const imgSrc = coverUrl(m);
    if (!slug || !imgSrc) return null;

    const lang = location.pathname.match(/^\/(ru|en)(?:\/|$)/i)?.[1]?.toLowerCase() || "ru";
    const href = `/${lang}/${site.pathSegment}/${slug}`;
    const title = String(m.rus_name || m.name || m.eng_name || "").trim() || slug;
    const ratingStr = formatRating(m);
    const typeLabel = formatTypeLabel(m, site);
    const isFranchise = m.recGroup === "direct" || m.recGroup === "other";

    const card = document.createElement("div");
    card.className = ["card-item", ...sizingTokens, "ruby-card"].join(" ");
    card.setAttribute("data-media-info-tooltip", "enabled");
    card.setAttribute("data-media-info-site", site.siteId);
    card.setAttribute("data-media-info-slug", slug);

    const coverLink = document.createElement("a");
    coverLink.href = href;
    coverLink.className = "cover _shadow";

    const wrap = document.createElement("div");
    wrap.className = "cover__wrap";

    const img = document.createElement("img");
    img.src = imgSrc;
    img.alt = title;
    img.className = "cover__img _loaded";
    img.loading = "lazy";
    wrap.appendChild(img);
    coverLink.appendChild(wrap);

    // Бейдж издания строго из m.edition (WN / LN / N в левом верхнем углу на RanobeLib)
    const edShort = String(m?.edition?.short_name || "").trim();
    if (edShort) {
      const badge = document.createElement("span");
      badge.className = "ruby-edition-badge";
      if (m.edition?.slug) badge.setAttribute("data-edition", String(m.edition.slug));
      if (m.edition?.name) badge.title = String(m.edition.name);
      badge.textContent = edShort;
      coverLink.appendChild(badge);
    }

    // Математически отцентрированная 5-конечная SVG-звезда (bbox center = 8.0, 8.0) + оценка в правом верхнем углу обложки
    if (ratingStr) {
      const rBadge = document.createElement("span");
      rBadge.className = "ruby-rating-badge";
      const ns = "http://www.w3.org/2000/svg";
      const starSvg = document.createElementNS(ns, "svg");
      starSvg.setAttribute("viewBox", "0 0 16 16");
      starSvg.setAttribute("width", "11");
      starSvg.setAttribute("height", "11");
      starSvg.setAttribute("aria-hidden", "true");
      starSvg.setAttribute("class", "ruby-rating-star-svg");
      const starPath = document.createElementNS(ns, "path");
      starPath.setAttribute("fill", "currentColor");
      starPath.setAttribute(
        "d",
        "M8 1.85L9.72 6.26L14.45 6.52L10.78 9.48L12.02 14.15L8 11.52L3.98 14.15L5.22 9.48L1.55 6.52L6.28 6.26Z"
      );
      starSvg.appendChild(starPath);
      const valSpan = document.createElement("span");
      valSpan.className = "ruby-rating-badge__val";
      valSpan.textContent = ratingStr;
      rBadge.append(starSvg, valSpan);
      coverLink.appendChild(rBadge);
    }

    // Нижняя плашка ТОЛЬКО для знакомых вселенных (сиквелы / фильмы / адаптации в режиме «С франшизами»)
    if (isFranchise) {
      const labels = document.createElement("div");
      labels.className = "card-item-labels";
      const franChip = document.createElement("div");
      franChip.className = "card-item-labels__item ruby-franchise-pill";
      franChip.title =
        m.recGroup === "direct"
          ? "Прямая адаптация или первоисточник знакомой вам вселенной"
          : "Продолжение, фильм или ответвление знакомой вам франшизы";
      franChip.textContent = "Франшиза";
      labels.appendChild(franChip);
      coverLink.appendChild(labels);
    }

    const capLink = document.createElement("a");
    capLink.href = href;
    capLink.className = "card-item-caption";

    const mainCap = document.createElement("div");
    mainCap.className = "card-item-caption__main";
    mainCap.textContent = title;
    mainCap.title = title;
    capLink.appendChild(mainCap);

    if (typeLabel) {
      const secCap = document.createElement("div");
      secCap.className = "card-item-caption__secondary";
      secCap.textContent = typeLabel;
      capLink.appendChild(secCap);
    }

    card.append(coverLink, capLink);
    return card;
  }

  function renderCards(content, list, site, sizingTokens) {
    content.closest?.(`#${SECTION_ID}`)?.classList.remove("is-skeleton");
    const frag = document.createDocumentFragment();
    let count = 0;
    for (const m of list) {
      const el = buildCardElement(m, site, sizingTokens);
      if (el) {
        frag.appendChild(el);
        count++;
      }
    }
    content.innerHTML = "";
    content.appendChild(frag);
    return count;
  }

  function appendCards(content, list, site, sizingTokens) {
    const frag = document.createDocumentFragment();
    let count = 0;
    for (const m of list) {
      const el = buildCardElement(m, site, sizingTokens);
      if (el) {
        frag.appendChild(el);
        count++;
      }
    }
    if (count > 0) content.appendChild(frag);
    return count;
  }

  function renderSkeletons(content, sizingTokens) {
    content.closest?.(`#${SECTION_ID}`)?.classList.add("is-skeleton");
    content.innerHTML = "";
    const frag = document.createDocumentFragment();
    for (let i = 0; i < SKELETON_COUNT; i++) {
      const card = document.createElement("div");
      card.className = ["card-item", ...sizingTokens, "ruby-card", "ruby-skeleton-card"].join(" ");
      card.setAttribute("aria-hidden", "true");

      const cover = document.createElement("div");
      cover.className = "cover _shadow";
      const wrap = document.createElement("div");
      wrap.className = "cover__wrap ruby-shimmer";
      cover.appendChild(wrap);

      const l1 = document.createElement("div");
      l1.className = "ruby-skeleton-line ruby-shimmer";
      const l2 = document.createElement("div");
      l2.className = "ruby-skeleton-line _mid ruby-shimmer";
      const l3 = document.createElement("div");
      l3.className = "ruby-skeleton-line _sub ruby-shimmer";

      card.append(cover, l1, l2, l3);
      frag.appendChild(card);
    }
    content.appendChild(frag);
  }

  function renderStateMessage(content, text, subText = "") {
    content.closest?.(`#${SECTION_ID}`)?.classList.remove("is-skeleton");
    content.innerHTML = "";
    const box = document.createElement("div");
    box.className = "ruby-state-msg";
    const main = document.createElement("div");
    main.textContent = text;
    box.appendChild(main);
    if (subText) {
      const sub = document.createElement("div");
      sub.className = "ruby-state-msg__sub";
      sub.textContent = subText;
      box.appendChild(sub);
    }
    content.appendChild(box);
  }

  // === Authentic Stepped Pixel-Art 3-Sparkle Renderer (44x44 & 18x18 Grids) ===
  const PIXEL_STARS_44 = [
    {
      // Top-left small mint-teal diamond star (#1798a8 -> #22e3b6)
      cx: 17,
      cy: 10,
      rx: 6,
      ry: 8,
      wx: 1.95,
      wy: 2.35,
      dirX: 0.55,
      dirY: 0.55,
      bands: ["#158d9f", "#19ada9", "#1ecdb4", "#24e6bb"],
      core: "#c2fff1",
      glint: "#89fbe2",
      phaseOffset: 5,
    },
    {
      // Bottom-left medium sky-blue -> cyan diamond star (#2d7ef7 -> #25d5db)
      cx: 13,
      cy: 29,
      rx: 9,
      ry: 11,
      wx: 2.65,
      wy: 3.15,
      dirX: 0.52,
      dirY: 0.56,
      bands: ["#2b78f4", "#2897f6", "#26b7ee", "#25d6dc"],
      core: "#cdfbff",
      glint: "#8ff2ff",
      phaseOffset: 2,
    },
    {
      // Right large electric cobalt-sapphire diamond star (#1d5ee6 -> #3378ff)
      cx: 31,
      cy: 23,
      rx: 11,
      ry: 14,
      wx: 3.35,
      wy: 4.05,
      dirX: -0.58,
      dirY: -0.24,
      bands: ["#1c58e0", "#226af0", "#2e7fff", "#4d98ff"],
      core: "#e6ffff",
      glint: "#9ec9ff",
      phaseOffset: 0,
    },
  ];

  const PIXEL_STARS_22 = [
    { cx: 8, cy: 4, rx: 3, ry: 4, wx: 1.15, wy: 1.35, dirX: 0.5, dirY: 0.5, bands: ["#1695a4", "#1ec7b2", "#24e6bb", "#24e6bb"], core: "#c8fff3", glint: "#89fbe2", phaseOffset: 5, hueOffset: 5.8, tipPhase: 8 },
    { cx: 6, cy: 14, rx: 5, ry: 6, wx: 1.55, wy: 1.85, dirX: 0.5, dirY: 0.5, bands: ["#2c7bf5", "#27a5f2", "#25d5db", "#25d5db"], core: "#d4fbff", glint: "#8ff2ff", phaseOffset: 2, hueOffset: 3.1, tipPhase: 4 },
    { cx: 15, cy: 11, rx: 6, ry: 8, wx: 1.95, wy: 2.45, dirX: -0.5, dirY: -0.2, bands: ["#1d5be3", "#256ff4", "#3583ff", "#529cff"], core: "#e6ffff", glint: "#9ec9ff", phaseOffset: 0, hueOffset: 0.0, tipPhase: 0 },
  ];

  // 12-ступенчатая переливающаяся пиксель-арт призма для готового состояния («переливание» на звёздах!)
  const SHIMMER_PRISM = [
    "#1c58e0",
    "#246ef2",
    "#3586ff",
    "#4da3ff",
    "#2cb6f6",
    "#25d6dc",
    "#21dfb9",
    "#24e8be",
    "#5ff7dc",
    "#36d2ec",
    "#2b9df7",
    "#2167eb",
  ];

  const PULSE_DELTAS = [0, 1, 1, 0, 0, -1, 0, 0];

  function drawOnePixelStar(ctx, size, cfg, phase, allowGlints) {
    const d = PULSE_DELTAS[phase] || 0;
    const rx = Math.max(2, cfg.rx + d);
    const ry = Math.max(2, cfg.ry + d);
    const scaleW = rx / cfg.rx;
    const scaleH = ry / cfg.ry;
    const wx = cfg.wx * scaleW;
    const wy = cfg.wy * scaleH;

    const minX = Math.max(0, Math.floor(cfg.cx - rx));
    const maxX = Math.min(size - 1, Math.ceil(cfg.cx + rx));
    const minY = Math.max(0, Math.floor(cfg.cy - ry));
    const maxY = Math.min(size - 1, Math.ceil(cfg.cy + ry));

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const dx = x - cfg.cx;
        const dy = y - cfg.cy;
        const ax = Math.abs(dx);
        const ay = Math.abs(dy);

        // Exact 8-vertex concave 4-pointed diamond star test
        const inHoriz = ax / rx + (ay * (1 - wx / rx)) / wy <= 1.001;
        const inVert = ay / ry + (ax * (1 - wy / ry)) / wx <= 1.001;
        if (!inHoriz && !inVert) continue;

        // Stepped diagonal gradient + 2x2 Bayer pixel dithering
        const grad = (cfg.dirX * (dx / rx) + cfg.dirY * (dy / ry) + 0.72) / 1.44;
        const bayer = (((x & 1) << 1) + ((y & 1) ^ (x & 1))) * 0.065 - 0.0975;
        const idx = Math.max(0, Math.min(cfg.bands.length - 1, Math.floor((grad + bayer) * cfg.bands.length)));
        ctx.fillStyle = cfg.bands[idx];
        ctx.fillRect(x, y, 1, 1);
      }
    }

    // Crisp pixel-art inner core highlight on swell/peak frames
    if (phase === 1 || phase === 2) {
      ctx.fillStyle = cfg.core;
      ctx.fillRect(cfg.cx, cfg.cy, 1, 1);
      if (allowGlints && phase === 1) {
        ctx.fillRect(cfg.cx - 1, cfg.cy, 1, 1);
        ctx.fillRect(cfg.cx + 1, cfg.cy, 1, 1);
        ctx.fillRect(cfg.cx, cfg.cy - 1, 1, 1);
        ctx.fillRect(cfg.cx, cfg.cy + 1, 1, 1);
      }
    }

    // Detached 1x1 pixel-art tip glints on peak frame
    if (allowGlints && phase === 1) {
      ctx.fillStyle = cfg.glint;
      const tips = [
        [cfg.cx, cfg.cy - ry - 2],
        [cfg.cx, cfg.cy + ry + 2],
        [cfg.cx - rx - 2, cfg.cy],
        [cfg.cx + rx + 2, cfg.cy],
      ];
      for (const [tx, ty] of tips) {
        if (tx >= 0 && tx < size && ty >= 0 && ty < size) {
          ctx.fillRect(tx, ty, 1, 1);
        }
      }
    }
  }

  function drawMicroCross(ctx, cx, cy, stage, color) {
    ctx.fillStyle = color;
    if (stage === 1) {
      ctx.fillRect(cx, cy, 1, 1);
    } else if (stage === 2) {
      ctx.fillRect(cx, cy, 1, 1);
      ctx.fillRect(cx - 1, cy, 1, 1);
      ctx.fillRect(cx + 1, cy, 1, 1);
      ctx.fillRect(cx, cy - 1, 1, 1);
      ctx.fillRect(cx, cy + 1, 1, 1);
    } else if (stage === 3) {
      ctx.fillRect(cx - 1, cy, 1, 1);
      ctx.fillRect(cx + 1, cy, 1, 1);
      ctx.fillRect(cx, cy - 1, 1, 1);
      ctx.fillRect(cx, cy + 1, 1, 1);
    }
  }

  function renderPixelSparkles(canvas, frameIdx = 0, compact = false) {
    if (!canvas?.getContext) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    const size = canvas.width;
    ctx.clearRect(0, 0, size, size);

    const stars = compact ? PIXEL_STARS_22 : PIXEL_STARS_44;
    for (const s of stars) {
      const phase = (frameIdx + s.phaseOffset) & 7;
      drawOnePixelStar(ctx, size, s, phase, !compact);
    }

    if (!compact) {
      drawMicroCross(ctx, 38, 8, (frameIdx + 1) & 7, "#7bf2ff");
      drawMicroCross(ctx, 25, 40, (frameIdx + 5) & 7, "#64f5cf");
    }
  }

  // Пошаговое пиксель-арт переливание градиента и бегущего блика #f0ffff в готовом состоянии (~8 FPS)
  function renderShimmerSparkles22(canvas, stepIdx = 0) {
    if (!canvas?.getContext) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.imageSmoothingEnabled = false;
    const size = canvas.width;
    ctx.clearRect(0, 0, size, size);

    const step = ((stepIdx % 12) + 12) % 12;
    const glintDiag = step * 3 + 3; // пробегает по диагонали x + y = 3..36 через все 3 звезды
    const nColors = SHIMMER_PRISM.length;

    for (const cfg of PIXEL_STARS_22) {
      const { cx, cy, rx, ry, wx, wy, hueOffset, tipPhase } = cfg;
      const minX = Math.max(0, Math.floor(cx - rx));
      const maxX = Math.min(size - 1, Math.ceil(cx + rx));
      const minY = Math.max(0, Math.floor(cy - ry));
      const maxY = Math.min(size - 1, Math.ceil(cy + ry));

      for (let y = minY; y <= maxY; y++) {
        for (let x = minX; x <= maxX; x++) {
          const dx = x - cx;
          const dy = y - cy;
          const ax = Math.abs(dx);
          const ay = Math.abs(dy);

          const inHoriz = ax / rx + (ay * (1 - wx / rx)) / wy <= 1.001;
          const inVert = ay / ry + (ax * (1 - wy / ry)) / wx <= 1.001;
          if (!inHoriz && !inVert) continue;

          const diagSum = x + y;
          if (diagSum === glintDiag && (ax <= 1 || ay <= 1)) {
            ctx.fillStyle = "#f0ffff";
          } else if (Math.abs(diagSum - glintDiag) === 1 && ax === 0 && ay === 0) {
            ctx.fillStyle = "#bafaff";
          } else {
            const bayer = (((x & 1) << 1) + ((y & 1) ^ (x & 1))) * 0.18 - 0.27;
            const wave = x * 0.42 + y * 0.34 + hueOffset - step + bayer;
            const cIdx = ((Math.floor(wave) % nColors) + nColors) % nColors;
            ctx.fillStyle = SHIMMER_PRISM[cIdx];
          }
          ctx.fillRect(x, y, 1, 1);
        }
      }

      // Мягкая 1px искра на вершинах в такт переливу
      if (((step + tipPhase) % 12) === 0) {
        ctx.fillStyle = "#9ef8ff";
        if (cy - ry - 1 >= 0) ctx.fillRect(cx, cy - ry - 1, 1, 1);
        if (cx + rx + 1 < size) ctx.fillRect(cx + rx + 1, cy, 1, 1);
      }
    }
  }

  // Единый zero-leak планировщик переливания (авто-пауза при document.hidden и авто-очистка при удалении DOM)
  const activeShimmerCanvases = new Set();
  let shimmerTimer = 0;
  let shimmerStep = 0;

  function syncShimmerTicker() {
    for (const c of [...activeShimmerCanvases]) {
      if (!c?.isConnected) activeShimmerCanvases.delete(c);
    }
    const pinnedRaw = document.documentElement?.dataset?.rubyShimmerFrame;
    if (pinnedRaw !== undefined && pinnedRaw !== "") {
      if (shimmerTimer) {
        clearInterval(shimmerTimer);
        shimmerTimer = 0;
      }
      const pf = Number(pinnedRaw) || 0;
      for (const c of activeShimmerCanvases) renderShimmerSparkles22(c, pf);
      return;
    }
    if (document.hidden || activeShimmerCanvases.size === 0) {
      if (shimmerTimer) {
        clearInterval(shimmerTimer);
        shimmerTimer = 0;
      }
      return;
    }
    if (!shimmerTimer) {
      shimmerTimer = setInterval(() => {
        if (document.hidden) {
          clearInterval(shimmerTimer);
          shimmerTimer = 0;
          return;
        }
        shimmerStep = (shimmerStep + 1) % 12;
        for (const c of [...activeShimmerCanvases]) {
          if (!c.isConnected) {
            activeShimmerCanvases.delete(c);
            continue;
          }
          renderShimmerSparkles22(c, shimmerStep);
        }
        if (activeShimmerCanvases.size === 0) {
          clearInterval(shimmerTimer);
          shimmerTimer = 0;
        }
      }, 125);
    }
  }

  document.addEventListener("visibilitychange", syncShimmerTicker);

  function startReadyShimmer(canvas) {
    if (!canvas) return;
    const pinnedRaw = document.documentElement?.dataset?.rubyShimmerFrame;
    const initStep = pinnedRaw !== undefined && pinnedRaw !== "" ? Number(pinnedRaw) || 0 : shimmerStep;
    renderShimmerSparkles22(canvas, initStep);
    activeShimmerCanvases.add(canvas);
    requestAnimationFrame(syncShimmerTicker);
  }

  function stopReadyShimmer(canvas) {
    if (!canvas) return;
    activeShimmerCanvases.delete(canvas);
    syncShimmerTicker();
  }

  function makePixelSparkleCanvas(compact = false, cls = "") {
    const c = document.createElement("canvas");
    c.width = compact ? 22 : 46;
    c.height = compact ? 22 : 46;
    if (cls) c.className = cls;
    c.setAttribute("aria-hidden", "true");
    if (compact) renderShimmerSparkles22(c, 0);
    else renderPixelSparkles(c, 0, false);
    return c;
  }

  // === Section Header, Controls, Scroll & Settings Modal ======================
  const GEAR_SVG = `<svg viewBox="0 0 24 24" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M19.14 12.94c.04-.3.06-.61.06-.94 0-.32-.02-.64-.07-.94l2.03-1.58c.18-.14.23-.41.12-.61l-1.92-3.32c-.12-.22-.37-.29-.59-.22l-2.39.96c-.5-.38-1.03-.7-1.62-.94L14.4 2.81c-.04-.24-.24-.41-.48-.41h-3.84c-.24 0-.43.17-.47.41L9.25 5.35C8.66 5.59 8.12 5.92 7.63 6.29L5.24 5.33c-.22-.08-.47 0-.59.22L2.74 8.87c-.12.21-.08.47.12.61l2.03 1.58C4.84 11.36 4.8 11.69 4.8 12s.02.64.07.94l-2.03 1.58c-.18.14-.23.41-.12.61l1.92 3.32c.12.22.37.29.59.22l2.39-.96c.5.38 1.03.7 1.62.94l.36 2.54c.05.24.24.41.48.41h3.84c.24 0 .44-.17.47-.41l.36-2.54c.59-.24 1.13-.56 1.62-.94l2.39.96c.22.08.47 0 .59-.22l1.92-3.32c.12-.22.07-.47-.12-.61l-2.01-1.58zM12 15.6c-1.98 0-3.6-1.62-3.6-3.6s1.62-3.6 3.6-3.6 3.6 1.62 3.6 3.6-1.62 3.6-3.6 3.6z"/></svg>`;
  const REFRESH_SVG = `<svg viewBox="0 0 512 512" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M463.5 224H472c13.3 0 24-10.7 24-24V72c0-9.7-5.8-18.5-14.8-22.2s-19.3-1.7-26.2 5.2L413.4 96.6c-87.6-86.5-228.7-86.2-315.8 1c-87.5 87.5-87.5 229.3 0 316.8s229.3 87.5 316.8 0c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0c-62.5 62.5-163.8 62.5-226.3 0s-62.5-163.8 0-226.3c62.2-62.2 162.7-62.5 225.3-1L327 183c-6.9 6.9-8.9 17.2-5.2 26.2s12.5 14.8 22.2 14.8H463.5z"/></svg>`;
  const CLOSE_SVG = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M3.5 3.5L12.5 12.5M12.5 3.5L3.5 12.5"/></svg>`;

  function makeChevronSvg(dir) {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 0 320 512");
    svg.setAttribute("width", "12");
    svg.setAttribute("height", "12");
    svg.setAttribute("aria-hidden", "true");
    const p = document.createElementNS(ns, "path");
    p.setAttribute("fill", "currentColor");
    p.setAttribute(
      "d",
      dir === "left"
        ? "M9.4 233.4c-12.5 12.5-12.5 32.8 0 45.3l192 192c12.5 12.5 32.8 12.5 45.3 0s12.5-32.8 0-45.3L77.3 256 246.6 86.6c12.5-12.5 12.5-32.8 0-45.3s-32.8-12.5-45.3 0l-192 192z"
        : "M310.6 233.4c12.5 12.5 12.5 32.8 0 45.3l-192 192c-12.5 12.5-32.8 12.5-45.3 0s-12.5-32.8 0-45.3L242.7 256 73.4 86.6c-12.5-12.5-12.5-32.8 0-45.3s32.8-12.5 45.3 0l192 192z"
    );
    svg.appendChild(p);
    return svg;
  }

  function updateSourceBadge(badgeEl, countsBySite) {
    if (!badgeEl) return;
    const parts = [];
    if (countsBySite?.anime > 0) parts.push(`Аниме ${countsBySite.anime}`);
    if (countsBySite?.manga > 0) parts.push(`Манга ${countsBySite.manga}`);
    if (countsBySite?.ranobe > 0) parts.push(`Ранобэ ${countsBySite.ranobe}`);
    badgeEl.textContent = parts.length ? parts.join(" · ") : "Аниме · Манга · Ранобэ";
    badgeEl.title = parts.length
      ? `Кросс-доменный профиль: Аниме (${countsBySite?.anime || 0}), Манга (${countsBySite?.manga || 0}), Ранобэ (${countsBySite?.ranobe || 0})`
      : "Кросс-доменный профиль: AnimeLib + MangaLib + RanobeLib";
  }

  const arrowUpdaters = new WeakMap();
  const sparkleAnimators = new WeakMap();

  function wireScroll(scrollRow, leftArrow, rightArrow) {
    const updateArrows = () => {
      const max = scrollRow.scrollWidth - scrollRow.clientWidth;
      const cur = scrollRow.scrollLeft;
      leftArrow.classList.toggle("is-available", max > 8 && cur > 6);
      rightArrow.classList.toggle("is-available", max > 8 && max - cur > 6);
    };

    leftArrow.addEventListener("click", (e) => {
      e.preventDefault();
      scrollRow.scrollBy({ left: -Math.round(scrollRow.clientWidth * 0.82), behavior: "smooth" });
    });
    rightArrow.addEventListener("click", (e) => {
      e.preventDefault();
      scrollRow.scrollBy({ left: Math.round(scrollRow.clientWidth * 0.82), behavior: "smooth" });
    });

    scrollRow.addEventListener("scroll", updateArrows, { passive: true });
    window.addEventListener("resize", updateArrows, { passive: true });

    scrollRow.addEventListener(
      "wheel",
      (e) => {
        if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
        const max = scrollRow.scrollWidth - scrollRow.clientWidth;
        if (max <= 4) return;
        const can = e.deltaY > 0 ? scrollRow.scrollLeft < max - 2 : scrollRow.scrollLeft > 2;
        if (can) {
          scrollRow.scrollLeft += e.deltaY;
          e.preventDefault();
        }
      },
      { passive: false }
    );

    let down = false, sx = 0, sl = 0, moved = false;
    scrollRow.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      down = true;
      moved = false;
      sx = e.clientX;
      sl = scrollRow.scrollLeft;
    });
    window.addEventListener("pointerup", () => { down = false; });
    window.addEventListener("pointercancel", () => { down = false; });
    window.addEventListener("pointermove", (e) => {
      if (!down) return;
      const dx = e.clientX - sx;
      if (Math.abs(dx) > 5) moved = true;
      if (moved) scrollRow.scrollLeft = sl - dx;
    });
    scrollRow.addEventListener(
      "click",
      (e) => {
        if (moved) {
          e.preventDefault();
          e.stopPropagation();
          moved = false;
        }
      },
      true
    );

    arrowUpdaters.set(scrollRow, updateArrows);
    setTimeout(updateArrows, 100);
  }

  function buildSectionShell(site, activeModeId, onModeSelect, onQuickRefresh, onGearClick) {
    const sec = document.createElement("div");
    sec.id = SECTION_ID;
    sec.className = "section paper ruby-section";
    sec.dataset.rubyVersion = BUILD_VERSION;
    sec.dataset.rubySite = site.siteId;
    sec.setAttribute("data-home-block", "ruby-recommendations");

    const head = document.createElement("div");
    head.className = "ruby-header";

    const titleGroup = document.createElement("div");
    titleGroup.className = "ruby-title-group";

    const titleEl = document.createElement("div");
    titleEl.className = "ruby-section-title";
    titleEl.setAttribute("data-ruby-title", "");

    const titleSparkle = makePixelSparkleCanvas(true, "ruby-title-sparkle");
    const titleTextSpan = document.createElement("span");
    titleTextSpan.setAttribute("data-ruby-title-text", "");
    titleTextSpan.textContent = TITLE;

    titleEl.append(titleSparkle, titleTextSpan);

    const badge = document.createElement("span");
    badge.className = "ruby-source-badge";
    badge.setAttribute("data-ruby-source-badge", "");
    updateSourceBadge(badge, null);

    titleGroup.append(titleEl, badge);

    const controls = document.createElement("div");
    controls.className = "ruby-controls";

    const tabs = document.createElement("div");
    tabs.className = "ruby-mode-tabs";
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Режим рекомендаций");

    for (const m of MODES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "ruby-mode-tab" + (m.id === activeModeId ? " is-active" : "");
      b.dataset.mode = m.id;
      b.title = m.hint;
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", m.id === activeModeId ? "true" : "false");
      b.textContent = m.label;
      b.addEventListener("click", () => onModeSelect(m.id));
      tabs.appendChild(b);
    }

    const refreshBtn = document.createElement("button");
    refreshBtn.type = "button";
    refreshBtn.className = "ruby-icon-btn ruby-refresh-btn";
    refreshBtn.title = "Обновить рекомендации сейчас";
    refreshBtn.setAttribute("aria-label", "Обновить рекомендации сейчас");
    refreshBtn.innerHTML = REFRESH_SVG;
    refreshBtn.addEventListener("click", (e) => {
      e.preventDefault();
      onQuickRefresh();
    });

    const gearBtn = document.createElement("button");
    gearBtn.type = "button";
    gearBtn.className = "ruby-gear";
    gearBtn.title = "Настройки Akane";
    gearBtn.setAttribute("aria-label", "Настройки Akane");
    gearBtn.innerHTML = GEAR_SVG;
    gearBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      onGearClick();
    });

    controls.append(tabs, refreshBtn, gearBtn);
    head.append(titleGroup, controls);

    const scrollWrap = document.createElement("div");
    scrollWrap.className = "ruby-scroll-wrap";
    scrollWrap.setAttribute("data-scroll-container", "");

    const leftArrow = document.createElement("button");
    leftArrow.type = "button";
    leftArrow.className = "ruby-scroll-arrow _left";
    leftArrow.setAttribute("aria-label", "Прокрутить влево");
    leftArrow.appendChild(makeChevronSvg("left"));

    const rightArrow = document.createElement("button");
    rightArrow.type = "button";
    rightArrow.className = "ruby-scroll-arrow _right";
    rightArrow.setAttribute("aria-label", "Прокрутить вправо");
    rightArrow.appendChild(makeChevronSvg("right"));

    const loaderOverlay = document.createElement("div");
    loaderOverlay.className = "ruby-loader-overlay";
    loaderOverlay.setAttribute("aria-hidden", "true");
    const bigSparkle = makePixelSparkleCanvas(false, "ruby-pixel-loader");
    const loaderCaption = document.createElement("div");
    loaderCaption.className = "ruby-loader-caption";
    loaderCaption.textContent = "Анализирую ваши списки и подбираю тайтлы…";
    loaderOverlay.append(bigSparkle, loaderCaption);

    const scrollRow = document.createElement("div");
    scrollRow.className = "ruby-scroll-row";
    scrollRow.setAttribute("data-scroll-content", "");

    scrollWrap.append(leftArrow, rightArrow, loaderOverlay, scrollRow);
    sec.append(head, scrollWrap);
    wireScroll(scrollRow, leftArrow, rightArrow);

    let animTimer = 0;
    let frame = 0;
    sparkleAnimators.set(sec, {
      setRunning(running) {
        clearInterval(animTimer);
        animTimer = 0;
        if (running) {
          stopReadyShimmer(titleSparkle);
          const pinned = Number(document.documentElement?.dataset?.rubySparkleFrame);
          if (Number.isInteger(pinned) && pinned >= 0) {
            renderPixelSparkles(bigSparkle, pinned, false);
            renderPixelSparkles(titleSparkle, pinned, true);
            return;
          }
          renderPixelSparkles(bigSparkle, frame, false);
          renderPixelSparkles(titleSparkle, frame, true);
          animTimer = setInterval(() => {
            if (!sec.isConnected) {
              clearInterval(animTimer);
              animTimer = 0;
              return;
            }
            frame = (frame + 1) & 7;
            renderPixelSparkles(bigSparkle, frame, false);
            renderPixelSparkles(titleSparkle, frame, true);
          }, 115);
        } else {
          frame = 0;
          // Когда рекомендации готовы — включаем плавное пиксель-арт переливание на звёздах шапки!
          startReadyShimmer(titleSparkle);
        }
      },
    });

    return sec;
  }

  function makeSwitch(checked, onChange) {
    const label = document.createElement("label");
    label.className = "ruby-switch";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = !!checked;
    const track = document.createElement("span");
    track.className = "ruby-switch__track";
    const thumb = document.createElement("span");
    thumb.className = "ruby-switch__thumb";
    label.append(input, track, thumb);
    input.addEventListener("change", () => onChange(input.checked));
    return label;
  }

  function makeRow(title, hint, control) {
    const row = document.createElement("div");
    row.className = "ruby-row";
    const l = document.createElement("div");
    l.className = "ruby-row__label";
    const b = document.createElement("b");
    b.textContent = title;
    const h = document.createElement("span");
    h.className = "ruby-row__hint";
    h.textContent = hint;
    l.append(b, h);
    row.append(l, control);
    return row;
  }

  let modalOpen = false;
  async function openSettings(_userId) {
    if (modalOpen) return;
    const site = detectSite() || SITE_CONFIGS.anime;
    modalOpen = true;
    applyTheme(site);
    const s = await RubySettings.getSettings();

    const backdrop = document.createElement("div");
    backdrop.className = "ruby-modal__backdrop";
    const modal = document.createElement("div");
    modal.className = "paper ruby-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-label", "Настройки Akane");
    backdrop.appendChild(modal);

    const head = document.createElement("div");
    head.className = "ruby-modal__head";
    const sparkle = makePixelSparkleCanvas(true, "ruby-modal__sparkle");
    const h3 = document.createElement("h3");
    h3.className = "ruby-modal__title";
    h3.textContent = "Настройки Akane";
    const x = document.createElement("button");
    x.className = "ruby-modal__x";
    x.type = "button";
    x.innerHTML = CLOSE_SVG;
    x.title = "Закрыть";
    x.setAttribute("aria-label", "Закрыть");
    head.append(sparkle, h3, x);

    const body = document.createElement("div");
    body.className = "ruby-modal__body";

    const cardsNum = document.createElement("input");
    cardsNum.type = "number";
    cardsNum.className = "ruby-num ruby-num-cards";
    cardsNum.min = "8";
    cardsNum.max = "28";
    cardsNum.step = "1";
    cardsNum.value = String(s.maxCards ?? DEFAULT_MAX_CARDS);
    cardsNum.addEventListener("change", () => {
      let v = Math.round(Number(String(cardsNum.value).replace(",", ".")));
      if (!Number.isFinite(v)) v = RubySettings.DEFAULTS.maxCards;
      RubySettings.setSettings({ maxCards: v }).then((ns) => {
        cardsNum.value = String(ns.maxCards);
      });
    });
    body.appendChild(makeRow("Карточек в ленте", "Сколько тайтлов показывать в карусели (8–28)", cardsNum));

    const num = document.createElement("input");
    num.type = "number";
    num.className = "ruby-num ruby-num-hours";
    num.min = "0.5";
    num.max = "720";
    num.step = "0.5";
    num.value = String(s.refreshHours);
    num.addEventListener("change", () => {
      let v = parseFloat(String(num.value).replace(",", "."));
      if (!Number.isFinite(v)) v = RubySettings.DEFAULTS.refreshHours;
      RubySettings.setSettings({ refreshHours: v }).then((ns) => {
        num.value = String(ns.refreshHours);
      });
    });
    body.appendChild(makeRow("Обновлять раз в (ч)", "Интервал кеширования подборки", num));

    body.appendChild(
      makeRow(
        "Убирать просмотренное",
        "Скрывать тайтлы из ваших списков",
        makeSwitch(s.filterWatched, (v) => RubySettings.setSettings({ filterWatched: v }))
      )
    );

    body.appendChild(
      makeRow(
        "Скрывать анонсы",
        "Не показывать ещё не вышедшие тайтлы и анонсы",
        makeSwitch(s.hideUnreleased, (v) => RubySettings.setSettings({ hideUnreleased: v }))
      )
    );

    body.appendChild(
      makeRow(
        "Без рекламы и клипов",
        "Убирать CM-ролики, промо, клипы и тип «Неизвестный»",
        makeSwitch(s.hideJunk, (v) => RubySettings.setSettings({ hideJunk: v }))
      )
    );

    body.appendChild(
      makeRow(
        "Перемешивать подборку",
        "Тасовать пул при каждом открытии",
        makeSwitch(s.variety, (v) => RubySettings.setSettings({ variety: v }))
      )
    );

    const foot = document.createElement("div");
    foot.className = "ruby-modal__foot";
    const ver = document.createElement("span");
    ver.className = "ruby-modal__ver";
    ver.textContent = `Akane v${BUILD_VERSION}`;

    const btn = document.createElement("button");
    btn.className = "ruby-modal__btn";
    btn.type = "button";
    btn.textContent = "Обновить сейчас";
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      btn.textContent = "Обновляю…";
      try {
        await RubySettings.clearAllCache();
        await RubySettings.pulse();
      } catch (_) {}
      close();
    });
    foot.append(ver, btn);

    modal.append(head, body, foot);

    function close() {
      stopReadyShimmer(sparkle);
      backdrop.remove();
      document.removeEventListener("keydown", onKey);
      modalOpen = false;
    }
    function onKey(e) {
      if (e.key === "Escape") close();
    }
    x.addEventListener("click", close);
    backdrop.addEventListener("click", (e) => {
      if (e.target === backdrop) close();
    });
    document.addEventListener("keydown", onKey);

    (document.body || document.documentElement).appendChild(backdrop);
    startReadyShimmer(sparkle);
  }

  // === Mounting & Main Controller =============================================
  function isContinueBlock(block) {
    const name = block?.getAttribute("data-home-block") || "";
    if (name === "latest-views" || name === "continue-read") return true;
    if (block?.querySelector?.("[data-scroll-content] .card-inline")) return true;
    const txt = (block?.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
    return /продолжить (смотреть|просмотр|читать|чтение)/.test(txt);
  }

  function ensureGridSlot(parent) {
    if (!parent?.style) return;
    const areas = parent.style.gridTemplateAreas;
    if (!areas || areas.includes("ruby-slot")) return;
    if (areas.includes('"popular-updates popular-updates"')) {
      parent.style.gridTemplateAreas = areas.replace(
        '"popular-updates popular-updates"',
        '"popular-updates popular-updates" "ruby-slot ruby-slot"'
      );
    }
  }

  function findHomeAnchor() {
    const blocks = [...document.querySelectorAll("[data-home-block]")].filter((b) => b.id !== SECTION_ID);
    if (!blocks.length) return null;
    const popular = blocks.find((b) => b.getAttribute("data-home-block") === "popular-updates");
    const cont = blocks.find(isContinueBlock);
    const ref = popular || cont || blocks[0];
    const parent = ref?.parentElement;
    return parent ? { parent, popular, cont } : null;
  }

  function placeFullWidth(sec, parent) {
    ensureGridSlot(parent);
    sec.style.setProperty("grid-area", "auto / 1 / auto / -1", "important");
    sec.style.setProperty("grid-column", "1 / -1", "important");
    sec.style.setProperty("width", "100%", "important");
    sec.style.setProperty("max-width", "none", "important");
    sec.style.setProperty("min-width", "0", "important");
  }

  let activeRunId = 0;

  function setLoadingVisuals(sec, modeId, loading) {
    sec.classList.toggle("is-loading", loading);
    if (!loading) sec.classList.remove("is-skeleton");
    sparkleAnimators.get(sec)?.setRunning(loading);
    const titleSpan = sec.querySelector("[data-ruby-title-text]");
    if (titleSpan) titleSpan.textContent = loading ? LOADING_TITLE : TITLE;
    sec.querySelectorAll(".ruby-mode-tab").forEach((b) => {
      const on = b.dataset.mode === modeId;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    const rBtn = sec.querySelector(".ruby-refresh-btn");
    if (rBtn) rBtn.disabled = loading;
  }

  async function loadIntoSection(sec, site, { forceNetwork = false } = {}) {
    const runId = ++activeRunId;
    const shouldAbort = () => runId !== activeRunId;
    const content = sec.querySelector("[data-scroll-content]");
    const badge = sec.querySelector("[data-ruby-source-badge]");
    if (!content) return;

    SETTINGS = await RubySettings.getSettings();
    if (shouldAbort()) return;

    const modeObj = MODES.find((m) => m.id === SETTINGS.mode) || MODES[0];
    const sizingTokens = readLiveCardSizingTokens();

    setLoadingVisuals(sec, modeObj.id, true);
    renderSkeletons(content, sizingTokens);
    content.scrollLeft = 0;
    arrowUpdaters.get(content)?.();

    try {
      const tok = findToken();
      const userId = tok && userIdFromToken(tok);
      if (!tok || !userId) {
        if (shouldAbort()) return;
        renderStateMessage(
          content,
          `Войдите в ${site.label} для персональных рекомендаций.`,
          "Подборка строится по вашим спискам с AnimeLib, MangaLib и RanobeLib."
        );
        return;
      }

      const ttlMs = SETTINGS.refreshHours * 3600e3;
      const filterFlags = { hideUnreleased: SETTINGS.hideUnreleased, hideJunk: SETTINGS.hideJunk };
      const maxCardsNow = currentMaxCards();
      let entry = forceNetwork ? null : await RubySettings.getCache(userId, site.key, modeObj.id, filterFlags);
      if (shouldAbort()) return;

      const fresh =
        entry &&
        entry.version === BUILD_VERSION &&
        Array.isArray(entry.pool) &&
        entry.pool.length > 0 &&
        (entry.complete === true || entry.pool.length >= maxCardsNow) &&
        Date.now() - Number(entry.builtAt || 0) < ttlMs;

      if (fresh && entry.countsBySite) {
        updateSourceBadge(badge, entry.countsBySite);
      }

      let progressiveBatchSlugs = null;

      if (!fresh) {
        const lib = await fetchLibrary(tok, userId, { forceNetwork });
        if (shouldAbort()) return;
        updateSourceBadge(badge, lib.countsBySite);

        if (!lib.history.length) {
          if (lib.lastStatus === 401) {
            renderStateMessage(
              content,
              "Сессия истекла — перевойдите в аккаунт на сайте.",
              "После повторного входа нажмите кнопку обновления в шапке блока."
            );
            return;
          }
          if (!lib.anyApiOk) {
            const stTag = lib.lastStatus > 0 ? `HTTP ${lib.lastStatus}` : "ошибка сети";
            renderStateMessage(
              content,
              `Не удалось загрузить ваши списки с сервера Lib (${stTag}) — нажмите «Обновить».`,
              "Проверьте соединение или обновите страницу через несколько секунд."
            );
            return;
          }
          renderStateMessage(
            content,
            "Добавьте тайтлы в списки — и здесь появятся рекомендации.",
            "Учитываются просмотренные, читаемые и любимые произведения со всех трёх сайтов."
          );
          return;
        }

        const recItems = await getRecItems(lib.history, site, modeObj);
        if (shouldAbort()) return;
        if (!recItems.length) {
          renderStateMessage(
            content,
            "Сервер рекомендаций недоступен.",
            "Попробуйте нажать кнопку обновления чуть позже."
          );
          return;
        }

        const built = await buildPool(recItems, site, {
          watchedArr: lib.watched,
          shouldAbort,
          onProgress: (firstBatch) => {
            if (shouldAbort()) return;
            progressiveBatchSlugs = new Set(firstBatch.map((m) => m.slug_url || m.slug));
            renderCards(content, firstBatch, site, sizingTokens);
            content.scrollLeft = 0;
            arrowUpdaters.get(content)?.();
          },
        });
        if (shouldAbort()) return;

        const pool = built.pool;
        if (!pool.length) {
          if (built.hitRateLimit || built.lastStatus === 429) {
            renderStateMessage(
              content,
              "Сайт временно ограничил частоту запросов (HTTP 429) — подождите 15–30 секунд и нажмите «Обновить».",
              "Уже найденные обложки сохранены в локальный словарь и откроются мгновенно."
            );
          } else {
            renderStateMessage(content, "Не удалось собрать карточки.");
          }
          return;
        }

        entry = {
          builtAt: Date.now(),
          version: BUILD_VERSION,
          mode: modeObj.id,
          complete: Boolean(built.exhausted),
          pool,
          watched: lib.watched,
          countsBySite: lib.countsBySite,
        };

        // Сохраняем пул в кеш, если набрали полный набор или не упёрлись в жёсткий 429
        if (!built.hitRateLimit || pool.length >= maxCardsNow) {
          try {
            await RubySettings.setCache(userId, site.key, entry, modeObj.id, filterFlags);
          } catch (_) {}
        }
      }

      if (progressiveBatchSlugs && progressiveBatchSlugs.size > 0) {
        let rest = (entry?.pool || []).filter(
          (m) => passesActiveMediaFilters(m) && !progressiveBatchSlugs.has(m.slug_url || m.slug)
        );
        if (SETTINGS.filterWatched && entry?.watched?.length) {
          const w = new Set(entry.watched);
          rest = rest.filter((m) => !recKeys(m, site.key).some((k) => w.has(k)));
        }
        rest = SETTINGS.variety ? shuffled(rest) : rest;
        const needed = Math.max(0, maxCardsNow - progressiveBatchSlugs.size);
        if (needed > 0 && rest.length > 0) {
          appendCards(content, rest.slice(0, needed), site, sizingTokens);
        }
      } else {
        const list = selectFromEntry(entry, site.key);
        if (!list.length) {
          renderStateMessage(content, "Всё из подборки уже в ваших списках — попробуйте режим «Редкие находки».");
          return;
        }
        renderCards(content, list, site, sizingTokens);
        content.scrollLeft = 0;
      }

      const upd = arrowUpdaters.get(content);
      if (upd) {
        requestAnimationFrame(upd);
        setTimeout(upd, 120);
      }
    } catch (err) {
      console.warn("[Akane] error:", err);
      if (!shouldAbort()) {
        const message = err?.message?.startsWith("Проверьте локальный сервер AKANE")
          ? err.message
          : "Произошла ошибка при загрузке рекомендаций.";
        renderStateMessage(content, message);
      }
    } finally {
      if (!shouldAbort()) {
        setLoadingVisuals(sec, modeObj.id, false);
      }
    }
  }

  let rebuildTimer = 0;
  function rebuildFromSettings({ forceNetwork = false } = {}) {
    if (!isHome()) return;
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(() => {
      const site = detectSite();
      if (!site) return;
      applyTheme(site);
      const sec = document.getElementById(SECTION_ID);
      if (sec && sec.dataset.rubySite === site.siteId && sec.dataset.rubyVersion === BUILD_VERSION) {
        loadIntoSection(sec, site, { forceNetwork });
      } else {
        removeSection();
        run();
      }
    }, 60);
  }

  let mounting = false;

  async function run() {
    ensureStyles();
    if (!isHome()) return;
    const site0 = detectSite();
    if (!site0) return;

    const existing0 = document.getElementById(SECTION_ID);
    if (
      existing0 &&
      existing0.dataset.rubyVersion === BUILD_VERSION &&
      existing0.dataset.rubySite === site0.siteId
    ) {
      placeFullWidth(existing0, existing0.parentElement);
      return;
    }

    if (mounting) return;
    mounting = true;
    try {
      await settingsReady;
      if (!isHome()) return;
      const site = detectSite();
      if (!site) return;

      const existing = document.getElementById(SECTION_ID);
      if (existing) {
        if (
          existing.dataset.rubyVersion !== BUILD_VERSION ||
          existing.dataset.rubySite !== site.siteId
        ) {
          existing.remove();
        } else {
          placeFullWidth(existing, existing.parentElement);
          return;
        }
      }

      const anchor = findHomeAnchor();
      if (!anchor) return;

      applyTheme(site);
      const sec = buildSectionShell(
        site,
        SETTINGS.mode || "personal",
        async (nextMode) => {
          if (nextMode === SETTINGS.mode && sec.classList.contains("is-loading")) return;
          await RubySettings.setSettings({ mode: nextMode });
        },
        async () => {
          try {
            await RubySettings.clearAllCache();
          } catch (_) {}
          loadIntoSection(sec, detectSite() || site, { forceNetwork: true });
        },
        () => {
          const tok = findToken();
          const uid = tok && userIdFromToken(tok);
          openSettings(uid || null);
        }
      );

      placeFullWidth(sec, anchor.parent);
      if (anchor.cont && anchor.cont.parentElement === anchor.parent) {
        anchor.parent.insertBefore(sec, anchor.cont);
      } else if (anchor.popular && anchor.popular.parentElement === anchor.parent) {
        anchor.parent.insertBefore(sec, anchor.popular.nextSibling);
      } else {
        anchor.parent.insertBefore(sec, anchor.parent.firstChild);
      }

      loadIntoSection(sec, site, { forceNetwork: false });
    } finally {
      mounting = false;
    }
  }

  // === SPA lifecycle ==========================================================
  const removeSection = () => {
    const s = document.getElementById(SECTION_ID);
    if (s) s.remove();
  };

  let moPending = false;
  new MutationObserver(() => {
    if (moPending) return;
    moPending = true;
    requestAnimationFrame(() => {
      moPending = false;
      if (isHome()) run();
      else removeSection();
    });
  }).observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-id", "data-route", "data-theme"],
  });

  let lastUrl = location.href;
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      activeRunId++;
      removeSection();
      if (isHome()) run();
    }
  }, 500);

  if (isHome()) run();
})();
