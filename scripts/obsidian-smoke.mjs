#!/usr/bin/env node
// github#62, github#59

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { attach } from "./cdp.mjs";
// github#142
import { pngCaptureJs, pngCarriesGraph, pngCaptureDetail } from "./png-capture.mjs";
import { leftmostScreen, leftWindow, leftWindowArgs, placeElectronLeft } from "./screen.mjs";
import { keepFocus } from "./focus.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const argAll = (n) => argv.flatMap((a, i) => (a === "--" + n ? [argv[i + 1]] : []));
const flag = (n) => argv.includes("--" + n);

const VT = "vault-graph-view";
const PLUGIN_ID = "vault-graph";
const PORT = Number(arg("port", "9447"));
const CYCLES = Math.max(2, Number(arg("cycles", "6")) || 6);
const VG_TIMEOUT_MS = Number(arg("timeout", "240")) * 1000;
const KEEP = flag("keep");
const ONLY = argAll("only").map((s) => s.toLowerCase());
const TEMP = process.env.TEMP || tmpdir();
const WORK = join(TEMP, "vault-graph-obsidian-smoke");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ inputs -- */

// design/0012 -- the harness belongs off the user's main screen
const SCREEN = leftmostScreen();
const MAIN = leftWindow(1600, 1000);
const WIN_W = MAIN.w, WIN_H = MAIN.h;
const POPOUT = JSON.stringify({ x: SCREEN.x + 70, y: SCREEN.y + 70,
                                size: { width: Math.min(1200, SCREEN.w - 140), height: Math.min(860, SCREEN.h - 140) } });

function findObsidian() {
  const named = arg("obsidian", "");
  if (named) return named;
  const guesses = [
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Obsidian", "Obsidian.exe"),
    process.env.PROGRAMFILES && join(process.env.PROGRAMFILES, "Obsidian", "Obsidian.exe"),
    "/Applications/Obsidian.app/Contents/MacOS/Obsidian",
  ].filter(Boolean);
  for (const g of guesses) if (existsSync(g)) return g;
  throw new Error("Obsidian not found -- pass --obsidian <path>");
}

function findChrome() {
  const named = arg("chrome", "");
  if (named) return named;
  const guesses = [
    process.env.PROGRAMFILES + "\\Google\\Chrome\\Application\\chrome.exe",
    process.env["PROGRAMFILES(X86)"] + "\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA + "\\Google\\Chrome\\Application\\chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/chromium",
  ];
  for (const g of guesses) if (g && existsSync(g)) return g;
  throw new Error("Chrome not found; pass --chrome <path>");
}

function fixtureStore() {
  const g = spawnSync("git", ["-C", ROOT, "rev-parse", "--git-common-dir"], { encoding: "utf8" });
  const common = g.status === 0 ? g.stdout.trim() : "";
  const abs = common ? (/^[A-Za-z]:[\\/]|^\//.test(common) ? common : join(ROOT, common)) : join(ROOT, ".git");
  return join(dirname(abs), ".fixtures");
}

function sourceVault() {
  const explicit = arg("vault", "");
  if (explicit) return resolve(explicit);
  const want = { demo: "demo-vault-", shape: "shape-vault-", "10k": "test-vault-" }[arg("fixture", "demo")];
  if (!want) throw new Error("--fixture must be demo, shape or 10k");
  const store = fixtureStore();
  const hit = existsSync(store) ? readdirSync(store).find((d) => d.startsWith(want) && statSync(join(store, d)).isDirectory()) : null;
  if (!hit) throw new Error("no " + want + "* fixture in " + store + " -- run node scripts/smoke.mjs --only \"no console errors\" once to generate the store");
  return join(store, hit);
}

function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
    s.on("error", rej);
  });
}

function makeThrowawayVault(src) {
  for (const f of ["main.js", "manifest.json", "styles.css"]) {
    if (!existsSync(join(ROOT, f))) throw new Error(f + " is missing at the repo root -- run: node scripts/build-plugin.mjs");
  }
  const dest = join(WORK, basename(src));
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(WORK, { recursive: true });
  cpSync(src, dest, { recursive: true, filter: (p) => !/[\\/]\.obsidian[\\/](plugins|workspace\.json|workspace-mobile\.json)/.test(p) });
  const dot = join(dest, ".obsidian");
  mkdirSync(dot, { recursive: true });
  const plug = join(dot, "plugins", PLUGIN_ID);
  mkdirSync(plug, { recursive: true });
  for (const f of ["main.js", "manifest.json", "styles.css"]) cpSync(join(ROOT, f), join(plug, f));
  writeFileSync(join(dot, "community-plugins.json"), JSON.stringify([PLUGIN_ID]) + "\n");
  return dest;
}

/* ------------------------------------------------------ exporter reference -- */

async function exporterPositions(vault) {
  const scratch = mkdtempSync(join(tmpdir(), "vg-obsidian-smoke-"));
  const out = join(scratch, "vault-graph.html");
  const b = spawnSync(process.execPath, [join(ROOT, "src", "build-graph.mjs"), "--vault", vault, "--out", out], { encoding: "utf8" });
  if (b.status !== 0) throw new Error("build-graph failed: " + (b.stderr || b.stdout));
  const port = await freePort();
  const profile = mkdtempSync(join(tmpdir(), "vg-obsidian-smoke-chrome-"));
  // github#129
  const focus = await keepFocus();
  const chrome = spawn(findChrome(), [
    "--remote-debugging-port=" + port, "--user-data-dir=" + profile,
    "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-sync",
    "--disable-component-update", "--no-service-autorun", "--metrics-recording-only", "--no-pings", "--mute-audio",
    "--disable-features=Translate,TranslateUI,CalculateNativeWinOcclusion",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-background-timer-throttling",
    "--force-device-scale-factor=1", ...leftWindowArgs(1600, 1000),
    "--app=" + pathToFileURL(out).href + "?rest",
  ], { stdio: "ignore" });
  void focus.watch(chrome.pid);
  let p = null;
  try {
    for (let i = 0; i < 100 && !p; i++) {
      try { p = await attach(port, "vault-graph"); } catch { await sleep(200); }
    }
    if (!p) throw new Error("could not attach to Chrome for the exporter build");
    const deadline = Date.now() + 60000;
    for (;;) {
      const ready = await p.eval("!!(window.__vg && __vg.graph && __vg.renderer && __vg.demo && !__vg.demo.busy())").catch(() => false);
      if (ready) break;
      if (Date.now() > deadline) throw new Error("the exporter page never settled");
      await sleep(150);
    }
    const dump = await p.eval(
      "(function(){ var pos = {}, edges = 0; __vg.graph.forEachNode(function (id, a) { pos[a.path] = [a.x, a.y, a.size, a.folder, a.sub, a.deg, a.ntype, a.created]; });" +
      " edges = __vg.graph.size; var dd = __vg.debugDump ? __vg.debugDump() : {};" +
      " return { pos: pos, edges: edges, nodes: __vg.graph.order, order: window.VAULT_DATA.nodes.map(function (n) { return n.id; })," +
      " lattice: { stage: dd.screen && dd.screen.stage, pxPerRow: dd.screen && dd.screen.pxPerRow, spacing: dd.spacing, locked: dd.locked, camera: dd.camera, hidden: dd.filters && dd.filters.hiddenFolders, range: dd.filters && dd.filters.range, shown: dd.filters && dd.filters.shown } }; })()");
    return dump;
  } finally {
    try { p?.close(); } catch { }
    try { chrome.kill(); } catch { }
    if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(chrome.pid)], { stdio: "ignore" });
    await sleep(300);
    rmSync(profile, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------- Obsidian -- */

async function launchObsidian(vault, profile, fresh = true) {
  if (fresh) {
    rmSync(profile, { recursive: true, force: true });
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "obsidian.json"),
      JSON.stringify({ vaults: { "0000obsidiansmoke": { path: vault, ts: Date.now(), open: true } } }), "utf8");
  }
  const t0 = Date.now();
  // github#129
  const focus = await keepFocus();
  const child = spawn(findObsidian(), ["--remote-debugging-port=" + PORT, "--user-data-dir=" + profile], { stdio: "ignore" });
  void focus.watch(child.pid);
  for (let i = 0; i < 120; i++) {
    await sleep(500);
    let c = null;
    try { c = await attach(PORT, "app://obsidian.md"); } catch { continue; }
    try {
      if (await c.eval("typeof app !== 'undefined' && !!app.workspace")) return { child, cdp: c, spawnedAt: t0, attachedAfterMs: Date.now() - t0 };
    } catch { }
    try { c.close(); } catch { }
  }
  try { child.kill(); } catch { }
  throw new Error("Obsidian never exposed its app on port " + PORT);
}

function killObsidian(child) {
  try { child.kill(); } catch { }
  if (process.platform === "win32") spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
}

/* --------------------------------------------------------------- checks -- */

const results = [];
const selected = (name) => !ONLY.length || ONLY.some((q) => name.toLowerCase().includes(q));
function report(ok, name, detail) {
  results.push({ ok, name, detail });
  console.log("  " + (ok ? "ok  " : "FAIL") + " " + name + (detail ? "   (" + detail + ")" : ""));
}

const VIEW = "(function(){ var ls = app.workspace.getLeavesOfType(" + JSON.stringify(VT) + "); return ls[0] && ls[0].view; })()";

function evalIn(c) {
  return async (expr) => c.eval(expr);
}

async function waitFor(c, expr, ms, label) {
  const deadline = Date.now() + ms;
  for (;;) {
    let v = null;
    try { v = await c.eval(expr); } catch { v = null; }
    if (v) return v;
    if (Date.now() > deadline) throw new Error(label + " did not happen within " + ms + " ms");
    await sleep(120);
  }
}

const READY = "(function(){ var v = " + VIEW + "; if (!v || !v.handle || !v.handle.api) return null;" +
              " var api = v.handle.api; if (!api.graph || !api.renderer) return null;" +
              " var d = api.debugDump ? api.debugDump() : null;" +
              " var busy = v.contentEl.querySelector('#vg-busy'); if (busy && !busy.hidden) return null;" +
              " if (!d || !d.filters || d.filters.timelineUntil !== null) return null;" +
              " if (d.filters.shown !== api.graph.order) return null;" +
              " if (d.spacing && (d.spacing.rowsOuter % 1 !== 0 || d.spacing.rowsInner % 1 !== 0)) return null;" +
              " var sum = 0; api.graph.forEachNode(function (id, a) { sum += a.x + a.y; });" +
              " if (window.__vgSmokePos !== sum) { window.__vgSmokePos = sum; return null; }" +
              " return { order: api.graph.order, size: api.graph.size, canvases: v.contentEl.querySelectorAll('#vg-graph canvas').length, mountMs: v.mountMs, build: v.lastData && v.lastData._spike, stage: d.screen && d.screen.stage }; })()";

