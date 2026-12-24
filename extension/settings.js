/* Ruby — общий слой настроек и кеша поверх chrome.storage.local (v0.12.9).
 *
 * Полностью обратно совместим с 0.11.1 (`ruby:settings`, `ruby:cache:*`, `ruby:pulse`),
 * сохраняя пользовательские настройки `refreshHours`, `filterWatched`, `variety`, `mode`,
 * добавляя `hideUnreleased`, `hideJunk`, `maxCards` (по умолчанию 21 = 3 полных экрана по 7 карточек),
 * разделяя кеш библиотеки (`ruby:lib:*`) и постоянный словарь карточек (`ruby:media_dict_v1`).
 */
(() => {
  "use strict";

  const SETTINGS_KEY = "ruby:settings";
  const CACHE_PREFIX = "ruby:cache:";
  const LIB_CACHE_PREFIX = "ruby:lib:";
  const MEDIA_DICT_KEY = "ruby:media_dict_v1";
  const PULSE_KEY = "ruby:pulse";
  const VALID_MODES = new Set(["personal", "franchise", "gems"]);
  const LEGACY_MODE_MAP = { discover: "franchise", strict: "gems" };

  const MEDIA_DICT_TTL_MS = 14 * 24 * 3600e3; // 14 дней хранения резолвленных карточек
  const MEDIA_DICT_MAX = 1500;                // LRU-потолок записей в словаре

  const DEFAULTS = Object.freeze({
    refreshHours: 6,       // как часто пересобирать рекомендации и библиотеку (кеш TTL), часы
    filterWatched: true,   // убирать из выдачи уже просмотренное / прочитанное
    hideUnreleased: true,  // скрывать ещё не вышедшие тайтлы и анонсы
    hideJunk: true,        // убирать CM-ролики, промо, клипы и тип «Неизвестный»
    variety: true,         // тасовать пул → каждый заход набор выглядит свежим
    maxCards: 21,          // сколько карточек показывать в ленте (8..28; 21 = ровно 3 экрана по 7)
    mode: "personal",      // режим выдачи: personal | franchise | gems
  });

  function clampSettings(s) {
    const raw = s && typeof s === "object" ? s : {};
    const out = { ...DEFAULTS, ...raw };
    let h = Number(out.refreshHours);
    if (!Number.isFinite(h) || h <= 0) h = DEFAULTS.refreshHours;
    out.refreshHours = Math.min(720, Math.max(0.5, h)); // 30 мин … 30 дней
    out.filterWatched = raw.filterWatched === undefined ? DEFAULTS.filterWatched : !!raw.filterWatched;
    out.hideUnreleased = raw.hideUnreleased === undefined ? DEFAULTS.hideUnreleased : !!raw.hideUnreleased;
    out.hideJunk = raw.hideJunk === undefined ? DEFAULTS.hideJunk : !!raw.hideJunk;
    out.variety = raw.variety === undefined ? DEFAULTS.variety : !!raw.variety;
    let mc = Math.round(Number(out.maxCards));
    if (!Number.isFinite(mc) || mc <= 0) mc = DEFAULTS.maxCards;
    out.maxCards = Math.min(28, Math.max(8, mc));
    const mappedMode = LEGACY_MODE_MAP[out.mode] || out.mode;
    out.mode = VALID_MODES.has(mappedMode) ? mappedMode : DEFAULTS.mode;
    return out;
  }

  const get = (keys) => new Promise((res) => chrome.storage.local.get(keys, res));
  const set = (obj) => new Promise((res) => chrome.storage.local.set(obj, res));
  const remove = (keys) => new Promise((res) => chrome.storage.local.remove(keys, res));

  async function getSettings() {
    const o = await get(SETTINGS_KEY);
    return clampSettings(o?.[SETTINGS_KEY]);
  }
  async function setSettings(patch) {
    const next = clampSettings({ ...(await getSettings()), ...patch });
    await set({ [SETTINGS_KEY]: next });
    return next;
  }
  function onSettingsChanged(cb) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[SETTINGS_KEY]) {
        cb(clampSettings(changes[SETTINGS_KEY].newValue), clampSettings(changes[SETTINGS_KEY].oldValue));
      }
    });
  }

  // --- кеш рекомендаций: отдельный ключ на (userId, siteKey, mode, filterFlags) ---
  function filterTag(flags) {
    if (!flags || typeof flags !== "object") return "u1j1";
    const u = flags.hideUnreleased === false ? 0 : 1;
    const j = flags.hideJunk === false ? 0 : 1;
    return `u${u}j${j}`;
  }

  const cacheKey = (userId, siteKey, mode = "personal", flags = null) =>
    `${CACHE_PREFIX}${userId}:${siteKey}:${VALID_MODES.has(mode) ? mode : "personal"}:${filterTag(flags)}`;

  async function getCache(userId, siteKey, mode = "personal", flags = null) {
    const k = cacheKey(userId, siteKey, mode, flags);
    return (await get(k))?.[k] || null;
  }
  async function setCache(userId, siteKey, value, mode = "personal", flags = null) {
    return set({ [cacheKey(userId, siteKey, mode, flags)]: value });
  }

  // --- независимый кеш кросс-сайтовой библиотеки (живёт refreshHours, переиспользуется всеми режимами!) ---
  const libKey = (userId) => `${LIB_CACHE_PREFIX}${userId}`;
  async function getLibCache(userId) {
    const k = libKey(userId);
    return (await get(k))?.[k] || null;
  }
  async function setLibCache(userId, value) {
    return set({ [libKey(userId)]: value });
  }

  // --- постоянный словарь резолвленных карточек ruby:media_dict_v1 (14 дней TTL, LRU 1500) ---
  async function getMediaDict() {
    const raw = (await get(MEDIA_DICT_KEY))?.[MEDIA_DICT_KEY];
    return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  }

  async function saveMediaDict(dict) {
    if (!dict || typeof dict !== "object") return;
    const now = Date.now();
    const validEntries = [];
    for (const [k, v] of Object.entries(dict)) {
      if (!k || !v || typeof v !== "object") continue;
      const ts = Number(v.t || 0);
      const m = v.m || v;
      if (!(ts > 0) || now - ts >= MEDIA_DICT_TTL_MS) continue;
      if (!m || !(m.slug_url || m.slug)) continue;
      validEntries.push([k, { t: ts, m }]);
    }
    if (validEntries.length > MEDIA_DICT_MAX) {
      validEntries.sort((a, b) => b[1].t - a[1].t);
      validEntries.length = MEDIA_DICT_MAX;
    }
    const pruned = Object.fromEntries(validEntries);
    await set({ [MEDIA_DICT_KEY]: pruned });
    return pruned;
  }

  // Ручное «Обновить сейчас» сбрасывает пулы и списки закладок, но сохраняет словарь обложек ruby:media_dict_v1!
  async function clearAllCache() {
    const all = (await get(null)) || {};
    const keys = Object.keys(all).filter(
      (k) => k.startsWith(CACHE_PREFIX) || k.startsWith(LIB_CACHE_PREFIX)
    );
    if (keys.length) await remove(keys);
    return keys.length;
  }

  async function clearPoolCache() {
    const all = (await get(null)) || {};
    const keys = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX));
    if (keys.length) await remove(keys);
    return keys.length;
  }

  // «Пульс» — сигнал «пересобрать сейчас» между модалкой и вкладками.
  const pulse = () => set({ [PULSE_KEY]: Date.now() });
  function onPulse(cb) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[PULSE_KEY]) cb();
    });
  }

  const api = {
    SETTINGS_KEY,
    MEDIA_DICT_KEY,
    MEDIA_DICT_TTL_MS,
    MEDIA_DICT_MAX,
    DEFAULTS,
    VALID_MODES,
    getSettings,
    setSettings,
    onSettingsChanged,
    getCache,
    setCache,
    getLibCache,
    setLibCache,
    getMediaDict,
    saveMediaDict,
    clearAllCache,
    clearPoolCache,
    pulse,
    onPulse,
    clampSettings,
  };
  (typeof self !== "undefined" ? self : window).RubySettings = api;
})();
