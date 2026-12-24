// Only the local AKANE endpoint receives the recommendation request.
"use strict";
const RECS_API = "http://127.0.0.1:8002/api/recommend";

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "AKANE_RECOMMEND" || typeof msg.body !== "string") return false;
  (async () => {
    const timeoutMs = Number(msg.timeoutMs) > 0 ? Number(msg.timeoutMs) : 20000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
    try {
      const r = await fetch(RECS_API, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: msg.body ?? undefined,
        credentials: "omit",
        signal: ctrl.signal,
      });
      const text = await r.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (_) {}
      sendResponse({
        ok: r.ok,
        status: r.status,
        json,
        text: json !== null ? null : text,
      });
    } catch (e) {
      sendResponse({ ok: false, status: 0, error: String(e?.message || e) });
    } finally {
      clearTimeout(timer);
    }
  })();
  return true; // keep the message channel open for the async response
});

if (chrome.action?.onClicked) {
  chrome.action.onClicked.addListener((tab) => {
    if (tab?.id) {
      chrome.tabs.sendMessage(tab.id, { type: "OPEN_RUBY_SETTINGS" }).catch(() => {});
    }
  });
}