async function camSettle(c, ms = 5000) {
  const deadline = Date.now() + ms;
  let prev = null, same = 0;
  for (;;) {
    const k = await c.eval("(function(){ var v = " + VIEW + "; if (!v || !v.handle || !v.handle.api) return ''; var s = v.handle.api.renderer.getCamera().getState(); return [s.x, s.y, s.ratio].join('|'); })()").catch(() => "");
    if (k === prev) { if (++same >= 3) return; } else { same = 0; }
    prev = k;
    if (Date.now() > deadline) return;
    await sleep(150);
  }
}

async function openGraph(c) {
  const t0 = Date.now();
  await c.eval("window.__vgSmokePos = null; app.commands.executeCommandById('" + PLUGIN_ID + ":open'); void 0");
  const vgAt = await waitFor(c, "(function(){ var v = " + VIEW + "; return v && v.handle && v.handle.api && v.handle.api.graph ? Date.now() : null; })()", VG_TIMEOUT_MS, "__vg");
  const ready = await waitFor(c, READY, VG_TIMEOUT_MS, "the intro");
  const msToRest = Date.now() - t0;
  await camSettle(c);
  return { msToVg: vgAt - t0, msToRest, ...ready };
}

async function closeGraph(c) {
  await c.eval("(function(){ app.workspace.getLeavesOfType(" + JSON.stringify(VT) + ").forEach(function (l) { l.detach(); }); })(); void 0");
  await sleep(300);
}

async function counters(c) {
  await c.send("HeapProfiler.collectGarbage").catch(() => {});
  await sleep(300);
  await c.send("HeapProfiler.collectGarbage").catch(() => {});
  const heap = await c.send("Runtime.getHeapUsage");
  const dom = await c.send("Memory.getDOMCounters");
  const r = await c.send("Runtime.evaluate", {
    expression: "(function(){ var l = getEventListeners(document), w = getEventListeners(window);" +
                " return { move: (l.mousemove || []).length, vis: (l.visibilitychange || []).length, resize: (w.resize || []).length }; })()",
    returnByValue: true, includeCommandLineAPI: true });
  const ls = r.result?.value || { move: -1, vis: -1, resize: -1 };
  return { heapMB: +(heap.usedSize / 1048576).toFixed(1), nodes: dom.nodes, listeners: dom.jsEventListeners, ...ls };
}

const stageBox = (c) => c.eval("(function(){ var v = " + VIEW + "; var r = v.contentEl.querySelector('#vg-graph').getBoundingClientRect();" +
                               " return { left: r.left, top: r.top, w: r.width, h: r.height }; })()");

async function noteAt(c, id) {
  return c.eval("(function(){ var v = " + VIEW + ", api = v.handle.api; var a = api.graph.getNodeAttributes(" + JSON.stringify(id) + ");" +
                " var o = v.contentEl.querySelector('#vg-graph').getBoundingClientRect(); var p = api.renderer.graphToViewport({ x: a.x, y: a.y });" +
                " return { x: p.x + o.left, y: p.y + o.top, label: a.label }; })()");
}

const TOP_NOTE = "(function(){ var api = " + VIEW + ".handle.api, best = null, bd = -1; api.graph.forEachNode(function (id) {" +
                 " var d = api.graph.degree(id); if (d > bd || (d === bd && id < best)) { bd = d; best = id; } }); return best; })()";

async function mouse(c, type, x, y, extra = {}) {
  await c.send("Input.dispatchMouseEvent", { type, x, y, ...extra });
}

/* ------------------------------------------------------------------ run -- */

const src = sourceVault();
const obsidianExe = findObsidian();
console.log("obsidian-smoke: " + obsidianExe);
console.log("fixture: " + src);
const vault = makeThrowawayVault(src);
console.log("throwaway vault: " + vault + " (plugin " + JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8")).version + " installed)");

let expo = null;
if (selected("positions match the exporter")) {
  console.log("building the exporter page and reading its resting layout in Chrome ...");
  expo = await exporterPositions(vault);
  console.log("  exporter: " + expo.nodes + " notes, " + expo.edges + " links");
}

const profile = join(WORK, "profile");
console.log("launching a separate Obsidian on port " + PORT + " ...");
let ob = await launchObsidian(vault, profile);
let c = ob.cdp;
let E = evalIn(c);
const errorsBefore = () => c.errors.length;
const errorsSince = (n) => c.errors.slice(n).map((e) => e.kind + ": " + String(e.text).split("\n")[0]);

