const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const root = path.join(__dirname, "..", "extension");
const read = file => fs.readFileSync(path.join(root, file), "utf8");

test("the unpacked extension declares local inference and ships its entry points", () => {
  const manifest = JSON.parse(read("manifest.json"));
  assert.equal(manifest.manifest_version, 3);
  assert.deepEqual(manifest.host_permissions.filter(p => p.startsWith("http://")), ["http://127.0.0.1:8002/*"]);
  for (const file of [manifest.background.service_worker, ...manifest.content_scripts[0].js]) {
    new vm.Script(read(file), { filename: file });
  }
  for (const icon of Object.values(manifest.icons)) assert.ok(fs.existsSync(path.join(root, icon)));
  assert.ok(read("content.js").includes('type: "AKANE_RECOMMEND"'));
});

test("old mode names migrate and settings stay within UI limits", () => {
  const self = {};
  vm.runInNewContext(read("settings.js"), { self });
  const normalize = self.RubySettings.clampSettings;
  assert.equal(normalize({ mode: "discover" }).mode, "franchise");
  assert.equal(normalize({ mode: "strict" }).mode, "gems");
  assert.equal(normalize({ mode: "other" }).mode, "personal");
  assert.equal(normalize({ maxCards: 100 }).maxCards, 28);
  assert.equal(normalize({ maxCards: 2 }).maxCards, 8);
  assert.equal(normalize({ refreshHours: 0.1 }).refreshHours, 0.5);
});

test("the worker uses the fixed local endpoint and sends no session headers", async () => {
  let onMessage, called;
  const chrome = { runtime: { onMessage: { addListener(f) { onMessage = f; } } } };
  const fetch = async (url, opts) => {
    called = { url, opts };
    return { ok: true, status: 200, text: async () => '{"recs":[]}' };
  };
  vm.runInNewContext(read("background.js"), { chrome, fetch, AbortController, setTimeout, clearTimeout });
  assert.equal(onMessage({ type: "OTHER" }), false);
  const body = JSON.stringify({ history: [1, 2], media_types: ["anime"] });
  const result = await new Promise(resolve => {
    onMessage({ type: "AKANE_RECOMMEND", body, headers: { Authorization: "ignored" } }, {}, resolve);
  });
  assert.equal(called.url, "http://127.0.0.1:8002/api/recommend");
  assert.equal(called.opts.method, "POST");
  assert.equal(called.opts.credentials, "omit");
  assert.equal(called.opts.redirect, "error");
  assert.equal(called.opts.headers.Authorization, undefined);
  assert.equal(called.opts.body, body);
  assert.ok(result.ok && Array.isArray(result.json.recs));
});