try {
  await E("(function(){ window.__vgSmoke = { attachedAt: performance.now(), resolvedAt: null, layoutReadyAt: null, files: 0 };" +
          " app.metadataCache.on('resolved', function () { if (window.__vgSmoke.resolvedAt === null) window.__vgSmoke.resolvedAt = performance.now(); });" +
          " app.workspace.onLayoutReady(function () { window.__vgSmoke.layoutReadyAt = performance.now(); }); })(); void 0");

  const shapeWindow = async () => {
    await placeElectronLeft(E, WIN_W, WIN_H);
    await E("new Promise(function (r) { app.workspace.onLayoutReady(function () { try { app.workspace.leftSplit.collapse(); app.workspace.rightSplit.collapse(); } catch (e) { } r(true); }); })");
    await sleep(500);
    return E("window.outerWidth + 'x' + window.outerHeight + ' at ' + window.screenX + ',' + window.screenY");
  };
  console.log("  window " + await shapeWindow() +
              " (leftmost screen " + SCREEN.w + "x" + SCREEN.h + " at " + SCREEN.x + "," + SCREEN.y + ")");
  const tEnable = Date.now();
  const already = await E("!!app.plugins.getPlugin('" + PLUGIN_ID + "')");
  if (!already) {
    await E("(async function(){ await app.plugins.setEnable(true); return true; })()");
    await sleep(1500);
    const afterRestricted = await E("!!app.plugins.getPlugin('" + PLUGIN_ID + "')");
    if (!afterRestricted) await E("(async function(){ await app.plugins.enablePluginAndSave('" + PLUGIN_ID + "'); return true; })()");
  }
  const loaded = await waitFor(c, "!!app.plugins.getPlugin('" + PLUGIN_ID + "')", 30000, "the plugin load");
  const msPluginLoad = Date.now() - tEnable;

  const cacheDeadline = Date.now() + VG_TIMEOUT_MS;
  const STABLE_MS = 2500;
  let cache = null, lastKey = "", stableSince = Date.now();
  const tCache0 = Date.now();
  for (;;) {
    cache = await E("(function(){ var r = app.metadataCache.resolvedLinks || {}; var n = Object.keys(r).length, links = 0;" +
                    " for (var k in r) for (var d in r[k]) links += r[k][d];" +
                    " return { files: app.vault.getMarkdownFiles().length, sources: n, links: links, resolvedAt: window.__vgSmoke.resolvedAt, initialized: app.metadataCache.initialized }; })()");
    const key = cache.files + "/" + cache.sources + "/" + cache.links;
    if (key !== lastKey) { lastKey = key; stableSince = Date.now(); }
    if (cache.resolvedAt !== null && Date.now() - stableSince >= STABLE_MS) break;
    if (Date.now() > cacheDeadline) break;
    await sleep(250);
  }
  const msCacheReady = Date.now() - tCache0 - STABLE_MS;
  const files = cache.files;
  const cacheDetail = files + " notes; resolvedLinks from " + cache.sources + " sources, " + cache.links + " links; the cache stopped growing " +
                      Math.max(0, msCacheReady) + " ms after the plugin was enabled (held " + STABLE_MS + " ms); attach " + ob.attachedAfterMs + " ms after spawn; plugin " + (already ? "already enabled by community-plugins.json" : "enabled now") + ", loaded in " + msPluginLoad + " ms";
  if (selected("plugin loads")) report(loaded === true, "the plugin loads and the metadata cache resolves", cacheDetail);

  if (selected("no console errors") || selected("load time")) {
    const n0 = errorsBefore();
    const open = await openGraph(c);
    const errs = errorsSince(n0);
    const b = open.build || {};
    const line = "open -> __vg " + open.msToVg + " ms (build " + b.msTotal + " ms: index " + b.msIndex + ", edges " + b.msEdges + ", words " + b.msWords + (b.msWordsBackground !== undefined ? " (+" + b.msWordsBackground + " in the background)" : "") +
                 "; mount " + open.mountMs + " ms), -> intro landed and the disc at rest " + open.msToRest + " ms; " + open.order + " notes, " + open.size + " links, " + open.canvases + " canvases, stage " + open.stage;
    if (selected("no console errors")) report(errs.length === 0, "the view opens with no console errors", errs.length ? errs.slice(0, 3).join(" | ") : "0 errors; " + line);
    if (selected("load time")) report(open.msToRest > 0, "load time breakdown (informational)", line);
  } else {
    await openGraph(c);
  }

  if (selected("positions match the exporter")) {
    const here = await E("(function(){ var v = " + VIEW + ", api = v.handle.api, pos = {}; api.graph.forEachNode(function (id, a) { pos[a.path] = [a.x, a.y, a.size, a.folder, a.sub, a.deg, a.ntype, a.created]; });" +
                         " var dd = api.debugDump ? api.debugDump() : {};" +
                         " return { pos: pos, edges: api.graph.size, nodes: api.graph.order, order: v.lastData.nodes.map(function (n) { return n.id; })," +
                         " lattice: { stage: dd.screen && dd.screen.stage, pxPerRow: dd.screen && dd.screen.pxPerRow, spacing: dd.spacing, locked: dd.locked, camera: dd.camera, hidden: dd.filters && dd.filters.hiddenFolders, range: dd.filters && dd.filters.range, shown: dd.filters && dd.filters.shown } }; })()");
    console.log("         exporter lattice " + JSON.stringify(expo.lattice));
    console.log("         obsidian lattice " + JSON.stringify(here.lattice));
    let orderDiff = 0, firstOrder = "";
    for (let i = 0; i < Math.max(expo.order.length, here.order.length); i++) {
      if (expo.order[i] !== here.order[i]) { orderDiff++; if (!firstOrder) firstOrder = "#" + i + " exporter " + expo.order[i] + " vs cache " + here.order[i]; }
    }
    let maxD = 0, maxSize = 0, missing = 0, extra = 0, attrDiff = 0, moved = 0, worst = null;
    const examples = [];
    for (const path of Object.keys(expo.pos)) {
      const a = expo.pos[path], b = here.pos[path];
      if (!b) { missing++; continue; }
      const d = Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
      if (d > 1e-6) moved++;
      if (d > maxD) { maxD = d; worst = path; }
      maxSize = Math.max(maxSize, Math.abs(a[2] - b[2]));
      if (a[3] !== b[3] || a[4] !== b[4] || a[5] !== b[5] || a[6] !== b[6] || a[7] !== b[7]) {
        attrDiff++;
        if (examples.length < 3) examples.push(path + ": exporter " + JSON.stringify(a.slice(3)) + " cache " + JSON.stringify(b.slice(3)));
      }
    }
    for (const path of Object.keys(here.pos)) if (!expo.pos[path]) extra++;
    const sameData = missing === 0 && extra === 0 && expo.edges === here.edges && attrDiff === 0;
    report(sameData && maxD <= 1e-6 && maxSize <= 1e-6, "layout positions match the exporter build of the same vault",
      here.nodes + " notes (" + missing + " missing here, " + extra + " extra), links " + expo.edges + " exporter vs " + here.edges + " cache; " +
      moved + " moved, max |d| " + maxD.toExponential(2) + " units" + (worst && maxD > 1e-6 ? " (worst " + worst + ")" : "") + ", size max |d| " + maxSize.toExponential(2) +
      "; folder/sub/deg/type/created differ on " + attrDiff + (examples.length ? " -- " + examples.join("; ") : "") +
      "; data order differs at " + orderDiff + " of " + expo.order.length + " slots" + (firstOrder ? " (first " + firstOrder + ")" : ""));
  }

  await E("(function(){ var l = app.workspace.getLeavesOfType(" + JSON.stringify(VT) + ")[0]; if (l) app.workspace.setActiveLeaf(l, { focus: true }); })(); void 0");
  await sleep(300);
  {
    const box = await stageBox(c);
    const cx = box.left + 8, cy = box.top + box.h - 8;
    await mouse(c, "mouseMoved", cx, cy, { buttons: 0 });
    await mouse(c, "mousePressed", cx, cy, { button: "left", clickCount: 1, buttons: 1 });
    await mouse(c, "mouseReleased", cx, cy, { button: "left", clickCount: 1, buttons: 0 });
    await sleep(400);
    await camSettle(c);
  }
  const id = await E(TOP_NOTE);
  if (selected("hover")) {
    const at = await noteAt(c, id);
    await mouse(c, "mouseMoved", at.x, at.y, { buttons: 0 });
    await sleep(600);
    const on = await E("(function(){ var v = " + VIEW + "; var t = v.contentEl.querySelector('#vg-tip'); return { shown: !!t && !t.hidden, text: t ? (t.textContent || '').slice(0, 60) : '' }; })()");
    await mouse(c, "mouseMoved", 3, 3, { buttons: 0 });
    await sleep(500);
    const off = await E("(function(){ var v = " + VIEW + "; var t = v.contentEl.querySelector('#vg-tip'); return !!t && !t.hidden; })()");
    report(on.shown && on.text.includes(at.label) && !off, "hover shows the note's tip and lifts when the pointer leaves",
      "tip on hover: " + on.shown + " (" + JSON.stringify(on.text) + "), aimed at " + JSON.stringify(at.label) + " @ " + Math.round(at.x) + "," + Math.round(at.y) + "; tip after leaving: " + off);
  }

  if (selected("click")) {
    const at = await noteAt(c, id);
    await E("(function(){ var R = " + VIEW + ".handle.api.renderer; window.__vgSmokeEv = []; ['downNode','upNode','clickNode','clickStage','doubleClickNode','downStage'].forEach(function (k) {" +
            " R.on(k, function (e) { window.__vgSmokeEv.push(k + (e && e.node ? ':' + e.node : '')); }); }); })(); void 0");
    await mouse(c, "mouseMoved", at.x, at.y, { buttons: 0 });
    await sleep(150);
    await mouse(c, "mousePressed", at.x, at.y, { button: "left", clickCount: 1, buttons: 1 });
    await mouse(c, "mouseReleased", at.x, at.y, { button: "left", clickCount: 1, buttons: 0 });
    await sleep(600);
    const fired = await E("(window.__vgSmokeEv || []).join(' ')");
    const now = await noteAt(c, id);
    const drift = Math.hypot(now.x - at.x, now.y - at.y);
    const card = await E("(function(){ var v = " + VIEW + "; var d = v.contentEl.querySelector('#vg-detail'); return { open: !!d && !d.hidden, text: d ? (d.textContent || '').slice(0, 80) : '' }; })()");
    await E("(function(){ var v = " + VIEW + "; var x = v.contentEl.querySelector('#vg-detail .x'); if (x) x.click(); })(); void 0");
    await mouse(c, "mouseMoved", 3, 3, { buttons: 0 });
    await sleep(300);
    const closed = await E("(function(){ var v = " + VIEW + "; var d = v.contentEl.querySelector('#vg-detail'); return !d || d.hidden; })()");
    report(card.open && card.text.includes(at.label) && closed, "click opens the note's card, its close button closes it",
      "card open " + card.open + " naming " + JSON.stringify(at.label) + ": " + card.text.includes(at.label) + "; closed after x: " + closed + "; renderer events: " + (fired || "none") + "; target drifted " + drift.toFixed(2) + " px between aim and read-back");
  }

  if (selected("right-click")) {
    const before = await E("(" + VIEW + ").plugin.settings.pinned.slice()");
    await E("(function(){ var v = " + VIEW + "; window.__vgSmokeRc = { menu: 0, node: 0 };" +
            " v.contentEl.querySelector('#vg-graph').addEventListener('contextmenu', function () { window.__vgSmokeRc.menu++; }, true);" +
            " v.handle.api.renderer.on('rightClickNode', function () { window.__vgSmokeRc.node++; }); })(); void 0");
    const rightClick = async () => {
      const a = await noteAt(c, id);
      await mouse(c, "mouseMoved", a.x, a.y, { buttons: 0 });
      await sleep(150);
      await mouse(c, "mousePressed", a.x, a.y, { button: "right", clickCount: 1, buttons: 2 });
      await mouse(c, "mouseReleased", a.x, a.y, { button: "right", clickCount: 1, buttons: 0 });
      await mouse(c, "mouseMoved", 3, 3, { buttons: 0 });
      await waitFor(c, READY, 30000, "the pin cascade");
      return a;
    };
    const at = await rightClick();
    const pinned = await E("(" + VIEW + ").plugin.settings.pinned.slice()");
    // github#143 -- the setting holds the note's PATH now, never its runtime id
    const path = await E(VIEW + ".handle.api.graph.getNodeAttribute(" + JSON.stringify(id) + ", 'path')");
    const at2 = await noteAt(c, id);
    await rightClick();
    const after = await E("(" + VIEW + ").plugin.settings.pinned.slice()");
    const rc = await E("window.__vgSmokeRc");
    const instances = await E("(function(){ var v = " + VIEW + "; return v.plugin === app.plugins.getPlugin('" + PLUGIN_ID + "') ? 'one plugin instance' : 'TWO plugin instances (the view belongs to an earlier load)'; })()");
    const moved = Math.hypot(at2.x - at.x, at2.y - at.y);
    report(pinned.includes(path) && !pinned.includes(id) && after.indexOf(path) < 0 && pinned.length === after.length + 1,
      "right-click pins the note into the hub and persists it by path, a second right-click releases it",
      "stored " + JSON.stringify(before) + " -> " + JSON.stringify(pinned) + " (" + (pinned.includes(path) ? "holds " + path : "does NOT hold " + path) + ", runtime id " + id + (pinned.includes(id) ? " ALSO STORED" : " not stored") + ") -> " + JSON.stringify(after) + "; the note moved " + Math.round(moved) + " px into the hub; " +
      rc.menu + " contextmenu events, " + rc.node + " rightClickNode events over two right-clicks; " + instances);
  }

  // github#209
  if (selected("linked to pins")) {
    const n0 = errorsBefore();
    const probe = "03 - Resources/Zz Pin Link Probe.md";
    const SHOWN = "(function(){ var api = " + VIEW + ".handle.api, n = 0; api.graph.forEachNode(function (id) {" +
                  " var d = api.renderer.getNodeDisplayData(id); if (d && !d.hidden) n++; }); return n; })()";
    const UI = "(function(){ var b = " + VIEW + ".contentEl.querySelector('#vg-pinlinks');" +
               " return b ? { pressed: b.getAttribute('aria-pressed'), disabled: b.disabled } : null; })()";
    const CLICK = "(function(){ var b = " + VIEW + ".contentEl.querySelector('#vg-pinlinks'); if (b) b.click(); })(); void 0";
    const STILL = "(function(){ var api = " + VIEW + ".handle.api, s = 0; api.graph.forEachNode(function (id, a) {" +
                  " var d = api.renderer.getNodeDisplayData(id); s += a.x + a.y + (d && !d.hidden ? d.size : 0); }); return s; })()";
    const still = async () => {
      let prev = null, same = 0;
      for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
        const s = await E(STILL).catch(() => null);
        if (s !== null && s === prev) { if (++same >= 4) return; } else same = 0;
        prev = s;
        await sleep(150);
      }
    };
    const rightClick = async () => {
      const a = await noteAt(c, id);
      await mouse(c, "mouseMoved", a.x, a.y, { buttons: 0 });
      await sleep(150);
      await mouse(c, "mousePressed", a.x, a.y, { button: "right", clickCount: 1, buttons: 2 });
      await mouse(c, "mouseReleased", a.x, a.y, { button: "right", clickCount: 1, buttons: 0 });
      await mouse(c, "mouseMoved", 3, 3, { buttons: 0 });
      await still();
    };
    const idle = await E(UI);
    const all = await E(SHOWN);
    await rightClick();
    const armed = await E(UI);
    await E(CLICK);
    await still();
    const on = await E(SHOWN), onUi = await E(UI);
    const target = await E(VIEW + ".handle.api.graph.getNodeAttribute(" + JSON.stringify(id) + ", 'path').replace(/\\.md$/, '')");
    const order0 = await E(VIEW + ".handle.api.graph.order");
    await E("(function(){ return app.vault.create(" + JSON.stringify(probe) +
      ", '---\\ncreated: 2026-09-09\\n---\\n# Zz Pin Link Probe\\n\\nSee [[' + " + JSON.stringify(target) + " + ']].\\n')" +
      ".then(function(){ return 1; }, function(e){ return 'ERR ' + e.message; }); })()");
    for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
      const o = await E(VIEW + ".handle.api.graph.order").catch(() => order0);
      if (o === order0 + 1) break;
      await sleep(150);
    }
    await still();
    const grown = await E(SHOWN), liveUi = await E(UI), order1 = await E(VIEW + ".handle.api.graph.order");
    await E("(function(){ var f = app.vault.getAbstractFileByPath(" + JSON.stringify(probe) + ");" +
      " return f ? app.vault.delete(f).then(function(){ return 1; }, function(){ return 0; }) : 0; })()");
    for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
      if ((await E(VIEW + ".handle.api.graph.order").catch(() => order1)) === order0) break;
      await sleep(150);
    }
    await still();
    await E(CLICK);
    await still();
    const off = await E(SHOWN), offUi = await E(UI);
    await rightClick();
    const unpinned = await E(UI), back = await E(SHOWN);
    const errs = errorsSince(n0);
    report(!!idle && idle.disabled && !!armed && !armed.disabled && on < all && onUi.pressed === "true" &&
           order1 === order0 + 1 && grown === on + 1 && liveUi.pressed === "true" &&
           off === all && offUi.pressed === "false" && unpinned.disabled && back === all && errs.length === 0,
      "Linked to pins narrows the plugin view to the pin and its links, and a note linking in arrives through Follow the vault",
      "toggle " + JSON.stringify(idle) + " with nothing pinned; " + all + " drawn -> right-click pin, toggle " + JSON.stringify(armed) +
      " -> on: " + on + " drawn, " + JSON.stringify(onUi) + " -> a note linking to it written: " + order0 + " -> " + order1 +
      " notes, " + grown + " drawn, toggle " + JSON.stringify(liveUi) + " -> deleted, off: " + off + " drawn -> unpinned: " +
      back + " drawn, toggle " + JSON.stringify(unpinned) + "; " + errs.length + " errors");
  }

  if (selected("double-click")) {
    const box = await stageBox(c);
    const fitRatio = await E(VIEW + ".handle.api.renderer.getCamera().getState().ratio");
    await E(VIEW + ".handle.api.renderer.getCamera().setState({ x: 0.5, y: 0.5, ratio: " + (fitRatio * 0.4) + ", angle: 0 }); void 0");
    await sleep(400);
    const zoomed = await E(VIEW + ".handle.api.renderer.getCamera().getState().ratio");
    const cx = box.left + box.w * 0.5, cy = box.top + 40;
    await mouse(c, "mouseMoved", cx, cy, { buttons: 0 });
    for (const n of [1, 2]) {
      await mouse(c, "mousePressed", cx, cy, { button: "left", clickCount: n, buttons: 1 });
      await mouse(c, "mouseReleased", cx, cy, { button: "left", clickCount: n, buttons: 0 });
      await sleep(80);
    }
    await sleep(1500);
    const back = await E(VIEW + ".handle.api.renderer.getCamera().getState().ratio");
    report(Math.abs(zoomed - fitRatio * 0.4) < 1e-6 && Math.abs(back - fitRatio) < 0.02 * fitRatio, "double-clicking the stage fits the camera back",
      "fit ratio " + fitRatio.toFixed(4) + " -> zoomed " + zoomed.toFixed(4) + " -> after double-click " + back.toFixed(4));
  }

  // github#72, design/0014
  if (selected("live")) {
    const n0 = errorsBefore();
    const probe = "03 - Resources/Zz Live Refresh Probe.md";
    // design/0014
    const POS = "(function(){ var v = " + VIEW + "; if (!v || !v.handle || !v.handle.api) return null;" +
      " var api = v.handle.api, sum = 0; api.graph.forEachNode(function (id, a) { sum += a.x * 0.7 + a.y * 1.3; });" +
      " return { sum: Math.round(sum * 1000) / 1000, order: api.graph.order, live: v.lastLive || null," +
      " vis: v.liveVisible(), leafHidden: !!(v.leaf && v.leaf.containerEl && v.leaf.containerEl.offsetParent === null)," +
      " same: v.handle === window.__vgLive.h }; })()";

    const before = await E("(function(){ var v = " + VIEW + "; window.__vgLive = { h: v.handle, api: v.handle.api };" +
      " return { order: v.handle.api.graph.order, ratio: v.handle.api.renderer.getCamera().getState().ratio," +
      " groups: v.handle.api.groupOrder().length }; })()");
    const base = await E(POS);

    // design/0014
    await E("(function(){ var f = app.vault.getMarkdownFiles()[0];" +
      " return app.workspace.getLeaf('tab').openFile(f).then(function(){ return 1; }); })()");
    await sleep(600);
    const hidden = await E("(function(){ var ls = app.workspace.getLeavesOfType(" + JSON.stringify(VT) + ");" +
      " var el = ls[0] && ls[0].containerEl; return !!el && el.offsetParent === null; })()");

    const t0 = Date.now();
    await E("(function(){ return app.vault.create(" + JSON.stringify(probe) +
      ", '---\\ncreated: 2026-09-09\\n---\\n# Zz Live Refresh Probe\\n\\nWritten while the graph was hidden.\\n')" +
      ".then(function(){ return 1; }, function(e){ return 'ERR ' + e.message; }); })()");

    let movesHidden = 0, orderAtMs = null, prev = base.sum, order = before.order, live = null;
    let visWhileHidden = 0, leafHiddenSamples = 0, samples = 0;
    for (const deadline = Date.now() + 9000; Date.now() < deadline;) {
      const st = await E(POS).catch(() => null);
      if (st) {
        if (st.sum !== prev) { movesHidden++; prev = st.sum; }
        if (st.vis) visWhileHidden++;
        if (st.leafHidden) leafHiddenSamples++;
        if (st.live) live = st.live;
        if (st.order !== order) { order = st.order; if (orderAtMs === null) orderAtMs = Date.now() - t0; }
      }
      samples++;
      await sleep(100);
    }

    await E("(function(){ var ls = app.workspace.getLeavesOfType(" + JSON.stringify(VT) + ");" +
      " if (ls[0]) app.workspace.revealLeaf(ls[0]); void 0; })()");
    let movesBack = 0;
    await sleep(300);
    const wake = await E("(function(){ var v = " + VIEW + ";" +
      " return { deferred: !!v.liveDeferred, visible: v.liveVisible(), timer: v.liveTimer !== null," +
      " dirty: v.dirtyPaths ? v.dirtyPaths.size : -1, building: !!v.liveBuilding, wakes: v.wakeCount || 0," +
      " offsetParent: !!(v.containerEl && v.containerEl.offsetParent) }; })()");
    const shown = await E(POS);
    prev = shown.sum;
    for (const deadline = Date.now() + 4000; Date.now() < deadline;) {
      const st = await E(POS).catch(() => null);
      if (st && st.sum !== prev) { movesBack++; prev = st.sum; }
      await sleep(100);
    }

    const after = await E("(function(){ var v = " + VIEW + "; var api = v.handle.api; var found = null;" +
      " api.graph.forEachNode(function (id, a) { if (a.path === " + JSON.stringify(probe) + ") found = id; });" +
      " return { order: api.graph.order, same: v.handle === window.__vgLive.h, sameApi: api === window.__vgLive.api," +
      " ratio: api.renderer.getCamera().getState().ratio, groups: api.groupOrder().length," +
      " live: v.lastLive || null, probe: found }; })()");

    // design/0014
    await E("(function(){ var f = app.vault.getAbstractFileByPath(" + JSON.stringify(probe) + ");" +
      " return f ? app.vault.delete(f).then(function(){ return 1; }, function(){ return 0; }) : 0; })()");
    await sleep(3000);
    const cleaned = await E("(function(){ var v = " + VIEW + "; return v.handle.api.graph.order; })()");
    const errs = errorsSince(n0);

    const L = after.live || live;
    const grew = after.order === before.order + 1;
    const noRemount = after.same === true && after.sameApi === true;
    const cascaded = !!(L && L.cascaded === true && L.added === 1);
    // design/0014
    const heldWhileHidden = movesHidden === 0 && orderAtMs === null;
    const kept = Math.abs(after.ratio - before.ratio) < 1e-6 && after.groups === before.groups;
    report(grew && noRemount && cascaded && heldWhileHidden && movesBack > 1 && kept && errs.length === 0,
      "a note written while the graph is hidden waits, then animates when it is looked at",
      "hidden while writing: " + (hidden ? "yes" : "NO -- the leaf stayed visible") +
      "; " + before.order + " -> " + after.order + " notes" +
      (orderAtMs !== null ? " -- but it arrived " + orderAtMs + " ms after the write, WHILE HIDDEN"
                          : " -- held back until the leaf was looked at") +
      "; applyData " + (L ? JSON.stringify(L) : "never reported") +
      "; the disc moved on " + movesHidden + " sample(s) while hidden (must be 0) and " +
        movesBack + " after switching back" +
      "; mount " + (noRemount ? "kept" : "REPLACED") +
      ", camera " + (Math.abs(after.ratio - before.ratio) < 1e-6 ? "unmoved" : "moved") +
      ", groups " + before.groups + " -> " + after.groups +
      "; while hidden: liveVisible() true on " + visWhileHidden + "/" + samples +
        " samples, leaf.containerEl hidden on " + leafHiddenSamples + "/" + samples +
      "; on reveal " + JSON.stringify(wake) +
      "; probe note " + (after.probe ? "in the graph as " + after.probe : "MISSING") +
      "; deleted again -> " + cleaned + " notes; " + errs.length + " errors");
  }

  if (selected("close and reopen")) {
    const rows = [];
    const load = await counters(c);
    console.log("         load      heap " + load.heapMB + " MB  nodes " + load.nodes + "  listeners " + load.listeners + "  document mousemove " + load.move + " visibilitychange " + load.vis + "  window resize " + load.resize);
    let msOpen = [];
    for (let i = 1; i <= CYCLES; i++) {
      await closeGraph(c);
      const open = await openGraph(c);
      msOpen.push(open.msToRest);
      const k = await counters(c);
      rows.push(k);
      console.log("         cycle " + i + "   heap " + k.heapMB + " MB  nodes " + k.nodes + "  listeners " + k.listeners + "  document mousemove " + k.move + " visibilitychange " + k.vis + "  window resize " + k.resize + "  (reopen " + open.msToRest + " ms)");
    }
    const first = rows[0], last = rows[rows.length - 1];
    const per = (a, b) => (b - a) / (rows.length - 1);
    const problems = [];
    if (last.nodes > first.nodes + 5) problems.push("DOM nodes " + first.nodes + " -> " + last.nodes);
    if (last.listeners > first.listeners + 2) problems.push("listeners " + first.listeners + " -> " + last.listeners);
    if (last.move !== first.move) problems.push("document mousemove " + first.move + " -> " + last.move);
    if (last.vis !== first.vis) problems.push("document visibilitychange " + first.vis + " -> " + last.vis);
    if (last.resize !== first.resize) problems.push("window resize " + first.resize + " -> " + last.resize);
    const heapPer = per(first.heapMB, last.heapMB);
    if (heapPer > 1.5) problems.push("post-GC heap +" + heapPer.toFixed(2) + " MB/cycle");
    report(problems.length === 0, "closing and reopening the view " + CYCLES + " times grows no listeners, DOM or heap",
      problems.length ? problems.join("; ") : "cycle 1 -> " + CYCLES + ": heap " + first.heapMB + " -> " + last.heapMB + " MB (" + heapPer.toFixed(2) + " MB/cycle), nodes " + first.nodes + " -> " + last.nodes +
      ", listeners " + first.listeners + " -> " + last.listeners + ", document mousemove " + first.move + "/" + last.move + ", reopen " + Math.min(...msOpen) + "-" + Math.max(...msOpen) + " ms");
  }

  if (selected("since last open")) {
    // github#70, decisions/0009
    const read = "(async function(){ var raw = await app.vault.adapter.read(app.vault.configDir +" +
                 " '/plugins/" + PLUGIN_ID + "/data.json'); return JSON.parse(raw).lastSeen || null; })()";
    const chips = "(function(){ var box = " + VIEW + ".contentEl.querySelector('#vg-recent');" +
                  " return box ? Array.prototype.map.call(box.querySelectorAll('button[data-kind]')," +
                  " function(b){ return b.getAttribute('data-kind'); }).join(',') : 'NO ROW'; })()";
    const before = await E(read);
    const dep0 = await E(VIEW + ".lastSeenPrev || null");
    const kinds0 = await E(chips);
    await closeGraph(c);
    const atClose = await E(read);
    await openGraph(c);
    const dep1 = await E(VIEW + ".lastSeenPrev || null");
    const kinds1 = await E(chips);
    const atOpen = await E(read);
    // github#70
    await E("(function(){ var b = " + VIEW + ".contentEl.querySelector('#vg-refresh'); if (b) b.click(); })(); void 0");
    await sleep(1500);
    const dep2 = await E(VIEW + ".lastSeenPrev || null");
    const ok = typeof atClose === "number" && typeof atOpen === "number" &&
               atOpen >= atClose && dep1 === atClose && dep2 === dep1 &&
               kinds1.split(",").indexOf("open") >= 0;
    report(ok, "the view stamps lastSeen at open and at close, and hands the page the previous stamp",
      "data.json lastSeen " + before + " -> " + atClose + " (close) -> " + atOpen + " (reopen); " +
      "the page was handed " + dep0 + ", then " + dep1 +
      (dep1 === atClose ? " = the stamp from the close" : "  <- NOT the previous stamp") +
      ", and " + dep2 + " after a Refresh" + (dep2 === dep1 ? " (unchanged)" : "  <- a rebuild moved it") +
      "; chips " + kinds0 + " -> " + kinds1 +
      (kinds1.split(",").indexOf("open") >= 0 ? "" : "  <- no since-last-open chip"));
  }

  if (selected("refresh")) {
    const n0 = errorsBefore();
    const oldHandle = await E("(function(){ var v = " + VIEW + "; window.__vgSmokeOld = v.handle; return !!v.handle; })()");
    const t0 = Date.now();
    await E(VIEW + ".contentEl.querySelector('#vg-refresh').click(); void 0");
    await sleep(200);
    const ready = await waitFor(c, "(function(){ var v = " + VIEW + "; if (!v || !v.handle || v.handle === window.__vgSmokeOld) return null; var r = " + READY + "; return r; })()", VG_TIMEOUT_MS, "the refreshed view");
    const ms = Date.now() - t0;
    const oldDead = await E("(function(){ var h = window.__vgSmokeOld; var dead = !h || !h.api; window.__vgSmokeOld = null; return dead; })()");
    const errs = errorsSince(n0);
    report(oldHandle && oldDead && ready.canvases > 0 && errs.length === 0, "the Refresh button rebuilds from the cache and remounts, destroying the old mount",
      "remounted in " + ms + " ms (build " + (ready.build && ready.build.msTotal) + " ms, mount " + ready.mountMs + " ms), " + ready.order + " notes, " + ready.canvases + " canvases, old mount api " + (oldDead ? "gone" : "STILL LIVE") + ", " + errs.length + " errors");
  }

  if (selected("theme")) {
    // github#84, design/0004
    const readColours = "(function(){ var v = " + VIEW + ", api = v.handle.api, root = v.contentEl.querySelector('#vg-app'); var cs = getComputedStyle(root);" +
                        " var norm = function (x) { if (!x) return ''; var d = document.createElement('span'); d.style.color = String(x).trim();" +
                        "   root.appendChild(d); var out = getComputedStyle(d).color; d.parentNode.removeChild(d); return out; };" +
                        " var g = api.groupOrder ? api.groupOrder().filter(function (n) { return api.groupCount(n) > 0; })" +
                        "   .sort(function (a, b) { return api.groupCount(b) - api.groupCount(a); })[0] : null;" +
                        " var slot = g && api.slotOf ? api.slotOf(g) : '';" +
                        " var lg = g ? v.contentEl.querySelector('[data-g=\"' + g + '\"]') : null;" +
                        " var lsw = lg ? lg.querySelector('.sw') : null;" +
                        " var pick = slot ? document.querySelector('.swatch.vg-' + slot) : null;" +
                        " return { theme: v.page.getAttribute('data-theme'), bodyLight: document.body.classList.contains('theme-light'), text: cs.getPropertyValue('--text-1').trim()," +
                        " surface: cs.getPropertyValue('--surface-1').trim(), labelColor: api.renderer.getSetting ? api.renderer.getSetting('labelColor') : null," +
                        " group: g, slot: slot, token: norm(cs.getPropertyValue('--' + slot))," +
                        " colorOf: g && api.colorOf ? norm(api.colorOf(g)) : null," +
                        " legendSwatch: lsw ? norm(lsw.style.background) : null," +
                        " barred: !!(lg && lg.classList.contains('bar'))," +
                        " bar: lg ? norm(lg.style.getPropertyValue('--vg-bar')) : null," +
                        " picker: pick ? getComputedStyle(pick).backgroundColor : null }; })()";
    const before = await E(readColours);
    const other = before.bodyLight ? "obsidian" : "moonstone";
    const changer = await E("typeof app.changeTheme === 'function' ? 'changeTheme' : (typeof app.setTheme === 'function' ? 'setTheme' : 'none')");
    if (changer === "none") {
      report(false, "switching Obsidian's theme recolours nodes, edges and labels", "no app.changeTheme/setTheme on this Obsidian");
    } else {
      await E("app." + changer + "('" + other + "'); void 0");
      await sleep(900);
      const after = await E(readColours);
      await E("app." + changer + "('" + (before.bodyLight ? "moonstone" : "obsidian") + "'); void 0");
      await sleep(600);
      const restored = await E(readColours);
      const flipped = after.theme !== before.theme && after.bodyLight !== before.bodyLight;
      const labelsFollow = after.labelColor && after.labelColor.toLowerCase() === after.text.toLowerCase();
      report(flipped && labelsFollow && restored.theme === before.theme, "switching Obsidian's theme recolours nodes, edges and labels",
        "data-theme " + before.theme + " -> " + after.theme + " -> " + restored.theme + "; --text-1 " + before.text + " -> " + after.text + "; labelColor " + before.labelColor + " -> " + after.labelColor +
        (labelsFollow ? " (follows)" : " (STALE)") + "; surface " + before.surface + " -> " + after.surface);

      // github#84, github#78, design/0004
      if (selected("theme")) {
        const tokenMoved = before.token !== after.token;
        const legendMoved = before.legendSwatch !== after.legendSwatch;
        const pickerMoved = before.picker !== null && before.picker !== after.picker;
        const barMoved = before.bar !== after.bar;
        const legendFollows = tokenMoved && legendMoved && after.legendSwatch === after.token;
        const colorOfFollows = after.colorOf === after.token && restored.colorOf === before.colorOf;
        const barFollows = !before.barred || (barMoved && after.bar === after.token);
        const pickerFollows = before.picker === null || (pickerMoved && after.picker === after.token);
        const coherent = !before.barred || (barMoved === legendMoved && after.bar === after.legendSwatch);
        const restoredBack = restored.legendSwatch === before.legendSwatch &&
                             (!before.barred || restored.bar === before.bar);
        const parts = ["slot " + after.slot + " on " + JSON.stringify(before.group),
          "token " + before.token + " -> " + after.token + (tokenMoved ? " (moved)" : " (SAME)"),
          "colorOf " + before.colorOf + " -> " + after.colorOf + (colorOfFollows ? " (follows)" : " (STALE)"),
          "legend swatch " + before.legendSwatch + " -> " + after.legendSwatch +
            (legendFollows ? " (follows)" : legendMoved ? " (moved, OFF the token)" : " (STALE)"),
          before.barred ? "count bar " + before.bar + " -> " + after.bar +
                            (barFollows ? " (follows)" : barMoved ? " (moved, OFF the token)" : " (STALE)")
                        : "no count bar on this row",
          before.picker === null ? "picker not rendered (settings tab closed)"
                                 : "picker " + before.picker + " -> " + after.picker + (pickerFollows ? " (follows)" : " (STALE)"),
          "bar agrees with its swatch=" + coherent,
          "restored legend swatch " + restored.legendSwatch + (restoredBack ? " (back)" : " (STUCK)")];
        if (tokenMoved && !legendMoved) parts.push("<- github#84: the legend keeps the old theme");
        report(!!before.group && legendFollows && colorOfFollows && barFollows && pickerFollows && coherent && restoredBack,
          "a theme flip carries the legend's swatch and count bar to the new palette, with the picker", parts.join("; "));
      }
    }
  }

  // github#78, design/0006
  if (selected("hover")) {
    const pick = await E(`(function(){
      var v = ${VIEW};
      var rows = [].slice.call(v.contentEl.querySelectorAll('#vg-legend .lg.bar'));
      if (!rows.length) return null;
      rows.sort(function (a, b) {
        return parseFloat(getComputedStyle(b).getPropertyValue('--vg-share')) -
               parseFloat(getComputedStyle(a).getPropertyValue('--vg-share'));
      });
      var lg = rows[0], b = lg.getBoundingClientRect();
      lg.setAttribute('data-hoverprobe', '1');
      return { g: lg.getAttribute('data-g'), n: rows.length,
               x: Math.round(b.left + 40), y: Math.round(b.top + b.height / 2) };
    })()`);
    if (!pick) {
      report(false, "the legend's count bar survives a hover inside Obsidian",
             "no barred row in the plugin's legend -- countBars off, or no bar is drawn at all");
    } else {
      const read = () => E(`(function(){
        var v = ${VIEW};
        var lg = v.contentEl.querySelector('[data-hoverprobe]');
        var cs = getComputedStyle(lg);
        return { hovered: lg.matches(':hover'),
                 image: cs.backgroundImage === 'none' ? 'none' : 'gradient',
                 size: cs.backgroundSize,
                 color: cs.backgroundColor,
                 shadow: cs.boxShadow === 'none' ? 'none' : cs.boxShadow };
      })()`);
      await c.send("Input.dispatchMouseEvent",
                   { type: "mouseMoved", x: 5, y: 5, button: "none", clickCount: 0 });
      await sleep(250);
      const rest = await read();
      await c.send("Input.dispatchMouseEvent",
                   { type: "mouseMoved", x: pick.x, y: pick.y, button: "none", clickCount: 0 });
      await sleep(400);
      const over = await read();
      await c.send("Input.dispatchMouseEvent",
                   { type: "mouseMoved", x: 5, y: 5, button: "none", clickCount: 0 });
      await sleep(200);
      await E(`(function(){ var v = ${VIEW};
        var lg = v.contentEl.querySelector('[data-hoverprobe]');
        if (lg) lg.removeAttribute('data-hoverprobe'); })()`);

      // github#78, design/0006
      const clean = rest.shadow === "none" && over.shadow === "none";
      const kept = over.image === "gradient" && over.size === rest.size && clean;
      const detail = pick.g + " of " + pick.n + " barred rows; at rest image=" + rest.image +
        " size=" + rest.size + " shadow=" + rest.shadow +
        "; hovered=" + over.hovered + " image=" + over.image + " size=" + over.size +
        " bg=" + over.color + " shadow=" + over.shadow +
        (over.hovered ? "" : "  <- NO :hover from the harness, so this asserted nothing");
      report(kept && over.hovered === true,
             "the legend's count bar survives a hover inside Obsidian",
             detail + (clean ? "" : "  <- the host's button shadow is painting on this row"));
    }
  }

  if (selected("settings tab")) {
    const defs = await E("(function(){ var p = app.plugins.getPlugin('" + PLUGIN_ID + "'); var tab = app.setting.pluginTabs.find(function (t) { return t.id === '" + PLUGIN_ID + "'; });" +
                         " var d = tab && typeof tab.getSettingDefinitions === 'function' ? tab.getSettingDefinitions() : null;" +
                         " var count = function (items) { var n = 0; items.forEach(function (it) { n += it.items ? count(it.items) : 1; }); return n; };" +
                         " return { hasTab: !!tab, declarative: !!d, top: d ? d.length : 0, items: d ? count(d) : 0, compact: p.settings.compactAxis }; })()");
    await E("app.setting.open(); app.setting.openTabById('" + PLUGIN_ID + "'); void 0");
    await sleep(700);
    const shown = await E("(function(){ var t = app.setting.activeTab; var el = t && (t.containerEl || t.contentEl); return { id: t && t.id, rows: el ? el.querySelectorAll('.setting-item').length : 0," +
                          " toggles: el ? el.querySelectorAll('.checkbox-container').length : 0, headings: el ? el.querySelectorAll('.setting-item-heading').length : 0, swatches: el ? el.querySelectorAll('.vault-graph .swatch, .vault-graph [data-slot], .vg-colours button').length : 0 }; })()");
    const before = await E("!!" + VIEW + ".contentEl.querySelector('#vg-compact').getAttribute('aria-pressed')");
    const pressedBefore = await E(VIEW + ".contentEl.querySelector('#vg-compact').getAttribute('aria-pressed')");
    await E("(async function(){ var t = app.setting.activeTab; await t.setControlValue('compactAxis', " + (pressedBefore === "true" ? "false" : "true") + "); })()");
    await sleep(600);
    const pressedAfter = await E(VIEW + ".contentEl.querySelector('#vg-compact').getAttribute('aria-pressed')");
    const saved = await E("(async function(){ var raw = await app.vault.adapter.read(app.vault.configDir + '/plugins/" + PLUGIN_ID + "/data.json'); return JSON.parse(raw).compactAxis; })()");
    await E("(async function(){ var t = app.setting.activeTab; await t.setControlValue('compactAxis', " + (pressedBefore === "true") + "); })()");
    await sleep(400);
    await E("app.setting.close(); void 0");
    report(defs.declarative && defs.items >= 9 && shown.id === PLUGIN_ID && shown.rows >= 9 && pressedAfter !== pressedBefore && String(saved) === String(pressedBefore !== "true") && before,
      "the settings tab renders from getSettingDefinitions and a toggle round-trips to the view and to data.json",
      "definitions: " + defs.top + " top-level, " + defs.items + " items; rendered " + shown.rows + " rows, " + shown.toggles + " toggles, " + shown.headings + " headings; compact axis button " + pressedBefore + " -> " + pressedAfter + ", data.json compactAxis " + saved);
  }

  // github#77
  if (selected("colour picker")) {
    const TAB = "app.setting.pluginTabs.find(function (t) { return t.id === '" + PLUGIN_ID + "'; })";
    const ALIGN = "var align = function (el) {" +
      "  var out = [];" +
      // github#77
      "  Array.prototype.forEach.call(el.querySelectorAll('.sws'), function (row) {" +
      "    var kids = row.querySelectorAll('.swatch');" +
      "    if (!kids.length) return;" +
      "    var lo = Infinity, hi = -Infinity, tops = [];" +
      "    Array.prototype.forEach.call(kids, function (k) {" +
      "      var b = k.getBoundingClientRect();" +
      "      if (b.left < lo) lo = b.left;" +
      "      if (b.right > hi) hi = b.right;" +
      "      var t = Math.round(b.top);" +
      "      if (tops.indexOf(t) < 0) tops.push(t);" +
      "    });" +
      "    tops.sort(function (x, y) { return x - y; });" +
      "    var firstRun = 0;" +
      "    Array.prototype.forEach.call(kids, function (k) {" +
      "      if (Math.round(k.getBoundingClientRect().top) === tops[0]) firstRun++;" +
      "    });" +
      "    out.push({ left: Math.round(lo), w: Math.round(hi - lo)," +
      "               n: kids.length, lines: tops.length, perLine: firstRun });" +
      "  });" +
      "  return out;" +
      "};";
    const LOOK = "(function(){" + ALIGN +
      " var t = app.setting.activeTab; var el = t && (t.containerEl || t.contentEl);" +
      " if (!el) return { open: false };" +
      " var sws = el.querySelectorAll('.vault-graph .swatch');" +
      " var prev = el.querySelectorAll('.vault-graph .swatch svg.prev');" +
      " var empty = 0, flat = 0;" +
      " Array.prototype.forEach.call(sws, function (s) {" +
      "   if (s.querySelector('svg.prev')) return;" +
      "   var bg = getComputedStyle(s).backgroundColor;" +
      "   if (bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent') flat++; else empty++;" +
      " });" +
      " var one = sws[0], gnd = one && one.querySelector('.gnd');" +
      " var scope = el.querySelector('.vault-graph.vg-tokens');" +
      " var over = 0;" +
      " if (scope) over = Math.max(0, scope.scrollWidth - scope.clientWidth);" +
      " return { open: true, sws: sws.length, previews: prev.length, flat: flat, empty: empty," +
      "          ground: gnd ? getComputedStyle(gnd).fill : null," +
      "          grounds: one ? one.querySelectorAll('.gnd').length : 0," +
      "          bodyTheme: document.body.classList.contains('theme-light') ? 'light' : 'dark'," +
      "          scopeTheme: scope ? scope.getAttribute('data-theme') : null," +
      "          overflowX: over, keptApi: Object.prototype.hasOwnProperty.call(" + TAB + " || {}, 'api')," +
      "          rows: align(el) };" +
      "})()";
    const openTab = async () => {
      await E("app.setting.open(); app.setting.openTabById('" + PLUGIN_ID + "'); void 0");
      await sleep(900);
    };

    await openGraph(c);
    await sleep(600);
    await openTab();
    const withGraph = await E(LOOK);

    // github#77
    await E("(function(){ var t = app.setting.activeTab; var b = (t.containerEl || t.contentEl)" +
            ".querySelector('.vault-graph .swatch[aria-checked=\"false\"]'); if (b) b.click(); return !!b; })()");
    await sleep(800);
    const afterPick = await E(LOOK);

    // github#77
    const wasDark = await E("document.body.classList.contains('theme-dark')");
    await E("app.changeTheme(" + (wasDark ? "'moonstone'" : "'obsidian'") + "); void 0");
    await sleep(900);
    const afterTheme = await E(LOOK);
    await E("app.changeTheme(" + (wasDark ? "'obsidian'" : "'moonstone'") + "); void 0");
    await sleep(700);

    // github#77
    await E("app.setting.close(); void 0");
    await sleep(300);
    await E("app.workspace.detachLeavesOfType(" + JSON.stringify(VT) + "); void 0");
    await sleep(800);
    await openTab();
    const noGraph = await E(LOOK);
    await E("app.setting.close(); void 0");
    await sleep(300);
    await openGraph(c);
    await sleep(600);

    const say = (s) => s.open
      ? `${s.sws} swatches / ${s.previews} previewed / ${s.flat} flat / ${s.empty} EMPTY, overflow ${s.overflowX}px`
      : "tab did not open";
    const good = (s, wantPreviews) => s.open && s.sws > 0 && s.empty === 0 && s.overflowX === 0 &&
      (wantPreviews ? s.previews === s.sws : true);
    const lightGround = "rgb(252, 252, 251)", darkGround = "rgb(26, 26, 25)";
    const oneGround = (s) => s.grounds === 1 && (s.ground === lightGround || s.ground === darkGround);
    const rows = withGraph.rows || [];
    const lefts = [...new Set(rows.map((r) => r.left))];
    const widths = [...new Set(rows.map((r) => r.w))];
    const counts = [...new Set(rows.map((r) => r.n))];
    const lines = [...new Set(rows.map((r) => r.lines))];
    const perLine = [...new Set(rows.map((r) => r.perLine))];
    const aligned = rows.length > 1 && lefts.length === 1 && widths.length === 1 &&
                    counts.length === 1 && lines.length === 1 && perLine.length === 1 &&
                    widths[0] > 0;
    const ok = aligned && good(withGraph, true) && oneGround(withGraph) &&
               good(afterPick, true) && good(afterTheme, true) && oneGround(afterTheme) &&
               afterTheme.ground !== withGraph.ground &&
               good(noGraph, false) && noGraph.previews === 0 &&
               !withGraph.keptApi && !noGraph.keptApi;
    report(ok,
      "the settings tab's colour picker survives every host state, and keeps no handle on a closed graph",
      "graph open: " + say(withGraph) + "; after a pick: " + say(afterPick) +
      "; after a live theme change: " + say(afterTheme) + " (ground " +
      withGraph.ground + " -> " + afterTheme.ground +
      (afterTheme.ground !== withGraph.ground ? ", followed" : ", DID NOT FOLLOW") + ")" +
      "; body/scope after the flip: " + afterTheme.bodyTheme + "/" + afterTheme.scopeTheme +
      " (was " + withGraph.bodyTheme + "/" + withGraph.scopeTheme + ")" +
      "; graph torn down and the tab reopened: " + say(noGraph) +
      "; tab retains an api field: " + (withGraph.keptApi || noGraph.keptApi ? "YES" : "no") +
      "; " + rows.length + " swatch grids, " +
      (aligned ? "all at x=" + lefts[0] + ", " + widths[0] + "px, " + counts[0] +
                 " swatches over " + lines[0] + " lines of " + perLine[0]
               : "RAGGED -- lefts " + lefts.join('/') + ", widths " + widths.join('/') +
                 ", counts " + counts.join('/') + ", lines " + lines.join('/') +
                 ", per line " + perLine.join('/')));
  }

  // github#40, design/0012
  const TRAIL = "(function(){ var v = " + VIEW + "; if (!v) return null; var d = v.contentEl.querySelector('#vg-detail'); var cr = d && !d.hidden ? d.querySelector('.crumbs') : null;" +
                " var doc = v.contentEl.ownerDocument, ae = doc.activeElement; return { open: !!d && !d.hidden," +
                " title: d && !d.hidden ? d.querySelector('h2').textContent : null, crumbs: cr ? cr.querySelectorAll('button.crumb').length : 0," +
                " active: ae ? ae.tagName + '#' + ae.id : '', inMount: !!(ae && v.contentEl.contains(ae)) }; })()";
  const HOP = "(function(){ var v = " + VIEW + "; var bs = v.contentEl.querySelectorAll('#vg-detail [data-go]'); var b = bs[Math.min(1, bs.length - 1)]; if (!b) return false; b.click(); return true; })()";
  const BACK = "(function(){ var v = " + VIEW + "; var b = v.contentEl.querySelector('#vg-detail .crumbs .nvb'); if (!b) return false; b.click(); return true; })()";
  // design/0012 -- assert each hop; a missed one reads as a short trail
  const cardOpen = () => waitFor(c, "(function(){ var v = " + VIEW + "; if (!v) return null;" +
                                    " var d = v.contentEl.querySelector('#vg-detail'); return d && !d.hidden ? true : null; })()",
                                 8000, "the detail card");
  const hopOnce = async () => { const ok = await E(HOP); await sleep(600); return ok === true; };
  const backOnce = async () => { const ok = await E(BACK); await sleep(400); return ok === true; };
  const keyIn = async (key, mods = 0) => {
    const ev = { key, code: key, windowsVirtualKeyCode: key === "Backspace" ? 8 : key === "ArrowLeft" ? 37 : 0, modifiers: mods };
    await c.send("Input.dispatchKeyEvent", { type: "keyDown", ...ev });
    await c.send("Input.dispatchKeyEvent", { type: "keyUp", ...ev });
    await sleep(200);
  };
  const clickNote = async () => {
    const at = await noteAt(c, id);
    await mouse(c, "mouseMoved", at.x, at.y, { buttons: 0 });
    await sleep(150);
    await mouse(c, "mousePressed", at.x, at.y, { button: "left", clickCount: 1, buttons: 1 });
    await mouse(c, "mouseReleased", at.x, at.y, { button: "left", clickCount: 1, buttons: 0 });
    await sleep(400);
    await mouse(c, "mouseMoved", 3, 3, { buttons: 0 });
    return at;
  };
  // github#142
  if (selected("png export")) {
    const n0 = errorsBefore();
    await E("(function(){ var v = " + VIEW + "; var b = v.contentEl.querySelector('#vg-reset'); if (b) b.click(); })(); void 0");
    await camSettle(c);
    // github#142
    await sleep(1500);
    await E("new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); })");
    const cap = await E(pngCaptureJs({
      api: VIEW + ".handle.api",
      button: VIEW + ".contentEl.querySelector('#vg-png')",
      logo: VIEW + ".contentEl.querySelector('#vg-logo')",
      stage: VIEW + ".contentEl.querySelector('#vg-graph')",
    })).catch((e) => ({ clicked: false, why: e.message }));
    const errs = errorsSince(n0);
    report(pngCarriesGraph(cap) && errs.length === 0,
      "the plugin's Save PNG carries the graph after the disc has been idle",
      pngCaptureDetail(cap) + (cap.why ? " -- " + cap.why : "") + "; " + errs.length + " errors");
  }
  if (selected("trail")) {
    const n0 = errorsBefore();
    await clickNote();
    await cardOpen();
    const s0 = await E(TRAIL);
    const hops = [await hopOnce(), await hopOnce()];
    const s2 = await E(TRAIL);
    const backs = [await backOnce()];
    const s1 = await E(TRAIL);
    await keyIn("Backspace");
    await keyIn("ArrowLeft", 1);
    const sKeys = await E(TRAIL);
    backs.push(await backOnce());
    const s0b = await E(TRAIL);
    await closeGraph(c);
    await openGraph(c);
    await clickNote();
    await cardOpen();
    hops.push(await hopOnce(), await hopOnce());
    const r2 = await E(TRAIL);
    backs.push(await backOnce());
    const r1 = await E(TRAIL);
    await E("(function(){ var v = " + VIEW + "; var x = v.contentEl.querySelector('#vg-detail .x'); if (x) x.click(); })(); void 0");
    const errs = errorsSince(n0);
    report(s0.open && s0.crumbs === 0 && s2.crumbs === 2 && s1.crumbs === 1 && sKeys.crumbs === 1 && sKeys.open &&
           s0b.crumbs === 0 && s0b.open && r2.crumbs === 2 && r1.crumbs === 1 && errs.length === 0 &&
           hops.every(Boolean) && backs.every(Boolean),
      "the hop trail works inside the view, claims no key of Obsidian's, and a reopened view starts fresh",
      "click: card " + (s0.open ? "open" : "CLOSED") + " with " + s0.crumbs + " crumbs; 2 hops: " + s2.crumbs + "; back arrow: " + s1.crumbs +
      "; Backspace and Alt+ArrowLeft (the page must ignore both): " + sKeys.crumbs + " crumbs, card " + (sKeys.open ? "still open" : "CLOSED") +
      "; back arrow: " + s0b.crumbs + " (card " + (s0b.open ? "open" : "closed") + "); reopened, 2 hops: " + r2.crumbs + ", back arrow: " + r1.crumbs + "; " + errs.length + " errors");
  }
  if (selected("moved-out")) {
    const n0 = errorsBefore();
    // design/0012 -- a hop leaves the camera off-frame for the next click
    await E("(function(){ var v = " + VIEW + "; var b = v.contentEl.querySelector('#vg-reset'); if (b) b.click(); })(); void 0");
    await camSettle(c);
    await clickNote();
    await cardOpen();
    const h0 = await E(TRAIL);
    const hopped = [await hopOnce()];
    const h1 = await E(TRAIL);
    hopped.push(await hopOnce());
    const before = await E(TRAIL);
    const walk = "card " + h0.crumbs + " crumbs -> hop " + h1.crumbs + " (" + JSON.stringify(h1.title) + ")" +
                 " -> hop " + before.crumbs + " (" + JSON.stringify(before.title) + ")" +
                 (hopped.every(Boolean) ? "" : " -- A HOP DID NOT LAND");
    const moved = await E("(async function(){ var ls = app.workspace.getLeavesOfType(" + JSON.stringify(VT) + "); if (!ls[0]) return 'no leaf'; var v0 = ls[0].view; var api0 = v0.handle.api;" +
                          " window.__vgSmokeEv = []; ['clickNode','clickStage','downStage'].forEach(function (k) { api0.renderer.on(k, function (e) { window.__vgSmokeEv.push(k + (e && e.node ? ':' + e.node : '')); }); });" +
                          " var d0 = v0.contentEl.querySelector('#vg-detail'); var t0 = d0.querySelector('h2').textContent; var log = [];" +
                          " var snap = function (why) { var h = d0.querySelector('h2'); log.push(why + ':' + (d0.hidden ? 'hidden' : (h ? h.textContent : '?')) + '/' + [].map.call(d0.querySelectorAll('button.crumb'), function (b) { return b.textContent; }).join('>')); };" +
                          " snap('before'); var mo = new MutationObserver(function () { snap('mut'); }); mo.observe(d0, { childList: true, attributes: true, attributeFilter: ['hidden'] });" +
                          " app.workspace.moveLeafToPopout(ls[0], " + POPOUT + "); await new Promise(function (r) { setTimeout(r, 1500); }); mo.disconnect(); snap('after');" +
                          " var v = ls[0].view; var doc = v.contentEl.ownerDocument; var d = v.contentEl.querySelector('#vg-detail'); var t1 = d && !d.hidden ? d.querySelector('h2').textContent : null;" +
                          " return { otherDoc: doc !== document, sameView: v === v0 && v.handle && v.handle.api === api0, crumbs: v.contentEl.querySelectorAll('#vg-detail button.crumb').length," +
                          " at: doc.defaultView.screenX + ',' + doc.defaultView.screenY," +
                          " open: !!d && !d.hidden, title: t1 === t0 ? 'same' : 'CHANGED ' + t0 + ' -> ' + t1, events: window.__vgSmokeEv.join(' ') || 'none', log: log.join(' | ') }; })()").catch((e) => e.message);
    const afterPop = await E("(function(){ var v = " + VIEW + "; var b = v.contentEl.querySelector('#vg-detail .crumbs .nvb'); if (!b) return 'no back arrow';" +
                             " b.click(); return v.contentEl.querySelectorAll('#vg-detail button.crumb').length; })()").catch((e) => e.message);
    await E("(function(){ app.workspace.getLeavesOfType(" + JSON.stringify(VT) + ").forEach(function (l) { l.detach(); }); })(); void 0");
    await sleep(800);
    const popouts = await E("(function(){ var fs = app.workspace.floatingSplit; return fs && fs.children ? fs.children.length : 0; })()").catch(() => -1);
    const errs = errorsSince(n0);
    const popAt = moved && typeof moved.at === "string" ? +moved.at.split(",")[0] : NaN;
    const onLeft = popAt >= SCREEN.x - 80 && popAt < SCREEN.x + SCREEN.w;
    report(hopped.every(Boolean) && before.crumbs === 2 && moved && moved.otherDoc && moved.sameView &&
           moved.crumbs === 2 && moved.open && afterPop === 1 && popouts === 0 && errs.length === 0 && onLeft,
      "the trail survives a view moved out to a popout, and its back arrow still steps there",
      walk + "; moved to a popout: " + JSON.stringify(moved) + "; the back arrow on the moved card: " + afterPop + " crumb(s) left" +
      "; popout " + (onLeft ? "on the leftmost screen" : "OFF the leftmost screen (" + SCREEN.x + ".." + (SCREEN.x + SCREEN.w) + ")") +
      "; popout windows left open: " + popouts + "; " + errs.length + " errors");
    await openGraph(c);
  }

  if (selected("popout")) {
    const n0 = errorsBefore();
    await closeGraph(c);
    const t0 = Date.now();
    const started = await E("(async function(){ var leaf = app.workspace.openPopoutLeaf(" + POPOUT + "); await leaf.setViewState({ type: '" + VT + "', active: true }); return !!leaf; })()").catch((e) => e.message);
    const ready = await waitFor(c, "(function(){ var v = " + VIEW + "; if (!v || !v.handle || !v.handle.api || !v.handle.api.graph) return null;" +
                                   " var doc = v.contentEl.ownerDocument; var busy = v.contentEl.querySelector('#vg-busy'); if (busy && !busy.hidden) return null;" +
                                   " return { otherDoc: doc !== document, otherWin: doc.defaultView !== window, canvases: v.contentEl.querySelectorAll('#vg-graph canvas').length," +
                                   " w: doc.defaultView.innerWidth, h: doc.defaultView.innerHeight, dpr: doc.defaultView.devicePixelRatio," +
                                   " at: doc.defaultView.screenX + ',' + doc.defaultView.screenY," +
                                   " stage: (function(){ var s = v.contentEl.querySelector('#vg-graph canvas'); return s ? s.width + 'x' + s.height : ''; })() }; })()",
                                VG_TIMEOUT_MS, "the popout view");
    const ms = Date.now() - t0;
    await sleep(500);
    const errs = errorsSince(n0);
    await E("(function(){ app.workspace.getLeavesOfType(" + JSON.stringify(VT) + ").forEach(function (l) { l.detach(); }); })(); void 0");
    await sleep(800);
    const popouts = await E("(function(){ var fs = app.workspace.floatingSplit; return fs && fs.children ? fs.children.length : 0; })()").catch(() => -1);
    report(started === true && ready.otherDoc && ready.otherWin && ready.canvases > 0 && errs.length === 0 && popouts === 0,
      "the view mounts in a popout window and tears down with it",
      "popout document " + ready.otherDoc + ", window " + ready.otherWin + " (" + ready.w + "x" + ready.h + " @" + ready.dpr + "x at " + ready.at + "), " + ready.canvases + " canvases, stage " + ready.stage + ", ready in " + ms + " ms, " + errs.length + " errors, popout windows left open: " + popouts);
    await openGraph(c);
  }
  if (selected("plugin reload")) {
    const n0 = errorsBefore();
    const t0 = Date.now();
    let alive = true, detail = "";
    try {
      await E("(async function(){ await app.plugins.disablePlugin('" + PLUGIN_ID + "'); return true; })()");
      const gone = await E("(function(){ return { leaves: app.workspace.getLeavesOfType(" + JSON.stringify(VT) + ").length, plugin: !!app.plugins.getPlugin('" + PLUGIN_ID + "'), canvases: document.querySelectorAll('#vg-graph canvas').length }; })()");
      await sleep(500);
      await E("(async function(){ await app.plugins.enablePlugin('" + PLUGIN_ID + "'); return true; })()");
      const back = await waitFor(c, "!!app.plugins.getPlugin('" + PLUGIN_ID + "')", 30000, "the plugin's second load");
      const open = await openGraph(c);
      const errs = errorsSince(n0);
      detail = "disabled: " + gone.leaves + " leaf, plugin " + gone.plugin + ", " + gone.canvases + " canvases left; re-enabled " + back + "; reopened in " + open.msToRest + " ms, " + open.order + " notes, " + open.canvases + " canvases, " + errs.length + " errors; " + (Date.now() - t0) + " ms in all";
      report(gone.canvases === 0 && errs.length === 0 && open.canvases > 0, "disabling and re-enabling the plugin with the view open (plugin:reload) leaves a working view", detail);
    } catch (e) {
      alive = !c.lost;
      report(false, "disabling and re-enabling the plugin with the view open (plugin:reload) leaves a working view",
        (alive ? "" : "THE OBSIDIAN WINDOW WENT AWAY: ") + e.message + (c.lost ? " (CDP: " + c.lost + ")" : ""));
      if (!alive) throw e;
    }
  }

  if (selected("cold start")) {
    await closeGraph(c);
    await E("(async function(){ if (app.workspace.requestSaveLayout) app.workspace.requestSaveLayout(); else await app.workspace.saveLayout(); return true; })()").catch(() => 0);
    await sleep(1500);
    c.close();
    killObsidian(ob.child);
    await sleep(1500);
    const spawnedAt = Date.now();
    ob = await launchObsidian(vault, profile, false);
    c = ob.cdp;
    E = evalIn(c);
    await E("(function(){ window.__vgSmoke = { attachedAt: performance.now(), resolvedAt: null }; app.metadataCache.on('resolved', function () { if (window.__vgSmoke.resolvedAt === null) window.__vgSmoke.resolvedAt = performance.now(); }); })(); void 0");
    await shapeWindow();
    const t0 = Date.now();
    let key0 = "", since0 = Date.now(), snap = null;
    for (;;) {
      snap = await E("(function(){ var r = app.metadataCache.resolvedLinks || {}; var n = 0; for (var k in r) n++; return { files: app.vault.getMarkdownFiles().length, sources: n, plugin: !!app.plugins.getPlugin('" + PLUGIN_ID + "'), resolvedAt: window.__vgSmoke.resolvedAt }; })()");
      const key = snap.files + "/" + snap.sources;
      if (key !== key0) { key0 = key; since0 = Date.now(); }
      if (snap.plugin && Date.now() - since0 >= 1500) break;
      if (Date.now() - t0 > VG_TIMEOUT_MS) break;
      await sleep(200);
    }
    const msCache = Date.now() - t0 - 1500;
    const n0 = errorsBefore();
    const open = await openGraph(c);
    const b = open.build || {};
    report(errorsSince(n0).length === 0 && open.order > 0, "cold start: a second launch of the same vault opens the graph",
      "attach " + ob.attachedAfterMs + " ms after spawn (" + (Date.now() - spawnedAt) + " ms total); " + snap.files + " files and " + snap.sources + " resolved sources restored, stable " + Math.max(0, msCache) + " ms after attach" +
      (snap.resolvedAt !== null ? " ('resolved' fired)" : " (no 'resolved' event)") + "; open -> __vg " + open.msToVg + " ms (build " + b.msTotal + " ms: index " + b.msIndex + ", edges " + b.msEdges + ", words " + b.msWords + (b.msWordsBackground !== undefined ? " (+" + b.msWordsBackground + " in the background)" : "") +
      "; mount " + open.mountMs + " ms), -> at rest " + open.msToRest + " ms; stage " + open.stage);
  }
} catch (e) {
  report(false, "the run aborted", e.message);
} finally {
  const late = c.errors.length;
  if (late) console.log("  note: " + late + " console error(s)/exception(s) over the whole run; first: " + c.firstError());
  try { c.close(); } catch { }
  killObsidian(ob.child);
  await sleep(500);
  if (!KEEP) {
    rmSync(profile, { recursive: true, force: true });
    rmSync(vault, { recursive: true, force: true });
  } else {
    console.log("kept " + vault + " and " + profile);
  }
}

const bad = results.filter((r) => !r.ok);
console.log("\n" + (bad.length ? "obsidian-smoke: FAILED " + bad.length + "/" + results.length : "obsidian-smoke: ok " + results.length + "/" + results.length + " passed"));
process.exit(bad.length ? 1 : 0);
