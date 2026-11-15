
import { attach, json } from "./cdp.mjs";
// github#146
import { makeErrorLog, runChecks } from "./smoke-runner.mjs";
// github#151
import { couplingReport, leakReport } from "./smoke-state.mjs";
// github#142
import { pngCaptureJs, pngCarriesGraph, pngCaptureDetail } from "./png-capture.mjs";
import { hiddenBaselineCheck } from "./check-hidden-baseline.mjs";
import { cascadeWedgesCheck } from "./check-cascade-wedges.mjs";
import { dimensionRefreshCheck } from "./check-dimension-refresh.mjs";
import { dimensionSizingCheck } from "./check-dimension-sizing.mjs";
import { countSizingCheck } from "./check-count-sizing.mjs";
import { groupingRegressionCheck } from "./check-grouping-regressions.mjs";
import { buildPayloadVault, PAYLOAD, NOTE_COUNT } from "./check-data-escape.mjs";
import { findChrome } from "./chrome.mjs";
import { harnessScreen, leftWindowPos } from "./screen.mjs";
import { admission, claimScreen, noFreeScreen, release } from "./harness-hook.mjs";
import { keepFocus } from "./focus.mjs";
import { exited, interrupted, onInterrupt, reapStale, removeDir, runDir } from "./interrupt.mjs";
// github#155
import { chromeArgs, nextBounds, parseLane, pickLane, TUNED_VIEWPORT,
         wantsHeadless } from "./smoke-shape.mjs";
import { FIXTURE_MAX_AGE_DAYS, FIXTURE_NAMES, checkFixture, countNotes, describeFixture,
         DEFAULT_JOBS, fixtureDigest, fixtureStore, record as recordPass, shapeDeltas,
         stampFixture, startRun } from "./suite-stamp.mjs";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync,
         renameSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join, dirname, basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const argAll = (n) => {
  const out = [];
  argv.forEach((a, i) => {
    if (a === "--" + n && argv[i + 1]) out.push(...argv[i + 1].split(",").map((s) => s.trim()).filter(Boolean));
  });
  return out;
};
// github#7
const PINNED_PORT = arg("port", "") ? Number(arg("port", "")) : 0;
// github#129
// github#151 -- the state audit, off unless a file is named for it
const AUDIT = arg("audit-state", "");
// github#151 -- the state boundary
const BOUNDARY = !argv.includes("--no-state-boundary");
const HEADED = argv.includes("--headed");
// github#155, decisions/0016 -- no window, no screen lock; --headed beats it
const HEADLESS = wantsHeadless({ argv, env: process.env });
// github#113, github#155 -- all (the default), fast, or walk
// github#155 -- the file's own voice for a bad argument, not a stack trace
const LANE = (() => {
  try { return parseLane(arg("lane", "all")); }
  catch (e) { console.error("smoke failed to run: " + e.message); process.exit(1); }
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePorts(k) {
  const { createServer } = await import("node:net");
  const held = [];
  try {
    for (let i = 0; i < k; i++) {
      held.push(await new Promise((res, rej) => {
        const srv = createServer();
        srv.listen(0, "127.0.0.1", () => res(srv));
        srv.on("error", rej);
      }));
    }
    return held.map((srv) => srv.address().port);
  } finally {
    for (const srv of held) { try { srv.close(); } catch { } }
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/* ------------------------------------------------------------------ chrome */

const chromeExe = () => findChrome(arg("chrome", ""));

// github#104 -- what actually drove this run, read once
let BROWSER = null;

/* -------------------------------------------------------------- the checks */

const all = [];
// github#113
const FAST_CLOCK = 0.1;
const DEFAULT_ON = ["demo-vault"];
// github#113
const WALK = ["demo-vault", "test-vault"];
const check = (name, fn, opts) => {
  const on = (opts && opts.on !== undefined) ? opts.on : DEFAULT_ON;
  if (on !== "all" && !(Array.isArray(on) && on.length && on.every((f) => FIXTURE_NAMES.includes(f)))) {
    throw new Error(`check "${name}": on must be "all" or a non-empty list of ${FIXTURE_NAMES.join(", ")}`);
  }
  // github#151 -- what this check may leave off baseline, if anything
  const leaves = (opts && opts.leaves) || undefined;
  if (leaves !== undefined &&
      !(Array.isArray(leaves) && leaves.length && leaves.every((k) => typeof k === "string" && k))) {
    throw new Error(`check "${name}": leaves must be a non-empty list of state keys`);
  }
  all.push({ name, fn, on, clock: (opts && opts.clock) === "real" ? "real" : "fast", leaves });
};
const runsOn = (c, fixture) => !fixture || c.on === "all" || c.on.indexOf(fixture.name) >= 0;

const ONLY = argAll("only").map((v) => v.toLowerCase());

const NEEDS_INTRO = ["the intro landed"];
const needsIntro = (c) => NEEDS_INTRO.some((q) => c.name.toLowerCase().includes(q));
// github#79
const NEEDS_PRISTINE = ["the overview is absent at rest"];
const needsPristine = (c) => NEEDS_PRISTINE.some((q) => c.name.toLowerCase().includes(q));
// github#113, github#155 -- --only picks by name, --lane by the clock
const selected = () => pickLane(ONLY.length
  ? all.filter((c) => ONLY.some((q) => c.name.toLowerCase().includes(q)))
  : all, LANE);

// github#110, github#113, github#92
const JOBS = Math.max(1, Number(arg("jobs", String(DEFAULT_JOBS))) || DEFAULT_JOBS);
// github#101
const SERIAL_JOBS = Math.max(1, Number(arg("serial-jobs", "1")) || 1);
// github#101
const WIDTH = Math.max(JOBS, SERIAL_JOBS);

// github#155 -- no screen to divide, and a constant viewport beats the grid
const GRID = HEADLESS ? false
          : argv.includes("--no-grid") ? false
          : argv.includes("--grid") ? true
          : WIDTH > 1;

let SCREEN = null;

function gridSlot(i, k) {
  if (!SCREEN) SCREEN = harnessScreen();
  const cols = Math.ceil(Math.sqrt(Math.max(1, k)));
  const rows = Math.ceil(Math.max(1, k) / cols);
  const w = Math.floor(SCREEN.w / cols), h = Math.floor(SCREEN.h / rows);
  return { x: SCREEN.x + (i % cols) * w, y: SCREEN.y + Math.floor(i / cols) * h,
           w: w, h: h };
}

// github#7, github#113

check("page loads with no console errors", async (p, ctx) => {
  return { ok: ctx.errors.length === 0, detail: ctx.errors.length ? ctx.errors.join(" | ") : "none" };
}, { on: "all" });

check("__vg is present and the intro landed", async (p) => {
  // github#139
  const r = await p.j(`(function () {
    var lc = window.__vg ? __vg.lastCascade() : null;
    return { hasVg: !!window.__vg, until: window.__vg ? __vg.state.until : undefined,
             notes: window.__vg ? __vg.graph.order : -1,
             path: lc ? lc.path : "", frames: lc ? lc.frames : -1, exit: lc ? lc.exit : "" };
  })()`);
  const animated = r.path === "animated" && r.exit === "converged";
  return {
    ok: r.hasVg && r.until === null && animated,
    detail: `${r.notes} notes, until=${r.until}; intro cascade ${r.path || "?"}, ${r.frames} frames, ` +
            `exit ${r.exit || "?"}` + (animated ? "" : "  <- THE LOAD INTRO DID NOT ANIMATE"),
  };
});

// github#96
check("a closing-script marker in frontmatter cannot escape the data script", async (p) => {
  const dir = mkdtempSync(join(tmpdir(), "vg-smoke-escape-"));
  const port = Number(new URL(p.target.webSocketDebuggerUrl).port);
  let tab = null, q = null;
  try {
    const url = pathToFileURL(buildPayloadVault(dir)).href;
    tab = await p.send("Target.createTarget", { url, background: true });
    for (const deadline = Date.now() + 15000; ;) {
      try { q = await attach(port, basename(dir)); break; }
      catch (e) { if (Date.now() > deadline) throw e; await sleep(250); }
    }
    for (const deadline = Date.now() + 10000; Date.now() < deadline;) {
      if (await q.eval("!!(window.__vg && window.__vg.graph)").catch(() => false)) break;
      await sleep(200);
    }
    const r = await q.eval(`(function () {
      var d = window.VAULT_DATA, marked = null;
      if (d && d.nodes) d.nodes.forEach(function (n) { if (n.label === "Marked") marked = n; });
      return { ranType: window.__vg_escaped_type, ranTag: window.__vg_escaped_tag,
               nodes: d && d.nodes ? d.nodes.length : -1,
               type: marked ? marked.type : null, tags: marked ? marked.tags : [],
               order: window.__vg && window.__vg.graph ? window.__vg.graph.order : -1 };
    })()`);
    const bad = [];
    if (r.ranType !== undefined || r.ranTag !== undefined) bad.push("a marker script ran");
    if (r.nodes !== NOTE_COUNT) bad.push("VAULT_DATA holds " + r.nodes + " notes, not " + NOTE_COUNT);
    if (r.type !== PAYLOAD.type) bad.push("type decoded as " + JSON.stringify(r.type));
    if (!r.tags.includes(PAYLOAD.tag)) bad.push("tags decoded as " + JSON.stringify(r.tags));
    if (r.order !== NOTE_COUNT) bad.push("the graph mounted " + r.order + " notes, not " + NOTE_COUNT);
    if (q.errors.length) bad.push(q.firstError());
    return { ok: !bad.length,
             detail: bad.length ? bad.join(" | ")
               : "no marker ran, " + r.nodes + " notes decoded with both markers intact as text, " +
                 r.order + " mounted" };
  } finally {
    if (q) q.close();
    if (tab) await p.send("Target.closeTarget", { targetId: tab.targetId }).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

// github#183 -- drives the debug surface directly, see changelog-detail.md
check("a node id carrying quotes round-trips through data-pin, data-go and data-hit", async (p) => {
  const r = await p.j(`(function () {
    var EVIL = 'quote" onmouseover="window.__vg183=1\\' vgxsstoken';
    var wasSelected = __vg.state.selected;
    __vg.graph.addNode(EVIL, {
      label: "vgxsstoken", x: 0, y: 0, size: 4, folder: "(unresolved)", sub: "", dirs: [],
      ntype: "ghost", tags: [], path: "vgxsstoken.md", deg: 1, created: "", touched: "",
      words: 0, ghost: true
    });
    // github#183 -- a fresh id, so neighboursOf()'s memo cache cannot already hold it
    __vg.adj[EVIL] = [{ o: EVIL, w: 1 }];

    __vg.select(EVIL);
    var pinBtns = document.querySelectorAll("[data-pin]");
    var pinHit = pinBtns.length === 1 ? pinBtns[0] : null;
    var goHit = null;
    document.querySelectorAll("[data-go]").forEach(function (b) {
      if (b.getAttribute("data-go") === EVIL) goHit = b;
    });

    var q = document.querySelector("#vg-q");
    q.value = "vgxsstoken";
    q.dispatchEvent(new Event("input"));
    var hitHit = null;
    document.querySelectorAll("[data-hit]").forEach(function (b) {
      if (b.getAttribute("data-hit") === EVIL) hitHit = b;
    });

    // github#183 -- leave the fixture as this check found it
    q.value = ""; q.dispatchEvent(new Event("input"));
    __vg.select(wasSelected);
    delete __vg.adj[EVIL];
    __vg.graph.dropNode(EVIL);

    return {
      EVIL: EVIL,
      pinCount: pinBtns.length, pinVal: pinHit ? pinHit.getAttribute("data-pin") : null,
      pinExtra: pinHit ? pinHit.hasAttribute("onmouseover") : null,
      goVal: goHit ? goHit.getAttribute("data-go") : null, goExtra: goHit ? goHit.hasAttribute("onmouseover") : null,
      hitVal: hitHit ? hitHit.getAttribute("data-hit") : null, hitExtra: hitHit ? hitHit.hasAttribute("onmouseover") : null
    };
  })()`);
  const bad = [];
  if (r.pinCount !== 1) bad.push("panel rendered " + r.pinCount + " pin button(s), not 1");
  if (r.pinVal !== r.EVIL) bad.push("data-pin read back " + JSON.stringify(r.pinVal));
  if (r.pinExtra) bad.push("data-pin button carries a live onmouseover");
  if (r.goVal !== r.EVIL) bad.push("data-go read back " + JSON.stringify(r.goVal));
  if (r.goExtra) bad.push("data-go button carries a live onmouseover");
  if (r.hitVal !== r.EVIL) bad.push("data-hit read back " + JSON.stringify(r.hitVal));
  if (r.hitExtra) bad.push("data-hit button carries a live onmouseover");
  return { ok: !bad.length,
           detail: bad.length ? bad.join(" | ")
             : "id " + JSON.stringify(r.EVIL) + " round-tripped through data-pin, data-go and " +
               "data-hit with no extra attribute on any of the three" };
});

check("legend opens folded to top-level folders", async (p) => {
  const r = await p.j(`{
    rows: document.querySelectorAll('#vg-legend .lgr').length,
    subs: document.querySelectorAll('#vg-legend .lgs').length,
    groups: (__vg.state.dim, Object.keys(__vg.state.collapsed).length)
  }`);
  return { ok: r.subs === 0 && r.rows > 0, detail: `${r.rows} rows, ${r.subs} subfolder rows` };
});

check("nav counts share one right edge", async (p) => {
  const edges = async () => p.j(`(function(){
    var xs = [].map.call(document.querySelectorAll('#vg-legend .ct'),
      function(e){return Math.round(e.getBoundingClientRect().right);});
    return {n: xs.length, distinct: Array.from(new Set(xs))};
  })()`);
  const folded = await edges();
  // github#86 -- the shared edge is the invariant, not the opening
  // github#86 -- a vault with no subfolder has no twisty to click
  const twisties = await p.j(`document.querySelectorAll('#vg-legend [data-tw]').length`);
  if (!twisties) {
    return { ok: folded.distinct.length === 1,
             detail: `folded ${folded.n} counts / ${folded.distinct.length} edge; ` +
                     `no subfolder anywhere in this vault, so there is no tree to open` };
  }
  await p.eval(`(function(){ var b = document.querySelectorAll('#vg-legend [data-tw]');
                for (var i = 0; i < b.length; i++) b[i].click(); })(); void 0`);
  await sleep(300);
  const open = await edges();
  const ok = folded.distinct.length === 1 && open.distinct.length === 1 && open.n > folded.n;
  return { ok, detail: `folded ${folded.n} counts / ${folded.distinct.length} edge, ` +
                       `open ${open.n} counts / ${open.distinct.length} edge` +
                       (open.n > folded.n ? "" : "  <- the tree never opened") };
  // github#151 -- measuring every row expands every folder
}, { leaves: ["state.collapsed", "press.vg-legend"] });

check("every heatmap day with notes fills its cell", async (p) => {
  const r = await p.j(`(function(){
    var h = __vg.heat, cv = document.getElementById('vg-heatc'), ctx = cv.getContext('2d');
    var dpr = window.devicePixelRatio || 1;
    var at = function(x,y){ var q = ctx.getImageData(Math.round(x*dpr), Math.round(y*dpr),1,1).data;
                            return q[0]+','+q[1]+','+q[2]; };
    var dim = null;
    h.keys.forEach(function(k){ var d=h.days[k];
      if (d.n <= 0.004 && !dim) dim = at(18+d.col*h.pitch+h.cell/2, 12+d.row*h.pitch+h.cell/2); });
    var withNotes = 0, notFull = 0;
    h.keys.forEach(function(k){ var d=h.days[k]; if (d.n <= 0.004) return; withNotes++;
      var x = 18+d.col*h.pitch, y = 12+d.row*h.pitch, c = h.cell;
      if ([at(x+2,y+2), at(x+c-3,y+2), at(x+2,y+c-3), at(x+c-3,y+c-3)].indexOf(dim) >= 0) notFull++; });
    return {withNotes: withNotes, notFull: notFull};
  })()`);
  return { ok: r.notFull === 0 && r.withNotes > 0,
           detail: `${r.withNotes} days with notes, ${r.notFull} partially filled` };
}, { on: "all" });

check("the heatmap grid fits its box and is centred in it", async (p) => {
  const r = await p.j(`(function(){
    var wrap = document.getElementById("vg-heatwrap");
    var cv = document.getElementById("vg-heatc");
    var w = wrap.getBoundingClientRect(), c = cv.getBoundingClientRect();
    return { grid: __vg.heat.w, box: wrap.clientWidth,
             cols: __vg.heat.cols, cell: __vg.heat.cell,
             left: Math.round(c.left - w.left), right: Math.round(w.right - c.right) };
  })()`);
  const off = Math.abs(r.left - r.right);
  return {
    ok: r.grid <= r.box && r.cols <= 52 && off <= 2,
    detail: `${r.cols} cols at ${r.cell}px = ${r.grid}px in ${r.box}px, ` +
            `${r.left}px left / ${r.right}px right (off by ${off})`,
  };
}, { on: "all" });

check("no note is dropped from a heatmap cell's tiling", async (p) => {
  const r = await p.j(`(function(){ var h = __vg.heat, worst = null;
    h.keys.forEach(function(k){ var d = h.days[k];
      if (d.parts.length !== Math.round(d.n)) worst = {day: k, n: Math.round(d.n), parts: d.parts.length}; });
    var busiest = null;
    h.keys.forEach(function(k){ var d = h.days[k]; if (!busiest || d.n > busiest.n) busiest = d; });
    return {mismatch: worst, busiest: {day: busiest.key, n: Math.round(busiest.n), parts: busiest.parts.length}};
  })()`);
  return { ok: !r.mismatch,
           detail: r.mismatch ? `${r.mismatch.day}: ${r.mismatch.n} notes but ${r.mismatch.parts} blocks`
                              : `busiest ${r.busiest.day}: ${r.busiest.n} notes, ${r.busiest.parts} blocks` };
}, { on: "all" });

// github#58
check("the heatmap band is painted for the state it landed in", async (p) => {
  await settle(p);
  const g = await biggestGroup(p);
  if (!g) return { ok: false, detail: "no group to hide" };
  await clickEye(p, g);
  await settle(p);
  await sleep(1200);
  const r = await p.j(`(function(){
    var cv = document.getElementById("vg-heatc"), ctx = cv.getContext("2d");
    var before = ctx.getImageData(0, 0, cv.width, cv.height).data;
    var k = __vg.heat.keys[0];
    __vg.state.hoverDay = k; __vg.heatDraw();
    __vg.state.hoverDay = null; __vg.heatDraw();
    var after = ctx.getImageData(0, 0, cv.width, cv.height).data;
    var px = 0, mx = 0;
    for (var i = 0; i < before.length; i += 4) {
      var d = Math.max(Math.abs(before[i] - after[i]), Math.abs(before[i + 1] - after[i + 1]),
                       Math.abs(before[i + 2] - after[i + 2]), Math.abs(before[i + 3] - after[i + 3]));
      if (d) { px++; if (d > mx) mx = d; }
    }
    var lit = 0; __vg.heat.keys.forEach(function (key) { if (__vg.heat.days[key].n > 0.004) lit++; });
    return { px: px, max: mx, lit: lit, days: __vg.heat.keys.length, w: cv.width, h: cv.height }; })()`);
  await clickEye(p, g);
  await settle(p);
  const BAR = 2;
  // github#151 -- hiding and filtering crops the disc; the overview lights
  await settle(p);
  await toRest(p);
  return { ok: r.max <= BAR,
           detail: `hid ${g}: ${r.lit} of ${r.days} days lit; the band as painted vs repainted from its own state differs ` +
                   `in ${r.px} px (max ${r.max}/255, bar ${BAR}) of ${r.w}x${r.h}` };
}, { on: "all" });

check("plan parity at full vault", async (p) => {
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  const r = await p.j(`__vg.checkPlanParity()`);
  return { ok: !!r.parityOK, detail: `maxR ${r.staticMaxR} vs ${r.liveMaxR}, ${r.cellsStatic} cells` };
}, { on: "all" });

check("plan parity and zero-weight invariance with each folder hidden", async (p) => {
  const groups = await p.j(`(function(){ var g = []; __vg.graph.forEachNode(function(i,a){
    if (g.indexOf(a.folder) < 0) g.push(a.folder); }); return g; })()`);
  const bad = [];
  for (const g of groups) {
    await p.eval(`__vg.state.hidden.folder = {${JSON.stringify(g)}: true};
                  __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
    const r = await p.j(`{p: __vg.checkPlanParity().parityOK, z: __vg.checkZeroWeightInvariance().invariantOK}`);
    if (!r.p || !r.z) bad.push(`${g}${r.p ? "" : " parity"}${r.z ? "" : " zero-weight"}`);
  }
  // github#86, github#21 -- leave the page converged: two passes are the fixed point
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); __vg.applyLayout(false); void 0`);
  return { ok: bad.length === 0, detail: bad.length ? bad.join("; ") : `${groups.length} folders, all clean` };
}, { on: "all" });

// github#97
let hostilePages = null;
function hostileVaults() {
  if (hostilePages) return hostilePages;
  hostilePages = (async () => {
    const NAMES = ["constructor", "toString", "hasOwnProperty", "__proto__"];
    const root = mkdtempSync(join(tmpdir(), "vg-smoke-hostile-"));
    process.on("exit", () => { try { rmSync(root, { recursive: true, force: true }); } catch {} });
    const vault = (label, folders) => {
      const dir = join(root, label);
      mkdirSync(join(dir, ".obsidian"), { recursive: true });
      for (const f of folders) {
        mkdirSync(join(dir, f), { recursive: true });
        writeFileSync(join(dir, f, "Note.md"), "# Note\n\nA note in a folder named " + f + ".\n");
      }
      return { label, dir, folders };
    };
    const specs = NAMES.map((n) => vault(n, [n])).concat([
      vault("all-four-and-plain", NAMES.concat(["Plain"])),
      vault("empty", []),
      vault("plain", ["Plain"]),
    ]);
    return specs.map((s) => {
      const out = join(root, s.label + ".html");
      const b = spawnSync(process.execPath,
                          [join(HERE, "..", "src", "build-graph.mjs"), "--vault", s.dir, "--out", out],
                          { encoding: "utf8" });
      if (b.status !== 0) throw new Error("build-graph.mjs failed on " + s.label + ":\n" + (b.stderr || ""));
      return { ...s, url: pathToFileURL(out).href + "?rest" };
    });
  })();
  return hostilePages;
}

check("a folder named after an Object.prototype member still lays out", async (p, ctx) => {
  const home = await p.eval("location.href");
  const READY = "!!(window.__vg && __vg.heat && __vg.state.until === null)";
  const goto = async (url, budget) => {
    await p.send("Page.navigate", { url });
    for (const until = Date.now() + budget; ;) {
      const ok = await p.eval(`location.href === ${JSON.stringify(url)} && ${READY}`).catch(() => false);
      if (ok) return true;
      if (Date.now() > until) return false;
      await sleep(200);
    }
  };
  const firstLine = (e) => String(e).split("\n")[0];
  const pages = await hostileVaults();
  const mark = ctx.errors.length;
  const rows = [];
  let bad = 0, back = false, backMs = 0;
  try {
    for (const v of pages) {
      const before = ctx.errors.length;
      // github#105 -- a payload vault is 1-5 notes; it mounts in well under this
      const ready = await goto(v.url, 15000);
      if (ready && v.folders.indexOf("__proto__") >= 0) {
        await p.eval(`(function(){ var m = Object.create(null); m["__proto__"] = true;
                                   __vg.setFolderShown(m); __vg.applyHiddenDefaults(); })(); void 0`);
        await settle(p);
      }
      const r = ready ? await p.j(`(function(){
        var busy = document.getElementById("vg-busy");
        var n = 0, nonFinite = 0;
        __vg.graph.forEachNode(function (id, a) { n++; if (!isFinite(a.x) || !isFinite(a.y)) nonFinite++; });
        var groups = __vg.groupOrder().filter(function (g) { return __vg.groupCount(g) > 0; });
        var par = null, parErr = null;
        if (n) { try { par = __vg.checkPlanParity(); } catch (e) { parErr = e.message; } }
        return { busyHidden: !!(busy && busy.hidden), n: n, nonFinite: nonFinite, groups: groups,
                 shown: par ? par.shown : 0,
                 parity: par ? par.parityOK : (parErr ? "threw: " + parErr : null) };
      })()`) : null;
      const errs = ctx.errors.slice(before).map(firstLine);
      const want = v.folders.length;
      const ok = ready && !errs.length && r.busyHidden && r.n === want && r.nonFinite === 0 &&
                 (want === 0 ? r.groups.length === 0
                             : v.folders.every((f) => r.groups.indexOf(f) >= 0) &&
                               r.shown === want && r.parity === true);
      if (!ok) bad++;
      rows.push(`${ok ? "ok" : "FAIL"} ${v.label}: ` + (ready
        ? `${r.n}/${want} notes, ${r.shown} shown, groups [${r.groups.join(", ")}], ` +
          `busy ${r.busyHidden ? "hidden" : "SHOWN"}, parity ${r.parity}` +
          (errs.length ? `, threw: ${errs[0]}` : "")
        : "never ready" + (errs.length ? `: ${errs[0]}` : "")));
    }
  } finally {
    ctx.errors.splice(mark);
    // github#105 -- home is ?rest: a full re-mount, the size of the fixture
    // github#105 -- so it gets runOne's own first-load budget, not the payloads'
    const t0 = Date.now();
    back = await goto(home, 30000);
    backMs = Date.now() - t0;
    // github#113
    if (back) await settle(p, 20000);
  }
  const backSec = (backMs / 1000).toFixed(1);
  if (!back) throw new Error(`could not return to the fixture page at ${home} -- gave up after ${backSec}s`);
  return { ok: bad === 0,
           detail: `${pages.length - bad}/${pages.length} pages: ` + rows.join("; ") +
                   `; back in ${backSec}s` };
}, { clock: "real" });

check("the resting disc is on the lattice", async (p) => {
  await settle(p);
  const r = await p.j(`(function(){
    var plan = __vg.buildWedgePlan(false), band = {};
    plan.cells.forEach(function(c){ band[c.g] = c.inner; });
    var rad = {inner: [], outer: []};
    __vg.graph.forEachNode(function(id, a){
      if ((__vg.alpha[id] || 0) < 0.999) return;
      // github#86 -- ask the predicate the LAYOUT asks. graph.degree() is 0 for a satellite
      // too, whose links are drawn on hover only, and those dots are on the lattice like any
      // other; isOrphan() names the sunflower-packed notes this exclusion is actually about.
      if (__vg.isOrphan(id)) return;
      // github#86 -- the group the dot is DRAWN in, which is the grouping answer in either
      // dimension. Identical to a.folder while grouped by folder with unlinked notes joining
      // their folder, and right when either of those is not the case.
      (band[__vg.groupOf(id)] ? rad.inner : rad.outer).push(Math.hypot(a.x, a.y));
    });
    var lattice = function(rs){
      if (rs.length < 3) return {notes: rs.length, rows: 0, skipped: true};
      var seen = {}, d = [];
      rs.forEach(function(v){ var k = v.toFixed(3); if (!seen[k]) { seen[k] = 1; d.push(+k); } });
      d.sort(function(x, y){ return x - y; });
      if (d.length < 2) return {notes: rs.length, rows: d.length, spread: 0, even: true};
      var gaps = [];
      for (var i = 1; i < d.length; i++) gaps.push(d[i] - d[i - 1]);
      var lo = Math.min.apply(null, gaps), hi = Math.max.apply(null, gaps);
      // Half a graph unit. A real off-lattice radius is a fraction of a ROW -- 160 units
      // out here -- so anything genuinely wrong is orders of magnitude past this, and
      // float noise never reaches it.
      return {notes: rs.length, rows: d.length, gap: +lo.toFixed(3),
              spread: +(hi - lo).toFixed(4), even: (hi - lo) < 0.5};
    };
    return {inner: lattice(rad.inner), outer: lattice(rad.outer)};
  })()`);
  const bands = [["inner", r.inner], ["outer", r.outer]];
  const ok = bands.every(([, b]) => b.skipped || b.even);
  const detail = bands.map(([n, b]) => b.skipped
    ? `${n} ${b.notes} notes (too few to judge)`
    : `${n} ${b.rows} rows at ${b.gap}, spread ${b.spread}`).join("; ");
  return { ok, detail };
}, { on: "all" });

// github#186
check("no lit note is outside its band's static rails", async (p) => {
  await settle(p);
  const r = await p.j(`(function () {
    var gl = __vg.geomLock;
    if (!gl) return null;
    var UNIT = 160, INNER_SCALE = 0.8, INNER_FILL = 0.8;
    var rails = { i: { row0: gl.r0 * INNER_SCALE * UNIT,
                       top: (gl.r0 + (gl.rOuter - gl.r0) * INNER_FILL) * INNER_SCALE * UNIT },
                  o: { row0: gl.rOuter * UNIT, top: gl.maxR * UNIT } };
    var out = { i: { n: 0, lo: Infinity, hi: 0, worst: null }, o: { n: 0, lo: Infinity, hi: 0, worst: null } };
    __vg.graph.forEachNode(function (id, a) {
      if ((__vg.alpha[id] || 0) < 0.999) return;
      if (__vg.isOrphan(id) || __vg.isPinned(id)) return;
      var k = __vg.isInner(id) ? "i" : "o";
      var b = out[k], rr = Math.hypot(a.x, a.y);
      b.n++;
      if (rr < b.lo) b.lo = rr;
      if (rr > b.hi) b.hi = rr;
      var over = Math.max(rails[k].row0 - rr, rr - rails[k].top);
      if (!b.worst || over > b.worst.over) b.worst = { id: id, r: rr, over: over };
    });
    ["i", "o"].forEach(function (k) { if (out[k].lo === Infinity) out[k].lo = 0; });
    return { rails: rails, bands: out };
  })()`);
  if (!r) return { ok: true, detail: "NOT ASSERTED: no geometry lock on this page" };
  // github#186
  const TOL = 0.5;
  const parts = [], bad = [];
  for (const k of ["i", "o"]) {
    const b = r.bands[k], rail = r.rails[k];
    if (!b.n) { parts.push(`${k} empty`); continue; }
    const under = rail.row0 - b.lo, over = b.hi - rail.top;
    if (under > TOL) bad.push(`${k} reaches ${b.lo.toFixed(1)}, inside its row-0 rail ${rail.row0.toFixed(1)} by ${under.toFixed(1)}`);
    if (over > TOL) bad.push(`${k} reaches ${b.hi.toFixed(1)}, past its top rail ${rail.top.toFixed(1)} by ${over.toFixed(1)}`);
    parts.push(`${k} ${b.n} notes over ${b.lo.toFixed(0)}..${b.hi.toFixed(0)} in ${rail.row0.toFixed(0)}..${rail.top.toFixed(0)}`);
  }
  return { ok: !bad.length, detail: bad.length ? bad.join("; ") : parts.join("; ") };
}, { on: "all" });

// github#186
check("a resting wedge fills the arc its notes can", async (p) => {
  await settle(p);
  await p.eval("__vg.wedgeDebug(true); void 0").catch(() => {});
  await p.eval("__vg.relayout(); void 0").catch(() => {});
  await settle(p);
  const r = await p.j(`(function () {
    var UNIT = 160;
    var edges = __vg.wedgeEdges() || [];
    if (!edges.length) return null;
    var pos = {};
    __vg.graph.forEachNode(function (id, a) { pos[id] = { r: Math.hypot(a.x, a.y), th: Math.atan2(a.y, a.x) }; });
    var dotOf = function (id) {
      var d = __vg.renderer.getNodeDisplayData(id);
      return d && !d.hidden ? __vg.renderer.scaleSize(d.size) : 0;
    };
    var q0 = __vg.renderer.graphToViewport({ x: 0, y: 0 });
    var q1 = __vg.renderer.graphToViewport({ x: UNIT, y: 0 });
    var perPx = Math.hypot(q1.x - q0.x, q1.y - q0.y);
    perPx = perPx > 1e-3 ? UNIT / perPx : 0;
    var ang = function (a, b) { var d = b - a; while (d < 0) d += 360; while (d >= 360) d -= 360; return d; };
    var out = [];
    edges.forEach(function (w) {
      if (w.nStart == null || !(w.drawn > 0.2)) return;
      var mine = [];
      __vg.graph.forEachNode(function (id) {
        if (__vg.groupOf(id) !== w.g) return;
        if ((__vg.alpha[id] || 0) < 0.999) return;
        if (__vg.isOrphan(id) || __vg.isPinned(id)) return;
        if ((__vg.isInner(id) ? "i" : "o") !== w.band) return;
        mine.push(id);
      });
      if (!mine.length) return;
      // the RIM row is what draws the wedge's angular extent
      var rim = 0;
      mine.forEach(function (id) { if (pos[id].r > rim) rim = pos[id].r; });
      var row = mine.filter(function (id) { return Math.abs(pos[id].r - rim) < 1; });
      var n = row.length, dot = 0;
      row.forEach(function (id) { var d = dotOf(id) * perPx; if (d > dot) dot = d; });
      var arcLen = (w.drawn * Math.PI / 180) * rim;
      if (!(arcLen > 1e-6)) return;
      // n notes spread across the arc reach (n-1)/n of it, plus their own two half-dots
      var allow = Math.min(1, (n > 1 ? (n - 1) / n : 0) + 2 * dot / arcLen);
      out.push({ g: w.g, band: w.band, n: n, drawn: w.drawn,
                 cover: Math.min(1, ang(w.nEnd, w.nStart) / w.drawn), allow: allow, dot: dot, rim: rim });
    });
    return { wedges: out };
  })()`);
  await p.eval("__vg.wedgeDebug(false); void 0").catch(() => {});
  if (!r || !r.wedges.length) {
    return { ok: true, detail: "NOT ASSERTED: the wedge overlay recorded no cells on this page" };
  }
  const SLACK = 0.9;
  const short = r.wedges.filter((w) => w.cover < w.allow * SLACK)
                        .sort((a, b) => a.cover / a.allow - b.cover / b.allow);
  const worst = r.wedges.slice().sort((a, b) => a.cover / a.allow - b.cover / b.allow)[0];
  const detail = `${r.wedges.length} resting wedges; tightest ${worst.g} (${worst.band}, ${worst.n} in its rim row, ` +
    `${worst.drawn.toFixed(1)} deg): covers ${worst.cover.toFixed(2)} of the ${worst.allow.toFixed(2)} its notes allow` +
    (short.length ? `; ${short.length} under ${SLACK}x: ` +
      short.slice(0, 3).map((w) => `${w.g} ${w.cover.toFixed(2)}/${w.allow.toFixed(2)}`).join(", ") : "");
  return { ok: !short.length, detail };
}, { on: "all" });

// github#186, decisions/0017 -- the snake is only visible as its size gradient
check("the serpentine survives, in direction and in size", async (p) => {
  await settle(p);
  await p.eval("__vg.relayout(); void 0").catch(() => {});
  await settle(p);
  const r = await p.j(`(function () {
    var G = __vg.graph, R = __vg.renderer;
    var plan = __vg.buildWedgePlan(true, function (id) { return __vg.alpha[id] || 0; });
    var cells = [];
    plan.cells.forEach(function (c) {
      if (c.list.length < 6) return;
      var rows = {}, seq = [];
      c.list.forEach(function (id, rank) {
        var a = G.getNodeAttributes(id), d = R.getNodeDisplayData(id);
        if (!a || !d || d.hidden) return;
        var sw = Math.PI / 2 - Math.atan2(a.y, a.x);
        while (sw < 0) sw += 2 * Math.PI;
        var sl = c.slots.find(function (s) { return s.id === id; });
        var rec = { rank: rank, row: sl ? sl.row : -1, sw: sw, px: R.scaleSize(d.size) };
        seq.push(rec);
        (rows[rec.row] || (rows[rec.row] = [])).push(rec);
      });
      if (seq.length < 6) return;
      var dirs = [];
      Object.keys(rows).map(Number).sort(function (x, y) { return x - y; }).forEach(function (rw) {
        var L = rows[rw];
        if (L.length < 2) { dirs.push(0); return; }
        var up = 0, down = 0;
        for (var i = 1; i < L.length; i++) {
          var d0 = L[i].sw - L[i - 1].sw;
          if (d0 > Math.PI) d0 -= 2 * Math.PI;
          if (d0 < -Math.PI) d0 += 2 * Math.PI;
          if (d0 > 1e-6) up++; else if (d0 < -1e-6) down++;
        }
        dirs.push(up > down ? 1 : down > up ? -1 : 0);
      });
      var alt = 0, pairs = 0;
      for (var k = 1; k < dirs.length; k++) {
        if (dirs[k] && dirs[k - 1]) { pairs++; if (dirs[k] !== dirs[k - 1]) alt++; }
      }
      var conc = 0, disc = 0;
      for (var i2 = 0; i2 < seq.length; i2++) {
        for (var j = i2 + 1; j < seq.length; j++) {
          var dp = seq[j].px - seq[i2].px;
          if (dp < -1e-6) conc++; else if (dp > 1e-6) disc++;
        }
      }
      cells.push({ g: c.g, k: c.k, band: c.inner ? "i" : "o", n: seq.length,
                   alt: alt, pairs: pairs,
                   tau: (conc + disc) ? (conc - disc) / (conc + disc) : 0,
                   flat: !(conc + disc) });
    });
    return { cells: cells };
  })()`);
  if (!r || !r.cells.length) {
    return { ok: true, detail: "NOT ASSERTED: no cell on this page holds six notes" };
  }
  const cs = r.cells;
  const notes = cs.reduce((a, c) => a + c.n, 0);
  const pairs = cs.reduce((a, c) => a + c.pairs, 0);
  const alt = cs.reduce((a, c) => a + c.alt, 0);
  const spread = [];
  for (const c of cs) for (let i = 0; i < c.n; i++) spread.push(c.tau);
  spread.sort((a, b) => a - b);
  const wmed = spread[Math.floor(spread.length / 2)];
  const good = cs.filter((c) => c.tau >= 0.9).reduce((a, c) => a + c.n, 0);
  const share = good / notes;
  const bad = [];
  if (alt < pairs) {
    const off = cs.filter((c) => c.alt < c.pairs).slice(0, 3)
                  .map((c) => `${c.g} ${c.band} ${c.alt}/${c.pairs}`).join(", ");
    bad.push(`${pairs - alt} of ${pairs} adjacent row pairs run the same way: ${off}`);
  }
  if (wmed < 0.9) bad.push(`the note-weighted median cell reads tau ${wmed.toFixed(2)}, under 0.90`);
  if (share < 0.65) bad.push(`only ${(share * 100).toFixed(0)}% of notes sit in a cell with tau >= 0.9, under 65%`);
  const flat = cs.filter((c) => c.flat).reduce((a, c) => a + c.n, 0);
  const detail = `${cs.length} cells of 6+ notes (${notes} notes); direction alternates ${alt}/${pairs}; ` +
    `size falls along rank at tau ${wmed.toFixed(2)} note-weighted, ${(share * 100).toFixed(0)}% of notes in a cell at 0.90+` +
    (flat ? `; ${flat} notes draw one size (the pixel floor)` : "");
  return { ok: !bad.length, detail: bad.length ? bad.join("; ") + "  ||  " + detail : detail };
}, { on: "all" });

// github#202
check("no two resting dots overlap", async (p) => {
  await settle(p);
  const r = await p.j(`(function () {
    var R = __vg.renderer, ns = [], grid = {}, cell = 24, over = [], worst = Infinity;
    __vg.graph.forEachNode(function (id) {
      var d = R.getNodeDisplayData(id);
      if (!d || d.hidden || (__vg.alpha[id] || 0) < 0.999) return;
      var v = R.framedGraphToViewport({ x: d.x, y: d.y });
      var n = { id: id, x: v.x, y: v.y, r: R.scaleSize(d.size) };
      var k = Math.floor(n.x / cell) + "," + Math.floor(n.y / cell);
      (grid[k] || (grid[k] = [])).push(ns.length);
      ns.push(n);
    });
    ns.forEach(function (a, i) {
      var cx = Math.floor(a.x / cell), cy = Math.floor(a.y / cell);
      for (var dx = -1; dx <= 1; dx++) for (var dy = -1; dy <= 1; dy++) {
        (grid[(cx + dx) + "," + (cy + dy)] || []).forEach(function (j) {
          if (j <= i) return;
          var b = ns[j], gap = Math.hypot(a.x - b.x, a.y - b.y) - a.r - b.r;
          if (gap < worst) worst = gap;
          if (gap < 0) over.push(a.id + "/" + b.id + " " + gap.toFixed(2) + "px");
        });
      }
    });
    return { n: ns.length, over: over, worst: worst };
  })()`);
  const detail = `${r.n} dots; closest pair ${r.worst.toFixed(2)} px apart edge to edge`;
  return { ok: !r.over.length, detail: r.over.length ? `${r.over.length} pairs overlap: ${r.over.slice(0, 3).join(", ")}  ||  ${detail}` : detail };
}, { on: "all" });

check("band assignment obeys its two hard rules", async (p) => {
  const r = await p.j(`(function(){
    var plan = __vg.buildWedgePlan(false), band = {}, rows = {i: 0, o: 0};
    plan.cells.forEach(function(c){
      band[c.g] = c.inner;
      if (c.inner) { if (c.rows > rows.i) rows.i = c.rows; }
      else if (c.rows > rows.o) rows.o = c.rows;
    });
    var count = {};
    __vg.graph.forEachNode(function(id){ var g = __vg.groupOf(id); count[g] = (count[g]||0)+1; });
    // The PIN threshold, which is absolute -- not smallAt, which scales with the vault and
    // answers a different question (see PIN_BELOW in buildWedgePlan).
    var smallAt = 10;
    var strays = Object.keys(count).filter(function(g){ return !band[g] && count[g] < smallAt; });
    var rad = {i: [], o: []};
    __vg.graph.forEachNode(function(id, a){
      if ((__vg.alpha[id] || 0) < 0.999) return;
      (band[__vg.groupOf(id)] ? rad.i : rad.o).push(Math.hypot(a.x, a.y));
    });
    var t = function(v){ return v.length ? Math.max.apply(null, v) - Math.min.apply(null, v) : 0; };
    return { iRows: rows.i, oRows: rows.o, strays: strays,
             inner: Math.round(t(rad.i)), outer: Math.round(t(rad.o)),
             iN: rad.i.length, oN: rad.o.length,
             smallAt: Math.round(smallAt * 10) / 10 };
  })()`);
  if (!r.iN || !r.oN) return { ok: true, detail: `single band (${r.iN}/${r.oN}) — nothing to balance` };
  const ratio = r.outer ? r.inner / r.outer : 0;
  const rowsOk = r.iRows <= r.oRows;
  const noStrays = r.strays.length === 0;
  return {
    ok: noStrays,
    detail: `${r.iRows} inner rows / ${r.oRows} outer` + (rowsOk ? "" : "  <- INVERTED") +
            `; small folders outside (<${r.smallAt} notes): ` +
            (noStrays ? "none" : r.strays.join(", ")) +
            `; thickness ${r.inner}/${r.outer} = ${ratio.toFixed(2)} (target 0.55, best-effort)`
  };
}, { on: "all" });

// github#37, github#35
// github#21
check("layout matches its golden snapshot", async (p) => {
  const dd = await p.j("__vg.debugDump()");
  const vaultName = dd.vault.name;
  // github#86 -- tag-vault is the fourth, and the only one organised by tag
  // github#71 -- spec-vault is the fifth, and the only one not in name order
  const fixture = ["demo-vault", "test-vault", "shape-vault", "tag-vault", "spec-vault"]
    .find((f) => vaultName.startsWith(f + "-"));
  if (!fixture) {
    return { ok: true, detail: `NOT ASSERTED: "${vaultName}" is not one of the five named ` +
                                `fixtures -- no golden snapshot to compare against` };
  }
  const snapPath = join(ROOT, "scripts", "layout-snapshots", `${fixture}.json`);
  if (!existsSync(snapPath)) {
    return { ok: false, detail: `no snapshot at scripts/layout-snapshots/${fixture}.json -- ` +
                                 `run node scripts/update-layout-snapshots.mjs` };
  }
  const snap = JSON.parse(readFileSync(snapPath, "utf8"));
  // github#86 -- each golden records the dimension it was taken in
  const dim = snap.dim === "tag" ? "tag" : "folder";
  if (dim !== "folder") await p.eval(`__vg.setDim(${JSON.stringify(dim)}); void 0`);
  await p.eval(`__vg.relayout(); void 0`).catch(() => {});
  const r = await p.j(`(function(){
    var plan = __vg.buildWedgePlan(false), band = {};
    plan.cells.forEach(function(c){ band[c.g] = c.inner ? "inner" : "outer"; });
    var pos = {};
    __vg.graph.forEachNode(function(id, a){ pos[id] = [a.x, a.y]; });
    return { band: band, positions: pos };
  })()`);
  // github#113, decisions/0011-a-live-rebuild-retakes-the-geometry-lock-at-rest
  if (dim !== "folder") {
    await p.eval(`__vg.setDim("folder"); void 0`);
    await settle(p);
    await p.eval(`__vg.relayout(); void 0`);
    await settle(p);
  }

  const flipped = [];
  for (const f of Object.keys(snap.band)) {
    if (r.band[f] !== undefined && r.band[f] !== snap.band[f]) {
      flipped.push(`${f}: ${snap.band[f]} -> ${r.band[f]}`);
    }
  }
  const snapIds = new Set(Object.keys(snap.positions));
  const curIds = new Set(Object.keys(r.positions));
  const added = [...curIds].filter((id) => !snapIds.has(id));
  const removed = [...snapIds].filter((id) => !curIds.has(id));
  if (added.length || removed.length) {
    return {
      ok: false,
      detail: `the FIXTURE itself changed, not just the layout -- ${added.length} note(s) ` +
        `added, ${removed.length} removed since the snapshot was taken. Regenerate deliberately ` +
        `with node scripts/update-layout-snapshots.mjs if this fixture's generator changed on ` +
        `purpose (e.g. ${[...added, ...removed].slice(0, 3).join(", ")}${added.length + removed.length > 3 ? ", ..." : ""})`,
    };
  }
  const TOL = 0.1;
  let worst = null, moved = 0;
  for (const id of curIds) {
    const [sx, sy] = snap.positions[id];
    const [cx, cy] = r.positions[id];
    const d = Math.hypot(cx - sx, cy - sy);
    if (d <= TOL) continue;
    moved++;
    if (!worst || d > worst.d) {
      const sAngle = Math.atan2(sy, sx) * 180 / Math.PI;
      const cAngle = Math.atan2(cy, cx) * 180 / Math.PI;
      worst = { id, d, sr: Math.hypot(sx, sy), cr: Math.hypot(cx, cy), sAngle, cAngle };
    }
  }
  const ok = flipped.length === 0 && moved === 0;
  const parts = [`${curIds.size} notes checked against scripts/layout-snapshots/${fixture}.json` +
                 (dim === "folder" ? "" : `, grouped by ${dim}`)];
  parts.push(flipped.length ? `${flipped.length} folder(s) flipped band: ${flipped.join(", ")}` : "band unchanged");
  if (moved) {
    parts.push(`${moved} note(s) moved past ${TOL} units, worst is #${worst.id}: ` +
      `radius ${worst.sr.toFixed(1)} -> ${worst.cr.toFixed(1)}, ` +
      `angle ${worst.sAngle.toFixed(1)}° -> ${worst.cAngle.toFixed(1)}°`);
  } else {
    parts.push("positions unchanged");
  }
  return { ok, detail: parts.join("; ") };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: "all", leaves: ["state.hidden"] });

/* ---------------------------------------------------- github#86, design/0015 */

check("tags: folders is the default, and the switch is in the group list's own heading",
async (p) => {
  const r = await p.j(`(function(){
    var sel = document.querySelector("#vg-dim");
    var btns = sel ? Array.prototype.slice.call(sel.querySelectorAll("button[data-dim]")) : [];
    var on = btns.filter(function (b) { return b.getAttribute("aria-pressed") === "true"; });
    var txt = function (b, sel2) { var e = b.querySelector(sel2); return e ? e.textContent : ""; };
    return { dim: __vg.state.dim, has: !!sel, value: on.length === 1 ? on[0].getAttribute("data-dim") : null,
             options: btns.map(function (b) { return b.getAttribute("data-dim") + ":" + txt(b, ".dimnm"); }),
             // github#86 -- the count lives inside each side, so both are visible before a switch
             counts: btns.map(function (b) { return b.getAttribute("data-dim") + ":" + txt(b, ".dimct"); }),
             mine: on.length === 1 ? txt(on[0], ".dimct") : "",
             full: btns.length === 2 && Math.abs(btns[0].getBoundingClientRect().width -
                                                 btns[1].getBoundingClientRect().width) < 2 &&
                   Math.abs(sel.getBoundingClientRect().width -
                            sel.parentElement.getBoundingClientRect().width) < 26,
             groups: __vg.groupOrder().length };
  })()`);
  if (!r.has) return { ok: false, detail: "no #vg-dim in the group list heading" };
  const wanted = "folder:Folders,tag:Tags";
  const everyCount = r.counts.every((c) => /:\(\d+\)$/.test(c));
  const ok = r.dim === "folder" && r.value === "folder" &&
             r.options.join(",") === wanted && r.mine === "(" + r.groups + ")" &&
             everyCount && r.full;
  return {
    ok,
    detail: `dim ${r.dim}, pressed ${r.value}, sides [${r.options.join(" | ")}]` +
            (r.options.join(",") === wanted ? "" : ` <- wanted ${wanted}`) +
            `, counts [${r.counts.join(" | ")}]` + (everyCount ? "" : " <- a side carries no count") +
            `, pressed side reads ${r.mine} for ${r.groups} groups` +
            (r.full ? ", both sides full width" : " <- the two sides are not equal and full width"),
  };
}, { on: "all" });

check("tags: small tags keep separate wedges and interrupted defaults retain note identity", groupingRegressionCheck, { clock: "real" });

check("tags: every note is filed in exactly one wedge, in either dimension", async (p) => {
  const r = await p.j(`(function(){
    var look = function () {
      var plan = __vg.buildWedgePlan(false), members = 0, seen = {}, twice = 0;
      plan.cells.forEach(function (c) {
        c.list.forEach(function (id) { if (seen[id]) twice++; seen[id] = 1; members++; });
      });
      var summed = 0;
      __vg.groupOrder().forEach(function (g) { summed += __vg.groupCount(g); });
      return { members: members, twice: twice, summed: summed, cells: plan.cells.length,
               groups: __vg.groupOrder().length };
    };
    var nodes = __vg.graph.nodes().length;
    var pinned = __vg.state.pinned.length;
    var folder = look();
    __vg.setDim("tag");
    var tag = look();
    // D-1 -- the first tag listed files the note, and a note with none goes to (untagged).
    // (unlinked) is the one legitimate exception: that setting moves a note out of its group
    // in either dimension.
    var misfiled = [], untagged = 0, noTag = 0, multi = 0;
    __vg.graph.forEachNode(function (id, a) {
      var tags = a.tags || [];
      if (!tags.length) noTag++;
      if (tags.length > 1) multi++;
      var want = tags.length ? String(tags[0]).split("/")[0] : "(untagged)";
      var got = __vg.groupOf(id);
      if (got === "(untagged)") untagged++;
      if (got !== want && got !== "(unlinked)") {
        if (misfiled.length < 4) misfiled.push(id + ": " + got + " not " + want);
      }
    });
    __vg.setDim("folder");
    return { nodes: nodes, pinned: pinned, folder: folder, tag: tag,
             misfiled: misfiled, untagged: untagged, noTag: noTag, multi: multi };
  })()`);
  // github#86 -- the hub holds pinned notes, which are not plan members
  const want = r.nodes - r.pinned;
  const ok = r.folder.members === want && r.tag.members === want &&
             !r.folder.twice && !r.tag.twice &&
             r.folder.summed === r.nodes && r.tag.summed === r.nodes &&
             !r.misfiled.length;
  return {
    ok,
    detail: `${r.nodes} notes: folder ${r.folder.members} members in ${r.folder.cells} cells / ` +
            `${r.folder.groups} groups, tag ${r.tag.members} in ${r.tag.cells} / ${r.tag.groups}` +
            ` (wanted ${want} each, counts sum to ${r.folder.summed}/${r.tag.summed})` +
            `; ${r.noTag} notes carry no tag and ${r.untagged} are filed (untagged)` +
            `; ${r.multi} carry more than one` +
            (r.folder.twice + r.tag.twice ? `; ${r.folder.twice + r.tag.twice} note(s) in TWO cells` : "") +
            (r.misfiled.length ? `; MISFILED ${r.misfiled.join(", ")}` : ""),
  };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: "all", leaves: ["state.hidden"] });

check("tags: the switch lands where a fresh relayout would, and comes home exactly",
async (p) => {
  await settle(p);
  const r = await p.j(`(function(){
    var pos = function () {
      var o = {}; __vg.graph.forEachNode(function (id, a) { o[id] = [a.x, a.y]; }); return o;
    };
    var drift = function (a, b) {
      var moved = 0, worst = 0, who = "";
      Object.keys(a).forEach(function (id) {
        var d = Math.hypot(b[id][0] - a[id][0], b[id][1] - a[id][1]);
        if (d > 0.1) moved++;
        if (d > worst) { worst = d; who = id; }
      });
      return { moved: moved, worst: +worst.toFixed(3), who: who };
    };
    // github#86 -- a switch keeps the rings; only a hard relayout re-derives them, in whatever
    // dimension is on screen. So "fresh" here is the fixed point inside the kept rings: two
    // layout passes, not a relayout.
    var boot = pos();
    __vg.setDim("tag");
    var landed = pos();
    __vg.applyLayout(false); __vg.applyLayout(false);
    var fresh = pos();
    __vg.setDim("folder");
    var home = pos();
    __vg.applyLayout(false); __vg.applyLayout(false);
    var homeFresh = pos();
    return { tag: drift(landed, fresh), folder: drift(home, homeFresh),
             trip: drift(boot, home), n: Object.keys(boot).length };
  })()`);
  // github#86, design/0015 -- room and position are a fixed point
  const ok = !r.tag.moved && !r.folder.moved && !r.trip.moved;
  return {
    ok,
    detail: `${r.n} notes: landing vs a fresh relayout -- tag ${r.tag.moved} moved ` +
            `(worst ${r.tag.worst}), folder ${r.folder.moved} (worst ${r.folder.worst}); ` +
            `round trip ${r.trip.moved} moved (worst ${r.trip.worst}` +
            (r.trip.who ? `, #${r.trip.who}` : "") + ")",
  };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: "all", leaves: ["state.hidden"] });

check("tags: a dot in the disc being left keeps its colour until it has faded", async (p) => {
  // github#151 -- the Tags button persists the dimension, setDim() does not
  const storedWas = await storeSnap(p);
  await clearRange(p);
  await settle(p);
  await camSettle(p);
  // github#86, design/0015 -- the erase edge fades a dot where it stands, in its colour
  const n = await p.j(`(function(){
    var b = {};
    __vg.graph.forEachNode(function (id, a) {
      if ((__vg.alpha[id] || 0) <= 0.004) return;
      b[id] = { c: __vg.nodeColor(id), g: __vg.groupOf(id), x: a.x, y: a.y };
    });
    window.__smokeLeft = b;
    // github#86 -- and the legend's rows as they stand: swatch class, swatch fill, count text
    var rows = {};
    Array.prototype.forEach.call(document.querySelectorAll("#vg-legend .lgr[data-row]"), function (r) {
      var sw = r.querySelector(".sw"), ct = r.querySelector(".ct");
      rows[r.getAttribute("data-row")] = { sw: sw ? sw.className : "", fill: sw ? sw.style.background : "", ct: ct ? ct.textContent : "" };
    });
    window.__smokeRows = rows;
    var side = document.querySelector('#vg-dim button[data-dim="tag"]');
    if (!side) return -1;
    side.click();
    return Object.keys(b).length;
  })()`);
  if (n < 0) return { ok: false, detail: "no #vg-dim to switch with" };
  let samples = 0, worstFrame = 0, dotFrames = 0, standingFrames = 0, example = "", rowFrames = 0, rowExample = "";
  const t0 = Date.now();
  for (;;) {
    const s = await p.j(`(function(){
      var b = window.__smokeLeft, standing = 0, wrong = 0, ex = "";
      Object.keys(b).forEach(function (id) {
        // a dot that has left stands in its final seat, under its new group
        var a = __vg.graph.getNodeAttributes(id);
        if (__vg.groupOf(id) !== b[id].g || a.standIn) return;
        if ((__vg.alpha[id] || 0) <= 0.004) return;
        standing++;
        var c = __vg.nodeColor(id);
        if (c !== b[id].c) { wrong++; if (!ex) ex = "#" + id + " " + b[id].c + " -> " + c; }
      });
      // a leaving row is the row it was: same swatch class and fill, same count
      var rowsWrong = 0, rowEx = "";
      Array.prototype.forEach.call(document.querySelectorAll("#vg-legend .lgr[data-old]"), function (r) {
        var was = window.__smokeRows[r.getAttribute("data-row")]; if (!was) return;
        var sw = r.querySelector(".sw"), ct = r.querySelector(".ct");
        var now = { sw: sw ? sw.className : "", fill: sw ? sw.style.background : "", ct: ct ? ct.textContent : "" };
        if (now.sw !== was.sw || now.fill !== was.fill || now.ct !== was.ct) { rowsWrong++; if (!rowEx) rowEx = r.getAttribute("data-row") + ": " + JSON.stringify(was) + " -> " + JSON.stringify(now); }
      });
      return { standing: standing, wrong: wrong, ex: ex, rowsWrong: rowsWrong, rowEx: rowEx, busy: __vg.demo.busy() };
    })()`);
    samples++;
    standingFrames += s.standing;
    dotFrames += s.wrong;
    rowFrames += s.rowsWrong;
    if (s.rowsWrong && !rowExample) rowExample = s.rowEx;
    if (s.wrong > worstFrame) { worstFrame = s.wrong; example = s.ex; }
    if (!s.busy && samples > 3) break;
    if (Date.now() - t0 > 20000) break;
  }
  await p.j(`(function(){ delete window.__smokeLeft; delete window.__smokeRows; __vg.setDim("folder"); return true; })()`);
  await settle(p);
  await camSettle(p);
  // github#151
  await storeBack(p, storedWas);
  return {
    ok: dotFrames === 0 && rowFrames === 0 && samples > 3 && standingFrames > 0,
    detail: `${n} dots standing in the folder disc, ${samples} samples over the switch: ` +
            `${dotFrames} of ${standingFrames} standing dot-frames in a colour other than the one they had` +
            (worstFrame ? ` (worst frame ${worstFrame}, e.g. ${example})` : "") +
            `; ${rowFrames} leaving-row-frames with a swatch or count other than the row's` +
            (rowExample ? ` (e.g. ${rowExample})` : ""),
  };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: WALK, clock: "real", leaves: ["state.hidden"] });

check("tags: a note one disc hides and the other shows arrives with the fill edge", async (p) => {
  const foldWas = await p.j("__vg.foldSwitch");
  try {
  await p.eval("__vg.foldSwitch = false; void 0");
  // github#151 -- the Tags button persists the dimension, setDim() does not
  const storedWas = await storeSnap(p);
  await clearRange(p);
  await settle(p);
  await camSettle(p);
  // github#86, design/0015 -- hide one folder in the folder disc only
  // github#86 -- in the tag disc those notes ARRIVE with the fill edge
  const pick = await p.j(`(function(){
    var gs = __vg.groupOrder().map(function (g) { return { g: g, n: __vg.groupCount(g) }; })
      .filter(function (x) { return x.n >= 3 && !__vg.isArchiveGroup(x.g); })
      .sort(function (x, y) { return x.n - y.n; });
    return gs.length ? gs[0] : null; })()`);
  if (!pick) return { ok: true, detail: "no folder with three or more notes to hide -- nothing to switch" };
  const eye = async (g) => p.j(`(function(){
    var b = document.querySelector('[data-eye="' + ${JSON.stringify(g)}.replace(/"/g, '\\"') + '"]');
    if (!b) return false; b.click(); return true; })()`);
  if (!(await eye(pick.g))) return { ok: false, detail: `no eye toggle for ${pick.g}` };
  await settle(p);
  await camSettle(p);
  const n = await p.j(`(function(){
    var hid = [], b = {};
    __vg.graph.forEachNode(function (id, a) {
      if ((__vg.alpha[id] || 0) > 0.004) { b[id] = { g: __vg.groupOf(id), x: a.x, y: a.y }; return; }
      if (__vg.groupOf(id) === ${JSON.stringify(pick.g)} && !a.dupOf) hid.push(id);
    });
    window.__smokeHid = { hid: hid, b: b, blade: __vg.handBlade };
    var nodes = __vg.graph.order;
    document.querySelector('#vg-dim button[data-dim="tag"]').click();
    // the very same tick: nothing hidden may be lit yet
    var litNow = hid.filter(function (id) { return (__vg.alpha[id] || 0) > 0.004; }).length;
    return { hid: hid.length, litNow: litNow, nodes: nodes };
  })()`);
  let samples = 0, litEnd = 0, ahead = 0, first = "", standInsPeak = 0, nodesEnd = 0;
  const t0 = Date.now();
  for (;;) {
    const s = await p.j(`(function(){
      var H = window.__smokeHid, D = 180 / Math.PI, TWO = 2 * Math.PI;
      var sweep = function (a) { return (Math.PI / 2 - Math.atan2(a.y, a.x) + 2 * TWO) % TWO; };
      // the cascade reports the erase edge's angle; the fill edge trails it by the blade, and
      // an arrival sits at its final seat -- so a lit note's seat is behind the fill edge. The
      // inner ring sweeps the other way round, so its bearings read mirrored.
      var hand = __vg.lastCascade().handDeg;
      var fill = typeof hand === "number" ? Math.max(0, Math.min(360, hand - H.blade)) : null;
      var lit = 0, ahead = 0, ex = "";
      H.hid.forEach(function (id) {
        if ((__vg.alpha[id] || 0) <= 0.004) return;
        lit++;
        if (fill === null) return;
        var b = sweep(__vg.graph.getNodeAttributes(id)) * D;
        if (__vg.isInner(id)) b = (360 - b) % 360;
        if (b > fill + 6 && b < 354 && fill < 354) { ahead++; if (!ex) ex = "#" + id + " at " + b.toFixed(0) + " deg with the fill edge at " + fill.toFixed(0); }
      });
      return { lit: lit, ahead: ahead, ex: ex, busy: __vg.demo.busy(), nodes: __vg.graph.order, standIns: __vg.standIns().length };
    })()`);
    samples++;
    ahead += s.ahead;
    if (s.ahead && !first) first = s.ex;
    litEnd = s.lit;
    if (s.standIns > standInsPeak) standInsPeak = s.standIns;
    nodesEnd = s.nodes;
    if (!s.busy && samples > 3) break;
    if (Date.now() - t0 > 20000) break;
  }
  // github#86 -- stand-ins draw the arriving disc; every one goes home
  const left = await p.j(`__vg.standIns().length`);
  await p.j(`(function(){ delete window.__smokeHid; __vg.setDim("folder"); return true; })()`);
  await settle(p);
  await eye(pick.g);
  await settle(p);
  await camSettle(p);
  // github#151
  await storeBack(p, storedWas);
  return {
    ok: n.litNow === 0 && ahead === 0 && litEnd === n.hid && samples > 3 && left === 0 && nodesEnd === n.nodes,
    detail: `${pick.g} (${n.hid} notes) hidden in the folder disc: ${n.litNow} lit at the switch itself, ` +
            `${ahead} lit ahead of the fill edge over ${samples} samples` +
            (first ? ` (first: ${first})` : "") + `, ${litEnd} of ${n.hid} lit at the end; ` +
            `${standInsPeak} stand-ins drawn, ${left} left behind, ${nodesEnd} of ${n.nodes} nodes after`,
  };
  } finally { await p.eval(`__vg.foldSwitch = ${JSON.stringify(foldWas)}; void 0`); }
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: WALK, clock: "real", leaves: ["state.hidden"] });

// github#186, design/0015
check("tags: parallel Refresh preserves link-based sizes during and after the switch", async (p) => {
  const storedWas = await storeSnap(p), foldWas = await p.j("__vg.foldSwitch");
  await clearRange(p); await settle(p);
  try {
    await p.eval("__vg.foldSwitch = true; void 0");
    return await dimensionSizingCheck(p);
  } finally {
    await p.eval(`__vg.setDim("folder"); __vg.foldSwitch = ${JSON.stringify(foldWas)}; void 0`);
    await settle(p); await storeBack(p, storedWas);
  }
}, { on: ["demo-vault", "shape-vault", "tag-vault", "spec-vault"], clock: "real", leaves: ["state.hidden"] });

check("tags: parallel Refresh reverses the old disc and builds the new disc", async (p) => {
  const storedWas = await storeSnap(p), foldWas = await p.j("__vg.foldSwitch");
  await clearRange(p); await settle(p);
  try {
    await p.eval("__vg.foldSwitch = true; void 0");
    return await dimensionRefreshCheck(p);
  } finally {
    await p.eval(`__vg.setDim("folder"); __vg.foldSwitch = ${JSON.stringify(foldWas)}; void 0`);
    await settle(p); await storeBack(p, storedWas);
  }
}, { on: ["demo-vault", "shape-vault", "tag-vault", "spec-vault"], clock: "real", leaves: ["state.hidden"] });

// github#186, design/0015
check("tags: hiding the tab midway through a fold releases its temporary state", async (p) => {
  const storedWas = await storeSnap(p);
  const foldWas = await p.j("__vg.foldSwitch");
  await settle(p);
  try {
    await p.eval('__vg.setDim("folder"); __vg.foldSwitch = true; void 0');
    await p.eval('document.querySelector(\'#vg-dim button[data-dim="tag"]\').click(); void 0');
    await sleep(500);
    const r = await p.j(`(function () {
      var running = __vg.foldActive && __vg.demo.busy(), before = __vg.standIns().length;
      var descriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
      try {
        Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      } finally {
        if (descriptor) Object.defineProperty(document, "visibilityState", descriptor);
        else delete document.visibilityState;
      }
      var settled = {}, drift = 0;
      __vg.graph.forEachNode(function (id, a) { settled[id] = { x: a.x, y: a.y }; });
      __vg.applyLayout(false); __vg.applyLayout(false);
      __vg.graph.forEachNode(function (id, a) {
        var b = settled[id]; drift = Math.max(drift, Math.hypot(a.x - b.x, a.y - b.y));
      });
      return { running: running, before: before, after: __vg.standIns().length,
        active: __vg.foldActive, busy: __vg.demo.busy(), drift: drift };
    })()`);
    return { ok: r.running && r.before > 0 && r.after === 0 && !r.active && !r.busy && r.drift < 0.5,
      detail: `running ${r.running}; stand-ins ${r.before} -> ${r.after}; active ${r.active}; ` +
        `busy ${r.busy}; relayout ${r.drift.toFixed(3)}` };
  } finally {
    await p.eval(`__vg.setDim("folder"); __vg.foldSwitch = ${JSON.stringify(foldWas)}; void 0`);
    await settle(p);
    await storeBack(p, storedWas);
  }
}, { clock: "real", leaves: ["state.hidden"] });

check("tags: the two buckets stay out of the hue rotation and sort last", async (p) => {
  const r = await p.j(`(function(){
    __vg.setDim("tag");
    var order = __vg.groupOrder();
    var slots = {};
    order.forEach(function (g) { slots[g] = __vg.slotOf(g); });
    var tail = order.slice(-2);
    var hues = order.filter(function (g) { return g.charAt(0) !== "("; })
                    .map(function (g) { return __vg.slotOf(g); });
    var dup = {}, repeats = 0;
    hues.forEach(function (s) { if (dup[s]) repeats++; dup[s] = 1; });
    __vg.setDim("folder");
    return { order: order, tail: tail, slots: slots, hues: hues, repeats: repeats,
             untagged: slots["(untagged)"], unlinked: slots["(unlinked)"] };
  })()`);
  const hasUntagged = r.order.indexOf("(untagged)") >= 0;
  if (!hasUntagged) {
    return { ok: true, detail: `NOT ASSERTED: every note on this vault carries a tag, ` +
                               `so there is no (untagged) bucket to place` };
  }
  // github#86 -- D-2: neither bucket is a group anyone chose
  const ok = r.tail.join(",") === "(untagged),(unlinked)" &&
             r.untagged === "g11" && r.unlinked === "g11";
  return {
    ok,
    detail: `${r.order.length} groups, last two [${r.tail.join(", ")}]; (untagged) slot ` +
            `${r.untagged}, (unlinked) ${r.unlinked} (both want the archive grey g11); ` +
            `${r.hues.length} real tags take ${r.hues.length - r.repeats} distinct slots`,
  };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: "all", leaves: ["state.hidden"] });

check("tags: each dimension keeps its own hidden and collapsed state", async (p) => {
  const r = await p.j(`(function(){
    var live = function () {
      var h = __vg.state.hidden[__vg.state.dim] || {};
      return Object.keys(h).filter(function (k) { return h[k]; }).sort();
    };
    var hideFirst = function () {
      var g = __vg.groupOrder().filter(function (x) { return __vg.groupCount(x) > 0; })[0];
      var h = __vg.state.hidden[__vg.state.dim] || (__vg.state.hidden[__vg.state.dim] = {});
      h[g] = true;
      __vg.state.hiddenSub[g + "/"] = true;
      return g;
    };
    var folderHid = hideFirst();
    var folderBefore = live();
    var folderSubBefore = Object.keys(__vg.state.hiddenSub).sort();
    __vg.setDim("tag");
    var tagFresh = live();
    var tagSubFresh = Object.keys(__vg.state.hiddenSub).sort();
    var tagHid = hideFirst();
    var tagAfter = live();
    __vg.setDim("folder");
    var folderAgain = live();
    var folderSubAgain = Object.keys(__vg.state.hiddenSub).sort();
    __vg.setDim("tag");
    var tagAgain = live();
    // github#113
    __vg.state.hidden.tag = {};
    __vg.state.hiddenSub = {};
    __vg.setDim("folder");
    __vg.state.hidden.folder = {};
    __vg.state.hiddenSub = {};
    __vg.relayout();
    return { folderHid: folderHid, tagHid: tagHid,
             folderBefore: folderBefore, folderAgain: folderAgain,
             folderSubBefore: folderSubBefore, folderSubAgain: folderSubAgain,
             tagFresh: tagFresh, tagSubFresh: tagSubFresh,
             tagAfter: tagAfter, tagAgain: tagAgain };
  })()`);
  const ok = r.tagFresh.length === 0 && r.tagSubFresh.length === 0 &&
             r.folderAgain.join(",") === r.folderBefore.join(",") &&
             r.folderSubAgain.join(",") === r.folderSubBefore.join(",") &&
             r.tagAgain.join(",") === r.tagAfter.join(",");
  return {
    ok,
    detail: `hid ${r.folderHid} by folder and ${r.tagHid} by tag; the tag list opened with ` +
            `${r.tagFresh.length} hidden and ${r.tagSubFresh.length} hidden sub-wedges; ` +
            `folder came back [${r.folderBefore.join(" ")}] -> [${r.folderAgain.join(" ")}], ` +
            `subs ${r.folderSubBefore.length} -> ${r.folderSubAgain.length}; ` +
            `tag came back [${r.tagAfter.join(" ")}] -> [${r.tagAgain.join(" ")}]`,
  };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: "all", leaves: ["state.hidden"] });

check("tags: a nested tag earns a sub-wedge, exactly as a subfolder does", async (p) => {
  const r = await p.j(`(function(){
    __vg.setDim("tag");
    var order = __vg.groupOrder();
    /** groups whose tags nest: area -> [health, finance, career] */
    var families = {};
    order.forEach(function (g) {
      var s = __vg.subOrderOf(g).filter(function (x) { return x !== ""; });
      if (s.length > 1) families[g] = s;
    });
    var names = Object.keys(families);
    if (!names.length) { __vg.setDim("folder"); return { none: true }; }
    var g = names[0];
    var plan = __vg.buildWedgePlan(false);
    var cells = 0;
    plan.cells.forEach(function (c) { if (c.g === g) cells++; });
    // the tint ladder: design/0003, a hue+lightness step per sub-wedge inside the family
    var shades = families[g].map(function (sb) { return __vg.subColorOf(g, sb); });
    var distinct = {};
    shades.forEach(function (h) { if (h) distinct[h] = 1; });
    // the legend nests it, and a depth-2 tag appears a level below its parent
    var tw = document.querySelector('#vg-legend [data-tw="' + g + '"]');
    var twisty = !!tw;
    var deeper = [];
    if (tw) {
      tw.click();
      var kids = Array.prototype.map.call(
        document.querySelectorAll('#vg-legend [data-twp]'),
        function (b) { return b.getAttribute("data-twp"); });
      kids.forEach(function (k) {
        var b = document.querySelector('#vg-legend [data-twp="' + k + '"]');
        if (b) b.click();
      });
      deeper = Array.prototype.map.call(
        document.querySelectorAll('#vg-legend [data-hpath]'),
        function (b) { return b.getAttribute("data-hpath"); })
        .filter(function (k) { return k.split("/").length > 2; });
      if (tw) tw.click();
    }
    __vg.setDim("folder");
    return { g: g, subs: families[g], families: names.length, cells: cells,
             shades: shades, distinct: Object.keys(distinct).length,
             twisty: twisty, deeper: deeper };
  })()`);
  if (r.none) {
    return { ok: true, detail: `NOT ASSERTED: no tag on this vault nests -- only the ` +
                               `tag-organised fixture carries an a/b tag` };
  }
  // github#86 -- D-3: a sub-wedge per child, with its own tint
  const ok = r.cells === r.subs.length && r.distinct === r.subs.length && r.twisty;
  return {
    ok,
    detail: `${r.families} nesting tag(s); ${r.g} holds [${r.subs.join(", ")}] and is drawn ` +
            `as ${r.cells} cell(s) with ${r.distinct} distinct tints (${r.shades.join(" ")})` +
            `; the legend gives it a twisty ${r.twisty ? "yes" : "NO"}` +
            (r.deeper.length ? `, and a depth-2 tag nests below it: ${r.deeper.join(", ")}`
                             : "; no depth-2 tag was reachable"),
  };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: "all", leaves: ["state.hidden"] });

check("arc: a plan over the whole circle is the resting disc, and over half of it stays in half",
async (p) => {
  await settle(p);
  const r = await p.j(`(function(){
    var TWO = 2 * Math.PI;
    var sweep = function (x, y) { return ((Math.PI / 2 - Math.atan2(y, x)) % TWO + TWO) % TWO; };
    var rest = {}, ids = [];
    __vg.graph.forEachNode(function (id, a) {
      if ((__vg.alpha[id] || 0) > 0.5 && !__vg.isOrphan(id)) { rest[id] = [a.x, a.y]; ids.push(id); }
    });
    var full = __vg.arcLayout(0, TWO) || {};
    var off = 0, worst = 0;
    ids.forEach(function (id) { var q = full[id]; if (!q) { off++; return; }
      var d = Math.hypot(q.x - rest[id][0], q.y - rest[id][1]); if (d > 0.1) off++; if (d > worst) worst = d; });
    var half = __vg.arcLayout(0, Math.PI) || {};
    var inside = 0, outside = 0, worstOut = 0;
    ids.forEach(function (id) { var q = half[id]; if (!q) { outside++; return; }
      var sw = sweep(q.x, q.y);
      if (sw <= Math.PI + 0.02) inside++; else { outside++; worstOut = Math.max(worstOut, sw - Math.PI); } });
    // and the disc on screen is untouched by either question
    var moved = 0;
    __vg.graph.forEachNode(function (id, a) { var h = rest[id]; if (h && Math.hypot(a.x - h[0], a.y - h[1]) > 0.1) moved++; });
    return { n: ids.length, off: off, worst: +worst.toFixed(3), inside: inside, outside: outside,
             worstOut: +(worstOut * 180 / Math.PI).toFixed(2), moved: moved };
  })()`);
  // github#86, design/0015 -- the arc-bounded planner behind the dimension switch
  const ok = r.off === 0 && r.outside === 0 && r.moved === 0;
  return {
    ok,
    detail: `${r.n} ring notes: over [0, 2pi] ${r.off} sit off the resting disc (worst ${r.worst}); ` +
            `over [0, pi] ${r.inside} inside the half and ${r.outside} outside` +
            (r.outside ? ` (worst ${r.worstOut} deg over)` : "") +
            `; the disc on screen moved ${r.moved}`,
  };
}, { on: "all" });

check("tags: each grouping keeps its own colours, and the settings tabs reach both", async (p) => {
  // github#151, github#186
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    // github#86, design/0015 -- the panel is opened on the FOLDER disc and switched to the Tags
    // tab: its rows are the tag dimension's, a pin lands in the tag map, and the folder map, the
    // folder disc's order and its colours are all untouched.
    var gear = document.querySelector("#vg-gear");
    if (!gear || gear.hidden) return { none: true };
    if (document.querySelector("#vg-settings").hidden) gear.click();
    var tabs = Array.prototype.map.call(document.querySelectorAll("#vg-setbody [data-setdim]"),
      function (b) { return b.getAttribute("data-setdim"); });
    var folderRows = document.querySelectorAll("#vg-setbody .scr:not(.scrsub)").length;
    var foldersBefore = __vg.groupOrder().slice();
    var coloursBefore = foldersBefore.map(function (g) { return __vg.colorOf(g); }).join(",");

    var tagTab = document.querySelector("#vg-setbody [data-setdim='tag']");
    if (!tagTab) return { none: true };
    tagTab.click();
    var rows = Array.prototype.slice.call(document.querySelectorAll("#vg-setbody .scr:not(.scrsub)"));
    var names = rows.map(function (r) { var n = r.querySelector(".nm"); return n ? n.textContent : ""; });
    var tagNames = __vg.groupsOf("tag").map(function (g) { return g.name; });

    var pinned = "", key = "";
    if (rows.length) {
      var sw = rows[0].querySelectorAll("[data-fc]");
      for (var i = 0; i < sw.length; i++) {
        if (sw[i].getAttribute("data-key")) {
          pinned = rows[0].querySelector(".nm").textContent;
          key = sw[i].getAttribute("data-key");
          sw[i].click();
          break;
        }
      }
    }
    var appliedOnTagDisc = "";
    if (pinned) { __vg.setDim("tag"); appliedOnTagDisc = __vg.slotOf(pinned); __vg.setDim("folder"); }
    var out = {
      tabs: tabs, dim: __vg.state.dim, folderRows: folderRows, tagRows: rows.length,
      namesMatch: names.length > 0 && names.join("|") === tagNames.join("|"),
      pinned: pinned, key: key,
      inTagMap: pinned ? (__vg.tagColors[pinned] || "") : "",
      folderMapSize: Object.keys(__vg.folderColors).length,
      appliedOnTagDisc: appliedOnTagDisc,
      foldersSame: __vg.groupOrder().join(",") === foldersBefore.join(","),
      colourSame: __vg.groupOrder().map(function (g) { return __vg.colorOf(g); }).join(",") === coloursBefore
    };
    if (pinned) __vg.setTagColors({});
    document.querySelector("#vg-setbody [data-setdim='folder']").click();
    gear.click();
    return out;
  })()`);
  await storeBack(p, storedWas);
  if (r.none) return { ok: true, detail: "no settings panel on this host -- the plugin owns it" };
  const ok = r.tabs.join(",") === "folder,tag" && r.dim === "folder" && r.tagRows > 0 &&
             r.namesMatch && r.folderMapSize === 0 && r.foldersSame && r.colourSame &&
             (!r.pinned || (r.inTagMap === r.key && r.appliedOnTagDisc === r.key));
  return {
    ok,
    detail: `tabs [${r.tabs.join(" | ")}], disc on ${r.dim}: ${r.folderRows} folder rows, ${r.tagRows} tag rows            (names are the tag dimension's: ${r.namesMatch})` +
            (r.pinned
              ? `; pinned ${r.pinned} to ${r.key}, tag map ${r.inTagMap || "(missing)"}, on the tag disc ${r.appliedOnTagDisc || "(not applied)"}`
              : "; no tag row to pin") +
            `; folder map ${r.folderMapSize} entries, folder order kept ${r.foldersSame}, folder colours kept ${r.colourSame}`,
  };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: "all", leaves: ["state.hidden"] });

/* -------------------------------------------------------------- github#116 */

check("the sidebar chrome stays put when a dimension switch adds or drops its scrollbar",
async (p) => {
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const viewport = (h) => p.send("Emulation.setDeviceMetricsOverride",
                                 { width: 1600, height: h, deviceScaleFactor: dpr, mobile: false });
  const boxes = () => p.j(`(function(){
    var sb = document.querySelector("#vg-sidebar");
    var q = function (sel) {
      var e = document.querySelector(sel);
      if (!e) return null;
      var r = e.getBoundingClientRect();
      return [Math.round(r.left * 10) / 10, Math.round(r.right * 10) / 10];
    };
    return { scrolls: sb.scrollHeight > sb.clientHeight, client: sb.clientWidth,
             content: sb.scrollHeight, viewport: sb.clientHeight,
             rows: document.querySelectorAll("#vg-legend .lgr").length,
             at: { gear: q("#vg-gear"), search: q("#vg-q"), dim: q("#vg-dim"),
                   tags: q('#vg-dim button[data-dim="tag"]'), allon: q("#vg-allon"),
                   legend: q("#vg-legend"), refresh: q("#vg-refresh") } };
  })()`);
  const inDim = async (dim) => {
    await p.eval(`__vg.setDim(${JSON.stringify(dim)}); void 0`);
    await sleep(400);
    return boxes();
  };
  let r;
  try {
    // github#116
    await viewport(300);
    const short = { folder: await inDim("folder"), tag: await inDim("tag") };
    const lo = Math.min(short.folder.content, short.tag.content);
    const hi = Math.max(short.folder.content, short.tag.content);
    const h = Math.floor((lo + hi) / 2);
    const chrome = 300 - short.folder.viewport;
    if (hi - lo < 4) {
      r = { none: `the two lists are the same height (${short.folder.rows} folder rows ` +
                  `${short.folder.content}px, ${short.tag.rows} tag rows ${short.tag.content}px)` };
    } else {
      await viewport(h + chrome);
      r = { h, folder: await inDim("folder"), tag: await inDim("tag") };
    }
  } finally {
    await p.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await p.eval(`__vg.setDim("folder"); void 0`).catch(() => {});
    await sleep(400);
  }
  if (r.none) return { ok: true, detail: `NOT ASSERTED: ${r.none}` };
  if (r.folder.scrolls === r.tag.scrolls) {
    return { ok: false, detail: `at ${r.h}px the sidebar ${r.folder.scrolls ? "scrolls" : "fits"} in ` +
                                `both dimensions (content ${r.folder.content} / ${r.tag.content}px) ` +
                                `-- the height was meant to sit between them` };
  }
  const names = Object.keys(r.folder.at);
  const missing = names.filter((k) => !r.folder.at[k] || !r.tag.at[k]);
  const moved = names.filter((k) => JSON.stringify(r.folder.at[k]) !== JSON.stringify(r.tag.at[k]));
  const which = r.tag.scrolls ? "tag scrolls, folder fits" : "folder scrolls, tag fits";
  return {
    ok: moved.length === 0 && missing.length === 0,
    detail: `${r.h}px tall: ${which} (${r.folder.rows} vs ${r.tag.rows} rows); sidebar content ` +
            `${r.folder.client} -> ${r.tag.client}px; ` +
            (missing.length ? `MISSING ${missing.join(", ")}; ` : "") +
            (moved.length === 0
              ? `gear, search, segment, its Tags side, All, legend and Refresh all at the same edges`
              : `MOVED ${moved.map((k) => `${k} [${r.folder.at[k]}] -> [${r.tag.at[k]}]`).join(", ")}`),
  };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { leaves: ["state.hidden"] });

/* ---------------------------------------------------------------- github#71 -- */

check("the wedge order follows the file explorer spec", async (p) => {
  // github#71 -- D-13: derived from the spec the fixture ships
  const r = await p.j(`(function(){
    var was = __vg.folderOrder();
    var spec = __vg.sortSpec();
    if (!spec.ok || !spec.sections.length) return { sections: 0 };

    var root = null, subs = [];
    spec.sections.forEach(function(s){
      if (s.target === "" && s.rank === 3) root = s;
      // a section aimed at a top-level folder is the only other kind the disc can see.
      // github#172 -- rank 1 holds a PATTERN, not a path: its target is the raw "regexp: P",
      // which has no slash in it and would otherwise read here as a folder of that name
      else if (s.rank !== 1 && s.target.indexOf("/") < 0 && s.target) subs.push(s);
    });

    __vg.setFolderOrder("name");
    var byName = __vg.groupOrder();
    var nameSubs = {};
    subs.forEach(function(s){ nameSubs[s.target] = __vg.subOrderOf(s.target); });

    __vg.setFolderOrder("explorer");
    var bySpec = __vg.groupOrder();
    var specSubs = {};
    subs.forEach(function(s){ specSubs[s.target] = __vg.subOrderOf(s.target); });

    __vg.setFolderOrder(was);
    return { sections: spec.sections.length, byName: byName, bySpec: bySpec,
             root: root ? { pins: root.pins, dir: root.dir } : null,
             subs: subs.map(function(s){
               return { target: s.target, pins: s.pins, dir: s.dir,
                        name: nameSubs[s.target], spec: specSubs[s.target] };
             }) };
  })()`);

  if (!r.sections) {
    return { ok: true, detail: `NOT ASSERTED: this vault ships no sortspec -- only a ` +
                                `spec-carrying fixture can show the order moving` };
  }

  const notes = [];
  const fail = [];

  // github#71 -- every pin that IS present must lead, in the spec's order
  const leads = (list, pins, where) => {
    const present = pins.filter((x) => list.includes(x));
    if (!present.length) return null;                 // github#71 -- pins naming files, or folders now gone
    const head = list.slice(0, present.length);
    const ok = head.join("|") === present.join("|");
    (ok ? notes : fail).push(`${where}: pinned [${present.join(", ")}] ` +
      (ok ? "lead" : `EXPECTED to lead, got [${head.join(", ")}]`));
    return ok;
  };

  if (r.root) {
    const got = leads(r.bySpec.filter((g) => g.charAt(0) !== "("), r.root.pins, "wedges");
    if (got === null) {
      notes.push(`wedges: the root section pins ${r.root.pins.length} name(s), none of them a ` +
                 `folder -- no wedge is expected to move`);
    }
  }
  for (const s of r.subs) {
    if (!s.spec || !s.spec.length) continue;
    leads(s.spec, s.pins, `${s.target}'s subs`);
    // github#71 -- a descending section must descend, once the pins are past
    if (s.dir === "desc") {
      const tail = s.spec.filter((x) => x && !s.pins.includes(x));
      const sorted = tail.slice().sort((a, b) => a.localeCompare(b)).reverse();
      if (tail.join("|") !== sorted.join("|")) {
        fail.push(`${s.target}: order-desc did not descend -- [${tail.slice(0, 5).join(", ")}]`);
      } else if (tail.length > 1) {
        notes.push(`${s.target}: ${tail.length} unpinned entries descend (${tail[0]} first)`);
      }
    }
  }

  const wedgesMoved = r.byName.join("|") !== r.bySpec.join("|");
  const anySubMoved = r.subs.some((s) => s.name && s.spec && s.name.join("|") !== s.spec.join("|"));
  if (!wedgesMoved && !anySubMoved) {
    fail.push("NOTHING MOVED -- the spec parsed but changed no order at all");
  }

  return {
    ok: fail.length === 0,
    detail: `${r.sections} section(s); wedges ${wedgesMoved ? "moved" : "unchanged"}, ` +
            `sub-wedges ${anySubMoved ? "moved" : "unchanged"}; ` +
            (fail.length ? fail.join("; ") : notes.join("; "))
  };
}, { on: "all" });   // github#71 -- NOT-ASSERTS where a fixture has no spec

check("a vault with no sortspec is laid out in name order", async (p) => {
  const r = await p.j(`(function(){
    var spec = __vg.sortSpec();
    var was = __vg.folderOrder();
    __vg.setFolderOrder("explorer");
    var drawn = __vg.groupOrder(), name = __vg.nameOrder();
    __vg.setFolderOrder(was);
    return { sections: spec.sections.length, drawn: drawn, name: name };
  })()`);
  if (r.sections) {
    return { ok: true, detail: `NOT ASSERTED: this vault ships a sortspec (${r.sections} ` +
                                `section(s)), so the explorer order is expected to differ` };
  }
  // github#71 -- no spec must be a no-op, not a half-applied order
  const same = r.drawn.join("|") === r.name.join("|");
  return { ok: same, detail: same
    ? `no spec found; "File explorer" left all ${r.drawn.length} groups in name order`
    : `no spec found but the order still moved: [${r.name.join(", ")}] -> [${r.drawn.join(", ")}]` };
}, { on: "all" });   // github#71 -- every spec-free fixture asserts this; spec-vault NOT-ASSERTS

check("an unreadable sortspec falls back to name order and names the line", async (p) => {
  const r = await p.j(`(function(){
    var names = ["alpha", "beta", "gamma"];
    // a spec whose target-folder is empty, plus two lines outside the ordering subset
    var broken = __vg.sortOrderFor(
      [{ folder: "", origin: "broken.md",
         text: "target-folder:\\n> a-z\\norder-asc: modified\\ngamma" }], "", names);
    // and one that is simply not a spec at all
    var junk = __vg.sortOrderFor(
      [{ folder: "", origin: "junk.md", text: "%%%\\n/folders\\n" }], "", names);
    return { broken: broken, junk: junk, names: names };
  })()`);
  // github#71 -- an empty target-folder drops its section, pin and all
  const brokenSkips = r.broken.skipped.map((s) => s.line + ":" + s.text);
  // github#172 -- gamma|alpha|beta was the section NOT being dropped
  const keptOrder = r.broken.names.join("|") === r.names.join("|") && !r.broken.matched;
  const namedTheLine = r.broken.skipped.length >= 2 &&
                       r.broken.skipped.some((s) => /modified/.test(s.text)) &&
                       r.broken.skipped.every((s) => s.line > 0 && !!s.why);
  const junkIgnored = r.junk.names.join("|") === r.names.join("|") && r.junk.skipped.length >= 2;
  return {
    ok: namedTheLine && junkIgnored && keptOrder,
    detail: `broken spec: ${r.broken.skipped.length} line(s) skipped [${brokenSkips.join(", ")}]` +
            (namedTheLine ? "" : "  <- a skipped line must carry its number and a reason") +
            `; order [${r.broken.names.join(", ")}], section matched: ${r.broken.matched}` +
            (keptOrder ? "" : "  <- the broken section must be dropped, pin and all") +
            `; a non-spec file skipped ${r.junk.skipped.length} line(s) and left the order alone` +
            (junkIgnored ? "" : "  <- IT DID NOT")
  };
});

check("a sortspec naming a folder that is gone is ignored, not fatal", async (p) => {
  const r = await p.j(`(function(){
    var names = ["alpha", "beta", "gamma"];
    var text = [
      "target-folder: /",
      "deleted-folder",
      "gamma",
      "also-gone",
      "",
      "target-folder: vanished/*",
      "order-desc: a-z"
    ].join("\\n");
    var got = __vg.sortOrderFor([{ folder: "", origin: "stale.md", text: text }], "", names);
    // the section aimed at a folder that no longer exists must not match anything either
    var vanished = __vg.sortOrderFor([{ folder: "", origin: "stale.md", text: text }], "alpha", names);
    return { got: got, vanishedMatched: vanished.matched, names: names };
  })()`);
  // github#71 -- a stale pin is wear, not a syntax error: nothing is skipped
  const led = r.got.names[0] === "gamma";
  const kept = r.got.names.join("|") === "gamma|alpha|beta";
  const quiet = r.got.skipped.length === 0;
  return {
    ok: led && kept && quiet && r.got.ok,
    detail: `3 pins, 2 naming folders that do not exist -> [${r.got.names.join(", ")}]` +
            (kept ? "" : "  <- EXPECTED gamma, alpha, beta") +
            `; ${r.got.skipped.length} line(s) skipped` +
            (quiet ? " (a stale pin is not a syntax error)" : "  <- SHOULD BE NONE") +
            `; a section aimed at a vanished folder matched something else: ${r.vanishedMatched}`
  };
});

// github#172
check("a broken target-folder takes its pins with it, never the spec's own folder", async (p) => {
  const r = await p.j(`(function(){
    var names = ["alpha", "beta", "gamma"];
    // the spec lives in Home; the pins after the broken line were aimed somewhere else entirely
    var src = [{ folder: "Home", origin: "Home/sortspec.md", text: [
      "target-folder: ",
      "gamma",
      "alpha",
      "",
      "target-folder: /",
      "beta"
    ].join("\\n") }];
    return {
      home: __vg.sortOrderFor(src, "Home", names),
      root: __vg.sortOrderFor(src, "", names),
      sections: __vg.parseSortSpec(src).sections.map(function(s){
        return { target: s.target, rank: s.rank, pins: s.pins.slice() };
      })
    };
  })()`);
  const homeUntouched = !r.home.matched && r.home.names.join("|") === "alpha|beta|gamma";
  // github#172 -- a dead section ends at the next target-folder
  const nextStillRead = r.root.matched && r.root.names.join("|") === "beta|alpha|gamma";
  const named = r.home.skipped.length === 1 && r.home.skipped[0].line === 1 &&
                !!r.home.skipped[0].why;
  const shape = r.sections.map((s) => `${s.target || "(root)"}@${s.rank}[${s.pins.join(" ")}]`);
  return {
    ok: homeUntouched && nextStillRead && named,
    detail: `2 pins follow a valueless target-folder -> Home's own order ` +
            `[${r.home.names.join(", ")}], section matched: ${r.home.matched}` +
            (homeUntouched ? " (dropped, as it must be)"
                           : "  <- EXPECTED alpha, beta, gamma and NO section aimed at Home") +
            `; ${r.sections.length} section(s) survive [${shape.join(", ")}]` +
            `; the section after it still read -> [${r.root.names.join(", ")}]` +
            (nextStillRead ? "" : "  <- a dead section must not swallow the next one") +
            `; ${r.home.skipped.length} line named` +
            (named ? "" : "  <- the broken line must carry its number and a reason")
  };
}, { on: "all" });

// github#172
check("order-asc: a-z reads numbers as numbers, and true a-z as text", async (p) => {
  const r = await p.j(`(function(){
    var names = ["10 archive", "2 drafts", "1 inbox"];
    var spec = function(line){
      return [{ folder: "", origin: "s.md", text: "target-folder: /\\n" + line }];
    };
    return { az: __vg.sortOrderFor(spec("order-asc: a-z"), "", names),
             txt: __vg.sortOrderFor(spec("order-asc: true a-z"), "", names),
             desc: __vg.sortOrderFor(spec("order-desc: a-z"), "", names) };
  })()`);
  // github#172 -- relative order, so no locale's tie-break decides it
  const before = (list, a, b) => list.indexOf(a) >= 0 && list.indexOf(a) < list.indexOf(b);
  const numeric = before(r.az.names, "2 drafts", "10 archive");
  const text = before(r.txt.names, "10 archive", "2 drafts");
  const descends = before(r.desc.names, "10 archive", "2 drafts");
  const bothApplied = r.az.skipped.length === 0 && r.txt.skipped.length === 0 &&
                      !!r.az.matched && !!r.txt.matched;
  return {
    ok: numeric && text && descends && bothApplied,
    detail: `a-z -> [${r.az.names.join(", ")}]` +
            (numeric ? "" : "  <- 2 must come before 10; this is a plain localeCompare") +
            `; true a-z -> [${r.txt.names.join(", ")}]` +
            (text ? "" : "  <- 10 must come before 2 here") +
            `; order-desc: a-z -> [${r.desc.names.join(", ")}]` +
            (descends ? "" : "  <- it did not descend") +
            `; ${r.az.skipped.length + r.txt.skipped.length} line(s) skipped` +
            (bothApplied ? " (both directives applied)" : "  <- both are the plugin's own grammar")
  };
}, { on: "all" });

// github#172
check("a leading slash anchors a sortspec target at the vault root", async (p) => {
  const r = await p.j(`(function(){
    var names = ["one", "two", "three"];
    var rooted = [{ folder: "", origin: "s.md", text: [
      "target-folder: /Projects", "two", "",
      "target-folder: Archive/Projects", "three"
    ].join("\\n") }];
    // a trailing slash is still a path, not a pattern between two delimiters
    var trailing = [{ folder: "", origin: "s.md", text: "target-folder: /Projects/\\ntwo" }];
    // the same anchoring in its relative spelling: "./" is the spec's own folder, exactly
    var relative = [{ folder: "Notes", origin: "Notes/sortspec.md",
                      text: "target-folder: ./\\ntwo" }];
    var shape = function(src){
      return __vg.parseSortSpec(src).sections.map(function(s){
        return { target: s.target, rank: s.rank };
      });
    };
    return {
      shape: shape(rooted), trailingShape: shape(trailing), relativeShape: shape(relative),
      atRoot: __vg.sortOrderFor(rooted, "Projects", names),
      nested: __vg.sortOrderFor(rooted, "Archive/Projects", names),
      deeper: __vg.sortOrderFor(rooted, "Old/Projects", names),
      trailingAtRoot: __vg.sortOrderFor(trailing, "Projects", names),
      trailingElsewhere: __vg.sortOrderFor(trailing, "Old Projects", names),
      relativeSelf: __vg.sortOrderFor(relative, "Notes", names),
      relativeElsewhere: __vg.sortOrderFor(relative, "Other/Notes", names)
    };
  })()`);
  const fail = [];
  const leads = (got, want, where) => {
    if (got.names[0] !== want) fail.push(`${where}: expected ${want} to lead, got [${got.names.join(", ")}]`);
  };
  const untouched = (got, where) => {
    if (got.matched) fail.push(`${where}: a root-anchored section reached it`);
  };
  // github#172 -- anchored means exact path at rank 3, never a name
  const ranks = r.shape.map((s) => `${s.target}@${s.rank}`).join(", ");
  if (r.shape.length !== 2 || r.shape.some((s) => s.rank !== 3)) {
    fail.push(`/Projects and Archive/Projects must both be rank 3 exact paths, got [${ranks}]`);
  }
  if (r.trailingShape.length !== 1 || r.trailingShape[0].rank !== 3 ||
      r.trailingShape[0].target !== "Projects") {
    fail.push(`/Projects/ must be the path Projects at rank 3, got ` +
              `[${r.trailingShape.map((s) => s.target + "@" + s.rank).join(", ")}]`);
  }
  if (r.relativeShape.length !== 1 || r.relativeShape[0].rank !== 3 ||
      r.relativeShape[0].target !== "Notes") {
    fail.push(`./ must be the path Notes at rank 3, got ` +
              `[${r.relativeShape.map((s) => s.target + "@" + s.rank).join(", ")}]`);
  }
  leads(r.atRoot, "two", "Projects");
  leads(r.nested, "three", "Archive/Projects");
  leads(r.trailingAtRoot, "two", "Projects under /Projects/");
  leads(r.relativeSelf, "two", "Notes under ./");
  untouched(r.deeper, "Old/Projects");
  untouched(r.trailingElsewhere, "Old Projects");
  untouched(r.relativeElsewhere, "Other/Notes");
  return {
    ok: fail.length === 0,
    detail: fail.length ? fail.join("; ")
      : `/Projects and /Projects/ are both the root-level path Projects at rank 3, and ./ is ` +
        `the spec's own folder; Old/Projects and Old Projects are reached by neither`
  };
}, { on: "all" });

check("a folder keeps its colour when the wedge order changes", async (p) => {
  const r = await p.j(`(function(){
    var was = __vg.folderOrder();
    var read = function(){
      var out = {};
      __vg.groupOrder().forEach(function(g){ out[g] = __vg.autoSlotOf(g); });
      return { slots: out, order: __vg.groupOrder() };
    };
    __vg.setFolderOrder("name");   var byName = read();
    __vg.setFolderOrder("size");   var bySize = read();
    __vg.setFolderOrder("explorer"); var bySpec = read();
    __vg.setFolderOrder(was);
    return { byName: byName, bySize: bySize, bySpec: bySpec };
  })()`);
  // github#71 -- the goldens hold position and band, NOT colour
  const drift = [];
  for (const g of Object.keys(r.byName.slots)) {
    for (const [label, m] of [["size", r.bySize], ["explorer", r.bySpec]]) {
      if (m.slots[g] !== undefined && m.slots[g] !== r.byName.slots[g]) {
        drift.push(`${g} ${r.byName.slots[g]}->${m.slots[g]} under ${label}`);
      }
    }
  }
  const sizeMoved = r.byName.order.join("|") !== r.bySize.order.join("|");
  const specMoved = r.byName.order.join("|") !== r.bySpec.order.join("|");
  return {
    ok: drift.length === 0,
    detail: `${Object.keys(r.byName.slots).length} groups; order actually moved under ` +
            `size: ${sizeMoved}, explorer: ${specMoved}` +
            (drift.length ? `; ${drift.length} REPAINTED: ${drift.slice(0, 4).join(", ")}`
                          : "; every automatic slot unchanged")
  };
}, { on: "all" });   // github#71 -- MUST reach test-vault, where the slot walk cycles
check("the vault root sorts with the folders, and keeps its colour there", async (p) => {
  const r = await p.j(`(function(){
    var was = __vg.rootInOrder;
    var read = function(){
      var o = __vg.groupOrder(), s = {};
      o.forEach(function(g){ s[g] = __vg.autoSlotOf(g); });
      return { order: o, slots: s };
    };
    __vg.setRootInOrder(false); var off = read();
    __vg.setRootInOrder(true);  var on  = read();
    var k = __vg.rootKey;
    __vg.setRootInOrder(was === true);
    return { off: off, on: on, key: k };
  })()`);
  const ROOT = "(vault root)";
  if (r.off.order.indexOf(ROOT) < 0) {
    return { ok: true, detail: `NOT ASSERTED: this vault has no ${ROOT} group` };
  }
  if (!r.key) return { ok: false, detail: `${ROOT} exists but no sort key was derived from its notes` };
  // github#164 -- it sorts as its first note, among the real folders
  const iOn = r.on.order.indexOf(ROOT);
  const before = r.on.order[iOn - 1], after = r.on.order[iOn + 1];
  const cmp = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
  const isReal = (g) => g && g.charAt(0) !== "_" && g.charAt(0) !== "(";
  const seated = (!isReal(before) || cmp(before, r.key) < 0) &&
                 (!isReal(after) || cmp(after, r.key) > 0);
  // github#164 -- the archives stay in front, the two buckets stay at the back
  const archivesFirst = r.on.order.filter((g) => g.charAt(0) === "_")
    .every((g) => r.on.order.indexOf(g) < iOn);
  const buckets = r.on.order.filter((g) => g === "(untagged)" || g === "(unlinked)");
  const tailOk = buckets.every((g, i) => r.on.order[r.on.order.length - buckets.length + i] === g);
  const sameSet = r.off.order.slice().sort().join("|") === r.on.order.slice().sort().join("|");
  const moved = r.off.order.join("|") !== r.on.order.join("|");
  // github#164, github#71 -- a bearing change must not repaint
  const drift = Object.keys(r.off.slots).filter((g) => r.on.slots[g] !== r.off.slots[g]);
  return {
    ok: seated && archivesFirst && tailOk && sameSet && drift.length === 0,
    detail: `sorts as "${r.key}": [${before || "-"}] < ${ROOT} < [${after || "-"}]; seated ${seated}; ` +
            `moved ${moved}; archives still first ${archivesFirst}; buckets last ${tailOk}; ` +
            `same groups ${sameSet}; ` +
            (drift.length ? `${drift.length} REPAINTED: ${drift.slice(0, 4).join(", ")}`
                          : "every automatic slot unchanged")
  };
}, { on: "all" });   // github#164 -- every fixture that has a root group
check("parent tags only leaves no sub-wedge, keeps the rings, and off is today's tag view", async (p) => {
  await settle(p);
  const r = await p.j(`(function(){
    __vg.setParentTagsOnly(false);
    __vg.setDim("tag");
    var rd = function(){
      var gs = __vg.groupsOf("tag"), subs = 0;
      gs.forEach(function(g){ subs += g.subs.filter(function(s){ return s.name; }).length; });
      var L = __vg.geomLock;
      return { subs: subs, order: __vg.groupOrder().join("|"), rings: L ? [L.r0, L.rOuter, L.maxR] : null,
               parity: __vg.checkPlanParity().parityOK };
    };
    var off = rd();
    __vg.setParentTagsOnly(true);  var on = rd();
    __vg.setParentTagsOnly(false); var back = rd();
    __vg.setDim("folder");
    return { off: off, on: on, back: back, chip: document.getElementById("vg-parents").hidden };
  })()`);
  if (r.off.subs === 0) return { ok: true, detail: "NOT ASSERTED: this vault's tag view has no sub-wedges to remove" };
  const sameRings = JSON.stringify(r.on.rings) === JSON.stringify(r.off.rings);
  const restored = r.back.subs === r.off.subs && r.back.order === r.off.order &&
                   JSON.stringify(r.back.rings) === JSON.stringify(r.off.rings);
  const walkRead = `(function(){
    var gs = __vg.groupsOf("tag"), subs = 0;
    gs.forEach(function(g){ subs += g.subs.filter(function(s){ return s.name; }).length; });
    var L = __vg.geomLock;
    return { subs: subs, rings: L ? [L.r0, L.rOuter, L.maxR] : null, parity: __vg.checkPlanParity().parityOK,
             pressed: document.getElementById("vg-parents").getAttribute("aria-pressed") };
  })()`;
  await p.j(`(function(){ __vg.setDim("tag"); return true; })()`);
  await settle(p);
  const w0 = await p.j(walkRead);
  await p.eval(`document.getElementById("vg-parents").click(); void 0`);
  await settle(p);
  const w1 = await p.j(walkRead);
  await p.eval(`document.getElementById("vg-parents").click(); void 0`);
  await settle(p);
  const w2 = await p.j(walkRead);
  await p.j(`(function(){ __vg.setDim("folder"); return true; })()`);
  const walked = w1.subs === 0 && w1.pressed === "true" && w1.parity === true &&
                 JSON.stringify(w1.rings) === JSON.stringify(w0.rings) &&
                 w2.subs === w0.subs && JSON.stringify(w2.rings) === JSON.stringify(w0.rings);
  return {
    ok: r.on.subs === 0 && r.on.order === r.off.order && sameRings && restored &&
        r.on.parity === true && r.chip === true && walked,
    detail: `sub-wedges ${r.off.subs} -> ${r.on.subs} -> ${r.back.subs}; same groups in the same order ` +
            `${r.on.order === r.off.order}; rings kept ${sameRings}; off restores today's view ${restored}; ` +
            `plan parity ${r.on.parity}; chip hidden in the folder view ${r.chip}; ` +
            `on the cascade: sub-wedges ${w0.subs} -> ${w1.subs} -> ${w2.subs}, rings kept ${walked}`
  };
}, { on: "all", leaves: ["state.hidden", "vg.geomLock", "store.settings"] });   // github#203

// github#203
check("parent tags only preserves subtag filters through the cascade", async (p) => {
  const storedWas = await storeSnap(p);
  await settle(p);
  try {
    const r = await p.j(`(async function () {
      __vg.setParentTagsOnly(false); __vg.setDim("tag");
      var saved = Object.assign({}, __vg.state.hiddenSub), scale = __vg.timeScale, results = [];
      __vg.timeScale = 0.1;
      var shown = function () { return __vg.graph.nodes().filter(function (id) {
        return (__vg.alpha[id] || 0) > 0.004;
      }).sort(); };
      try {
        for (var key of ["area/health", "area/health/sleep"]) {
          __vg.state.hiddenSub = Object.assign({}, saved); __vg.relayout();
          var before = shown();
          __vg.state.hiddenSub[key] = true; __vg.relayout();
          var expected = shown(), excluded = before.filter(function (id) { return expected.indexOf(id) < 0; });
          var peaks = [], same = [];
          for (var on of [true, false]) {
            document.getElementById("vg-parents").click();
            var peak = 0, limit = performance.now() + 15000;
            do {
              peak = Math.max(peak, excluded.filter(function (id) { return (__vg.alpha[id] || 0) > 0.004; }).length);
              if (performance.now() > limit) throw Error("Parent tag filter cascade did not settle");
              await new Promise(function (resolve) { requestAnimationFrame(resolve); });
            } while (__vg.demo.busy());
            peaks.push(peak);
            same.push(__vg.parentTagsOnly === on && JSON.stringify(shown()) === JSON.stringify(expected) &&
              !!document.querySelector('#vg-legend [data-row="area"] .subhid') === on);
          }
          results.push({ key: key, excluded: excluded.length, visible: expected.length, peaks: peaks, same: same });
        }
        return results;
      } finally {
        __vg.setParentTagsOnly(false); __vg.state.hiddenSub = saved;
        __vg.relayout(); __vg.setDim("folder"); __vg.timeScale = scale;
      }
    })()`);
    return { ok: r.every(x => x.excluded > 0 && x.visible > 0 && x.peaks.every(n => n === 0) && x.same.every(Boolean)),
             detail: JSON.stringify(r) };
  } finally { await settle(p); await storeBack(p, storedWas); }
}, { on: ["tag-vault"], clock: "real", leaves: ["state.hidden", "vg.geomLock"] });

/* ------------------------------------------------- github#86 D-9, design/0015 */

check("a marked heatmap day haloes but never pushes", async (p) => {
  const day = await p.j(`(function(){ var h = __vg.heat, b = null;
    h.keys.forEach(function(k){ var d = h.days[k]; if (!b || d.n > b.n) b = d; }); return b.key; })()`);
  const r = await p.j(`(function(){
    var pos = {}; __vg.graph.forEachNode(function(i,a){ pos[i] = a.x.toFixed(4)+','+a.y.toFixed(4); });
    __vg.state.markDay = ${JSON.stringify(day)}; __vg.renderer.refresh();
    var moved = 0; __vg.graph.forEachNode(function(i,a){ if (pos[i] !== a.x.toFixed(4)+','+a.y.toFixed(4)) moved++; });
    var pushed = 0, haloed = 0;
    __vg.graph.forEachNode(function(i){ if (__vg.isHighlighted(i)) haloed++; });
    var rep = __vg.pushReport();
    __vg.state.markDay = null; __vg.renderer.refresh();
    return {moved: moved, pushed: rep.pushedCount, haloed: haloed, day: ${JSON.stringify(day)}};
  })()`);
  // github#113
  await settle(p);
  return { ok: r.moved === 0 && r.pushed === 0 && r.haloed > 0,
           detail: `${r.day}: ${r.haloed} haloed, ${r.pushed} pushed, ${r.moved} moved` };
}, { on: "all" });

check("a marked heatmap day recolours its notes", async (p) => {
  await settle(p);
  const pick = await p.j(`(function(){
    var h = __vg.heat, b = null;
    h.keys.forEach(function(k){ var d = h.days[k]; if (!b || d.n > b.n) b = d; });
    var ids = b.ids.slice(0, 12);
    window.__mdIds = ids;
    return { key: b.key, ids: ids,
             before: ids.map(function (i) { return __vg.renderer.getNodeDisplayData(i).color; }) };
  })()`);
  await p.eval(`__vg.state.markDay = ${JSON.stringify(pick.key)}; __vg.renderer.refresh(); void 0`);
  await settle(p);
  const after = await p.j(`__mdIds.map(function (i) { return __vg.renderer.getNodeDisplayData(i).color; })`);
  await p.eval(`__vg.state.markDay = null; __vg.renderer.refresh(); void 0`);
  await settle(p);
  const back = await p.j(`__mdIds.map(function (i) { return __vg.renderer.getNodeDisplayData(i).color; })`);
  const n = pick.ids.length;
  let changed = 0, restored = 0;
  for (let k = 0; k < n; k++) {
    if (after[k] !== pick.before[k]) changed++;
    if (back[k] === pick.before[k]) restored++;
  }
  return { ok: n > 0 && changed === n && restored === n,
           detail: `${pick.key}: ${changed}/${n} recoloured, ${restored}/${n} back to their own hue` };
}, { on: "all" });

/*
 * github#70 -- the recent lens.
 *
 */
const newestDay = (p) => p.j(`(function(){
  // The date the band is currently counting, through the page's own accessor -- the chips
  // follow the segment, so a reference taken from the other date would light the wrong notes.
  var newest = ""; __vg.graph.forEachNode(function(i,a){
    var d = __vg.heatDateOf(a); if (d && d > newest) newest = d; });
  return newest ? { key: newest,
                    ms: Date.UTC(+newest.slice(0,4), +newest.slice(5,7)-1, +newest.slice(8,10)) }
                : null;
})()`);

check("the 7-day chip spans seven days on every weekday, Today included", async (p) => {
  // github#70
  const ref = await newestDay(p);
  if (!ref) return { ok: false, detail: "no note in this vault carries the date the band counts" };
  const r = await p.j(`(function(){
    var DAY = 86400000, WD = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"], bad = [], span = {};
    // Seven consecutive reference days ending at the newest day this vault holds, so every
    // weekday is covered whatever weekday that newest day happens to be.
    for (var k = 6; k >= 0; k--) {
      var at = ${ref.ms} - k * DAY;
      var wd = WD[(new Date(at).getUTCDay() + 6) % 7];
      var w = __vg.recentWindow("week", at), t = __vg.recentWindow("today", at);
      if (!w || !t) { bad.push(wd + ": no window"); continue; }
      var lo = Date.UTC(+w.lo.slice(0,4), +w.lo.slice(5,7)-1, +w.lo.slice(8,10));
      var hi = Date.UTC(+w.hi.slice(0,4), +w.hi.slice(5,7)-1, +w.hi.slice(8,10));
      var days = Math.round((hi - lo) / DAY) + 1;
      span[wd] = days;
      if (days !== 7) bad.push(wd + ": " + days + " day" + (days === 1 ? "" : "s"));
      // Today must sit inside it on every one of the seven, which is what makes the pair a
      // narrowing rather than two chips that sometimes agree.
      if (!(t.lo >= w.lo && t.hi <= w.hi)) bad.push(wd + ": Today " + t.lo + " outside " + w.lo + ".." + w.hi);
    }
    // And on the real data, at the one reference the fixture can speak to: a strict superset.
    __vg.setRecent("today", ${ref.ms});
    var day = {}, nDay = 0;
    __vg.graph.forEachNode(function(i){ if (__vg.isHighlighted(i)) { day[i] = true; nDay++; } });
    __vg.setRecent("week", ${ref.ms});
    var nWeek = 0, missing = 0;
    __vg.graph.forEachNode(function(i){
      if (!__vg.isHighlighted(i)) { if (day[i]) missing++; return; }
      nWeek++;
    });
    __vg.setRecent(null);
    return { bad: bad, span: span, nDay: nDay, nWeek: nWeek, missing: missing };
  })()`);
  await settle(p);
  const spans = Object.keys(r.span).map((d) => `${d} ${r.span[d]}`).join(", ");
  return { ok: r.bad.length === 0 && r.missing === 0 && r.nWeek >= r.nDay,
           detail: `${spans}; Today ${r.nDay} of the 7-day chip's ${r.nWeek}` +
                   (r.missing ? `, ${r.missing} of Today's notes NOT in it` : "") +
                   (r.bad.length ? `  <- ${r.bad.join("; ")}` : "") };
}, { on: "all" });

check("a recent chip haloes but never pushes", async (p) => {
  const ref = await newestDay(p);
  if (!ref) return { ok: false, detail: "no note in this vault carries the date the band counts" };
  const r = await p.j(`(function(){
    var pos = {}; __vg.graph.forEachNode(function(i,a){ pos[i] = a.x.toFixed(4)+','+a.y.toFixed(4); });
    __vg.setRecent("week", ${ref.ms});
    var lit = 0; __vg.graph.forEachNode(function(i){ if (__vg.isHighlighted(i)) lit++; });
    var moved = 0; __vg.graph.forEachNode(function(i,a){
      if (pos[i] !== a.x.toFixed(4)+','+a.y.toFixed(4)) moved++; });
    var rep = __vg.pushReport();
    var win = __vg.recentWindow("week", ${ref.ms});
    __vg.setRecent(null);
    return { lit: lit, moved: moved, pushed: rep.pushedCount, lo: win.lo, hi: win.hi };
  })()`);
  // github#70, github#113
  await settle(p);
  return { ok: r.lit > 0 && r.pushed === 0 && r.moved === 0,
           detail: `${r.lo}..${r.hi}: ${r.lit} haloed, ${r.pushed} pushed, ${r.moved} moved` };
}, { on: "all" });

check("a recent chip dims what it did not match, and gives it back", async (p) => {
  await settle(p);
  const ref = await newestDay(p);
  if (!ref) return { ok: false, detail: "no note in this vault carries the date the band counts" };
  const pick = await p.j(`(function(){
    __vg.setRecent("week", ${ref.ms});
    var out = null;
    __vg.graph.forEachNode(function(i){
      if (out || __vg.isHighlighted(i) || (__vg.alpha[i]||0) < 0.9) return; out = i; });
    __vg.setRecent(null);
    return out;
  })()`);
  if (!pick) {
    // github#70
    return { ok: true, detail: "NOT ASSERTED: every visible note matched this window, so " +
                               "this vault has no non-match to dim" };
  }
  const before = await p.j(`__vg.renderer.getNodeDisplayData(${JSON.stringify(pick)}).color`);
  await p.eval(`__vg.setRecent("week", ${ref.ms}); void 0`);
  await settle(p);
  const during = await p.j(`__vg.renderer.getNodeDisplayData(${JSON.stringify(pick)}).color`);
  await p.eval(`__vg.setRecent(null); void 0`);
  await settle(p);
  const after = await p.j(`__vg.renderer.getNodeDisplayData(${JSON.stringify(pick)}).color`);
  return { ok: during !== before && after === before,
           detail: `#${pick} ${before} -> ${during} -> ${after}` +
                   (during === before ? "  <- never dimmed" : "") +
                   (after === before ? "" : "  <- did not come back") };
}, { on: "all" });

check("a lit note stays lit while a dimension switch draws it as a stand-in", async (p) => {
  // github#151 -- the Tags button persists the dimension, setDim() does not
  const storedWas = await storeSnap(p);
  // github#70, github#86
  await clearRange(p);
  await settle(p);
  await camSettle(p);
  const ref = await newestDay(p);
  if (!ref) return { ok: false, detail: "no note in this vault carries the date the band counts" };
  const armed = await p.j(`(function(){
    __vg.setRecent("week", ${ref.ms});
    var lit = 0; __vg.graph.forEachNode(function(i){ if (__vg.isHighlighted(i)) lit++; });
    var side = document.querySelector('#vg-dim button[data-dim="tag"]');
    if (!side) return { lit: lit, switched: false };
    side.click();
    return { lit: lit, switched: true };
  })()`);
  if (!armed.switched) return { ok: false, detail: "no #vg-dim to switch with" };
  let samples = 0, standInFrames = 0, disagreed = 0, litStandIns = 0, example = "";
  const t0 = Date.now();
  for (;;) {
    const s = await p.j(`(function(){
      var seen = 0, wrong = 0, lit = 0, ex = "";
      __vg.graph.forEachNode(function (id, a) {
        if (!a.dupOf) return;
        seen++;
        var mine = __vg.isHighlighted(id), note = __vg.isHighlighted(__vg.noteOf(id));
        if (mine) lit++;
        if (mine !== note) { wrong++; if (!ex) ex = "#" + id + " " + (mine ? "lit" : "dark") +
                                                    " while its note is " + (note ? "lit" : "dark"); }
      });
      return { seen: seen, wrong: wrong, lit: lit, ex: ex, busy: __vg.demo.busy() };
    })()`);
    samples++;
    standInFrames += s.seen;
    disagreed += s.wrong;
    litStandIns += s.lit;
    if (s.wrong && !example) example = s.ex;
    if (!s.busy && samples > 3) break;
    if (Date.now() - t0 > 20000) break;
  }
  await p.j(`(function(){ __vg.setDim("folder"); __vg.setRecent(null); return true; })()`);
  await settle(p);
  await camSettle(p);
  // github#151
  await storeBack(p, storedWas);
  // github#70
  return { ok: disagreed === 0 && litStandIns > 0 && samples > 3,
           detail: `${armed.lit} lit before the switch; ${samples} samples, ` +
                   `${standInFrames} stand-in frames of which ${litStandIns} lit, ` +
                   `${disagreed} disagreeing with their own note` +
                   (example ? ` (e.g. ${example})` : "") +
                   (litStandIns ? "" : "  <- NOTHING ASSERTED: no stand-in was ever lit") };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: ["demo-vault", "tag-vault"], clock: "real", leaves: ["state.hidden"] });

check("the band counts the date it names", async (p) => {
  const r = await p.j(`(function(){
    var pos = {}; __vg.graph.forEachNode(function(i,a){ pos[i] = a.x.toFixed(4)+','+a.y.toFixed(4); });
    // Both positions are always rendered; the pressed one is what the band claims to count.
    var shown = function () {
      var on = document.querySelector('#vg-heatsrc button[aria-pressed="true"]');
      var all = document.querySelectorAll("#vg-heatsrc button[data-src]");
      return { word: on ? on.textContent : "(none)", positions: all.length,
               pressed: document.querySelectorAll('#vg-heatsrc button[aria-pressed="true"]').length };
    };
    var a = { label: shown(), inWindow: __vg.heatReport().inWindow,
              src: __vg.state.heatSource };
    __vg.setHeatSource("touched");
    var t = { label: shown(), inWindow: __vg.heatReport().inWindow,
              src: __vg.state.heatSource };
    // Every note in a tile must carry the date that tile is keyed by, or the square counts
    // one date while naming another -- which is design/0010's whole argument.
    var h = __vg.heat, wrong = 0, checked = 0;
    h.keys.forEach(function(k){
      h.days[k].ids.forEach(function(id){
        checked++;
        if (__vg.graph.getNodeAttribute(id, "touched") !== k) wrong++;
      });
    });
    __vg.setHeatSource("created");
    var moved = 0; __vg.graph.forEachNode(function(i,x){
      if (pos[i] !== x.x.toFixed(4)+','+x.y.toFixed(4)) moved++; });
    return { a: a, t: t, wrong: wrong, checked: checked, moved: moved,
             back: __vg.state.heatSource };
  })()`);
  // github#70
  const ok = r.a.label.word === "Added" && r.t.label.word === "Touched" &&
             r.a.label.positions === 2 && r.a.label.pressed === 1 && r.t.label.pressed === 1 &&
             r.a.src === "created" && r.t.src === "touched" && r.back === "created" &&
             r.wrong === 0 && r.moved === 0;
  return { ok, detail: `"${r.a.label.word}" ${r.a.inWindow} -> "${r.t.label.word}" ${r.t.inWindow} in window, ` +
                       `${r.a.label.pressed} of ${r.a.label.positions} pressed, ` +
                       `${r.checked} tiled notes carry their tile's date (${r.wrong} wrong), ` +
                       `${r.moved} moved` };
}, { on: "all" });

check("a picked day marks exactly the notes that tile counted", async (p) => {
  const r = await p.j(`(function(){
    var out = [];
    ["created", "touched"].forEach(function(src){
      __vg.setHeatSource(src);
      var h = __vg.heat, b = null;
      h.keys.forEach(function(k){ var d = h.days[k]; if (!b || d.n > b.n) b = d; });
      if (!b || !b.ids.length) { out.push({ src: src, skip: true }); return; }
      __vg.state.markDay = b.key; __vg.renderer.refresh();
      var inTile = {}; b.ids.forEach(function(i){ inTile[i] = true; });
      var wrong = 0;
      __vg.graph.forEachNode(function(i){
        if (!!__vg.isHighlighted(i) !== !!inTile[i]) wrong++; });
      out.push({ src: src, day: b.key, tile: b.ids.length, wrong: wrong });
      __vg.state.markDay = null; __vg.renderer.refresh();
    });
    __vg.setHeatSource("created");
    return out;
  })()`);
  // github#113 -- markDay starts a highlight ramp; wait it out
  await settle(p);
  const bad = r.filter((x) => !x.skip && x.wrong > 0);
  return { ok: bad.length === 0,
           detail: r.map((x) => x.skip ? `${x.src}: no day to pick`
                                       : `${x.src} ${x.day}: ${x.tile} in tile, ${x.wrong} mismatched`)
                    .join("; ") };
}, { on: "all" });

check("a bulk day is named rather than hidden", async (p) => {
  const r = await p.j(`(function(){
    __vg.setHeatSource("touched");
    var h = __vg.heat, rep = __vg.heatReport();
    // Recompute the rule here from the day counts alone. A check that asked the page for its
    // own answer would agree with any rule at all, including a broken one.
    var counts = [], total = 0, all = {};
    __vg.graph.forEachNode(function(i,a){
      var k = a.touched; if (!k) return; all[k] = (all[k]||0)+1; });
    for (var k in all) { counts.push(all[k]); total += all[k]; }
    counts.sort(function(x,y){ return x - y; });
    var med = counts.length ? counts[Math.floor(counts.length/2)] : 0;
    var want = [];
    h.keys.forEach(function(key){
      var n = h.days[key].ids.length;
      if (n >= 25 && ((med > 0 && n >= 20*med) || (total > 0 && n >= 0.15*total))) want.push(key);
    });
    // A named day is still a painted day: its tile keeps every note it counted.
    var dropped = 0;
    rep.bulk.forEach(function(key){
      if (h.days[key].parts.length !== Math.round(h.days[key].n)) dropped++; });
    var note = document.getElementById("vg-heatnote").textContent;
    __vg.setHeatSource("created");
    return { got: rep.bulk, want: want, median: med, total: total, dropped: dropped,
             said: /bulk day/.test(note) };
  })()`);
  const same = r.got.join(",") === r.want.join(",");
  const ok = same && r.dropped === 0 && (r.got.length > 0) === r.said;
  return { ok, detail: `flagged [${r.got.join(" ")}] want [${r.want.join(" ")}] ` +
                       `(median ${r.median} of ${r.total} dated), ${r.dropped} tiles thinned, ` +
                       `readout ${r.said ? "says so" : "silent"}` };
}, { on: "all" });

check("the band's control row does not move when its state changes", async (p) => {
  // github#70
  const ref = await newestDay(p);
  if (!ref) return { ok: false, detail: "no note in this vault carries the date the band counts" };
  const r = await p.j(`(function(){
    var sel = { source: "#vg-heatsrc",
                today: '#vg-recent [data-kind="today"]', week: '#vg-recent [data-kind="week"]',
                readout: "#vg-heatnote", compact: "#vg-compact",
                range: "#vg-rangebox", band: "#vg-heatc" };
    var snap = function () {
      var o = {};
      for (var k in sel) {
        var e = document.querySelector(sel[k]);
        if (e) { var b = e.getBoundingClientRect();
                 o[k] = [Math.round(b.left), Math.round(b.width)]; }
      }
      return o;
    };
    var seen = [snap()];
    __vg.setRecent("week", ${ref.ms});           seen.push(snap());
    __vg.setRecent(null);                        seen.push(snap());
    __vg.setHeatSource("touched");               seen.push(snap());
    __vg.setRecent("today", ${ref.ms});          seen.push(snap());
    __vg.setRecent(null); __vg.setHeatSource("created");
    seen.push(snap());
    var worst = 0, who = "";
    for (var k in seen[0]) {
      for (var i = 1; i < seen.length; i++) {
        if (!seen[i][k]) continue;
        var dx = Math.abs(seen[i][k][0] - seen[0][k][0]);
        var dw = Math.abs(seen[i][k][1] - seen[0][k][1]);
        var d = Math.max(dx, dw);
        if (d > worst) { worst = d; who = k + " (dx " + dx + ", dw " + dw + ")"; }
      }
    }
    return { worst: worst, who: who, states: seen.length,
             countCh: getComputedStyle(document.getElementById("vg-recent"))
                        .getPropertyValue("--vg-count-ch").trim() };
  })()`);
  // github#113 -- these each start a highlight ramp; wait it out
  await settle(p);
  return { ok: r.worst === 0,
           detail: `${r.states} states, worst shift ${r.worst}px` +
                   (r.worst ? `  <- ${r.who}` : "") + `, count slot ${r.countCh}` };
}, { on: "all" });

check("every control in the band's row is the same height", async (p) => {
  // github#70
  const r = await p.j(`(function(){
    var sel = { segment: "#vg-heatsrc", today: '#vg-recent [data-kind="today"]',
                week: '#vg-recent [data-kind="week"]', compact: "#vg-compact",
                from: "#vg-from", to: "#vg-to", all: "#vg-rangeall" };
    var want = parseFloat(getComputedStyle(document.querySelector("#vg-heat .hrow"))
                            .getPropertyValue("--vg-hrow-h"));
    var got = {}, off = [];
    for (var k in sel) {
      var e = document.querySelector(sel[k]);
      if (!e) { off.push(k + " absent"); continue; }
      var h = Math.round(e.getBoundingClientRect().height * 10) / 10;
      got[k] = h;
      // Sub-pixel only: a border or a rounded line box may land a tenth either side of the
      // declared height, and a tenth is not what this check exists to catch.
      if (Math.abs(h - want) > 0.5) off.push(k + " " + h);
    }
    // And the key that could never hold a row height is gone rather than exempted.
    var scale = document.getElementById("vg-heatscale");
    return { want: want, got: got, off: off, scale: !!scale };
  })()`);
  return { ok: r.off.length === 0 && !r.scale,
           detail: `${r.want}px declared, ${Object.keys(r.got).length} controls measured` +
                   (r.off.length ? `  <- off: ${r.off.join(", ")}` : " at it") +
                   (r.scale ? "  <- #vg-heatscale is still in the row" : "") };
}, { on: "all" });

check("the exported page offers no since-last-open chip", async (p) => {
  const r = await p.j(`(function(){
    var box = document.getElementById("vg-recent");
    return Array.prototype.map.call(box.querySelectorAll("button[data-kind]"), function(x){
      return { kind: x.getAttribute("data-kind"), n: (x.querySelector(".n")||{}).textContent,
               off: !!x.disabled }; });
  })()`);
  // github#70
  const ok = r.map((c) => c.kind).join(",") === "today,week";
  return { ok, detail: `chips: ${r.map((c) => `${c.kind}=${c.n}${c.off ? " (off)" : ""}`).join(", ")}` };
}, { on: "all" });

check("hovering a note ramps in and releases at zero", async (p) => {
  // github#63
  await settle(p);
  await camSettle(p);
  const w = await p.j(`__vg.demo.where("note","04") || __vg.demo.where("note","03")`);
  if (!w) return { ok: false, detail: "no note target resolved at all" };
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: w.x, y: w.y, buttons: 0 });
  // github#78 -- see changelog-detail
  await sleep(50);
  await settle(p);
  const on = await p.j(`(function(){
    var f = __vg.state.hovered, nb = f ? __vg.graph.neighbors(f) : [], far = null;
    __vg.graph.forEachNode(function(i){ if (far || i === f || nb.indexOf(i) >= 0) return;
      if ((__vg.alpha[i]||0) > 0.9) far = i; });
    return {t: __vg.hoverT, hit: f === ${JSON.stringify(w.expect)},
            farColour: far ? __vg.renderer.getNodeDisplayData(far).color : null,
            // #vg-app, not documentElement: the palette is declared on the page's own root
            // so it can mount inside another document. Read from the wrong element and this
            // comes back "", which fails as "the far node is the wrong colour".
            dim: getComputedStyle(document.getElementById('vg-app')).getPropertyValue('--dim').trim()};
  })()`);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, buttons: 0 });
  await sleep(50);
  await settle(p);
  const off = await p.j(`{t: __vg.hoverT, held: !!__vg.state.hovered}`);
  const dimmed = on.farColour && on.dim && on.farColour.toLowerCase() === on.dim.toLowerCase();
  const AIMABLE_PX = 10;
  if (!on.hit && w.gap != null && w.gap < AIMABLE_PX) {
    return { ok: true,
             detail: `skipped — too dense to aim (${w.gap}px clearance, dots ~2.5px); ` +
                     `hover machinery untested at this density` };
  }
  let why = "";
  if (!on.hit) {
    const d = await p.j(`(function(){
      var a = __vg.graph.getNodeAttributes(${JSON.stringify(w.expect)});
      var o = document.getElementById("vg-graph").getBoundingClientRect();
      var v = __vg.renderer.graphToViewport({x: a.x, y: a.y});
      var el = document.elementFromPoint(${w.x}, ${w.y});
      return {dx: +(v.x + o.left - ${w.x}).toFixed(1), dy: +(v.y + o.top - ${w.y}).toFixed(1),
              got: __vg.state.hovered,
              // Occlusion is the other candidate: anything painted over the canvas at that
              // point (the tooltip, a panel) swallows the move and sigma never sees it.
              el: el ? (el.id || el.tagName + "." + el.className) : null};
    })()`).catch(() => null);
    if (d) why = `; target drifted ${d.dx},${d.dy}px, hovered ${d.got || "nothing"}, ` +
                 `element at aim ${d.el || "none"}`;
  }
  return { ok: on.t === 1 && on.hit && dimmed && off.t === 0 && !off.held,
           detail: `in ${on.t}, aimed-hit ${on.hit} (${w.gap}px clearance), ` +
                   `far node ${on.farColour}, out ${off.t}${why}` };
}, { clock: "real" });

// github#5
// github#3
check("highlighting ramps per note and is additive", async (p) => {
  const r = await p.j(`(function(){
    var counted = __vg.groupOrder().filter(function (g) { return __vg.groupCount(g) > 0; });
    var pick = function(g){ var f = null; __vg.graph.forEachNode(function(i){ if (!f && __vg.groupOf(i) === g) f = i; }); return f; };
    var gs = counted;
    var a = gs.length > 0 ? pick(gs[0]) : null, b = gs.length > 1 ? pick(gs[1]) : null;
    if (gs.length > 0) { __vg.state.highlight = {}; __vg.state.highlight[gs[0]] = true; __vg.renderer.refresh(); }
    return {ng: gs.length, gs: [gs[0], gs[1]], a: a, b: b};
  })()`);
  if (r.ng < 2) return { ok: true, detail: `only ${r.ng} non-empty group on this shape, nothing to add to` };
  await sleep(700);
  const first = await p.j(`{a: __vg.hl[${JSON.stringify(r.a)}] || 0, busy: __vg.hlBusy}`);
  await p.eval(`__vg.state.highlight[${JSON.stringify(r.gs[1])}] = true; __vg.renderer.refresh(); void 0`);
  await sleep(90);
  const mid = await p.j(`{a: __vg.hl[${JSON.stringify(r.a)}] || 0, b: __vg.hl[${JSON.stringify(r.b)}] || 0}`);
  await p.eval(`__vg.state.highlight = {}; __vg.renderer.refresh(); void 0`);
  await sleep(700);
  const gone = await p.j(`{a: __vg.hl[${JSON.stringify(r.a)}] || 0, b: __vg.hl[${JSON.stringify(r.b)}] || 0}`);
  const ok = first.a === 1 && mid.a === 1 && mid.b > 0 && mid.b < 1 && gone.a === 0 && gone.b === 0;
  return { ok, detail: `first ${first.a}, then first ${mid.a} / second ${mid.b.toFixed(2)}, released ${gone.a}/${gone.b}` };
}, { clock: "real" });

check("tags: a live rebuild in the tag disc refiles the arrival and keeps the rings it was switched into", async (p) => {
  await settle(p);
  await p.eval(LIVE_JS);
  // github#72, github#86, decisions/0011-a-live-rebuild-retakes-the-geometry-lock-at-rest
  // github#86 -- an untagged arrival lands in (untagged)
  // github#86, decisions/0011-a-live-rebuild-retakes-the-geometry-lock-at-rest
  // github#86 -- "fresh" is two passes inside the kept rings, not relayout()
  await p.j(`(function(){ __vg.setDim("tag"); return true; })()`);
  await settle(p);
  const start = await p.j(`(function(){ window.__live.a = window.__live.snap();
    var L = __vg.geomLock; window.__live.rings0 = L ? { r0: L.r0, maxR: L.maxR, dim: L.dim } : null;
    return { n: window.__live.a.n, dim: __vg.state.dim, rings: window.__live.rings0 }; })()`);
  const res = await p.j(`__vg.applyData(window.__live.withOneMore("__live/Zz Live Probe.md"))`);
  await settle(p);
  const after = await p.j(`(function(){
    var landed = window.__live.snap(), id = null;
    __vg.graph.forEachNode(function (i, a) { if (a.path === "__live/Zz Live Probe.md") id = i; });
    __vg.applyLayout(false); __vg.applyLayout(false);
    var L = __vg.geomLock;
    return { d: window.__live.drift(landed, window.__live.snap()), found: id !== null,
             g: id === null ? "" : __vg.groupOf(id), dim: __vg.state.dim, exit: __vg.lastCascade().exit,
             rings: L ? { r0: L.r0, maxR: L.maxR, dim: L.dim } : null };
  })()`);
  await p.j(`__vg.applyData(window.__live.without(window.__live.clone().nodes.length - 1))`);
  await settle(p);
  const back = await p.j(`window.__live.drift(window.__live.a, window.__live.snap())`);
  await p.j(`(function(){ __vg.setDim("folder"); return true; })()`);
  await settle(p);
  const r0Step = start.rings && after.rings ? Math.abs(after.rings.r0 - start.rings.r0) : NaN;
  const ok = start.dim === "tag" && res.applied && res.added === 1 && res.cascaded &&
             after.found && after.g === "(untagged)" && after.dim === "tag" &&
             after.d.moved === 0 && after.d.sized === 0 && after.d.bands === 0 &&
             !!start.rings && !!after.rings && start.rings.dim === "folder" && after.rings.dim === "folder" &&
             r0Step < 0.01 && back.moved === 0 && back.sized === 0;
  return { ok, detail: `on the ${start.dim} disc, ${start.n} -> ${start.n + 1} notes, cascade ${after.exit}; ` +
                       `arrival filed under ${after.g || "(nowhere)"}; settle vs the fixed point: ` +
                       `${after.d.moved} moved / ${after.d.sized} resized, ${after.d.bands} band flip(s); ` +
                       `rings ${start.rings ? start.rings.dim : "none"} -> ${after.rings ? after.rings.dim : "none"}, ` +
                       `r0 step ${isNaN(r0Step) ? "?" : r0Step.toFixed(4)}; restored to ${back.moved} off original` +
                       (back.who ? ` (worst ${back.worst}, ${back.who})` : "") };
  // github#151 -- leaves state.hidden: the tag disc seeds its defaults
}, { on: "all", leaves: ["state.hidden"] });

check("hover re-arms after the pointer leaves the stage", async (p) => {
  // github#7
  // github#58
  // github#63
  // github#7
  await settle(p);
  await camSettle(p);
  const w = await p.j(`__vg.demo.where("note","04") || __vg.demo.where("note","03")`);
  if (!w) return { ok: false, detail: "no note target resolved at all" };
  const camAtAim = await p.j(`__vg.renderer.getCamera().getState().ratio`);

  const enter = async (x, y) => {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 0 });
    await sleep(400);
    return p.j(`{hovered: __vg.state.hovered, t: __vg.hoverT}`);
  };

  const first = await enter(w.x, w.y);
  const away = await enter(5, 5);
  const back = await enter(w.x, w.y);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, buttons: 0 });
  await sleep(300);

  const AIMABLE_PX = 10;
  if (first.hovered !== w.expect && w.gap != null && w.gap < AIMABLE_PX) {
    return { ok: true,
             detail: `skipped -- too dense to aim (${w.gap}px clearance); the first hover ` +
                     `never landed, so there is nothing to re-arm` };
  }
  const ok = first.hovered === w.expect && away.hovered === null && back.hovered === w.expect;
  // github#7
  // github#63
  let why = "";
  if (!ok) {
    const dg = await p.j(`(function(){
      var a = __vg.graph.getNodeAttributes(${JSON.stringify(w.expect)});
      var o = document.getElementById("vg-graph").getBoundingClientRect();
      var v = __vg.renderer.graphToViewport({x: a.x, y: a.y});
      var el = document.elementFromPoint(${w.x}, ${w.y});
      var d = __vg.renderer.getNodeDisplayData(${JSON.stringify(w.expect)});
      return {dx: +(v.x + o.left - ${w.x}).toFixed(1), dy: +(v.y + o.top - ${w.y}).toFixed(1),
              r: d ? +__vg.renderer.scaleSize(d.size).toFixed(1) : null, hidden: d ? !!d.hidden : null,
              el: el ? (el.id || el.tagName + "." + el.className) : null, busy: __vg.demo.busy(),
              cam: +__vg.renderer.getCamera().getState().ratio.toFixed(4)};
    })()`).catch(() => null);
    if (dg) why = `; target now ${dg.dx},${dg.dy}px from the aim (radius ${dg.r}px` +
                  `${dg.hidden ? ", hidden" : ""}), element at aim ${dg.el || "none"}, ` +
                  `camera ratio ${(+camAtAim).toFixed(4)} at the aim -> ${dg.cam} now` +
                  `${dg.busy ? ", disc still moving" : ""}`;
  }
  return { ok,
           detail: `on ${first.hovered} (t ${first.t}), off ${away.hovered} (t ${away.t}), ` +
                   `back on ${back.hovered} (t ${back.t})` + why };
}, { clock: "real" });

// github#58
check("a sub-pixel dot can still be hovered", async (p) => {
  await settle(p);
  await camSettle(p);
  const pick = await p.j(`(function(){
    var best = null, bd = -1;
    __vg.graph.forEachNode(function (id) {
      if ((__vg.alpha[id] || 0) < 0.999) return;
      var d = __vg.graph.degree(id);
      if (d > bd || (d === bd && id < best)) { bd = d; best = id; }
    });
    if (!best) return null;
    var dd = __vg.renderer.getNodeDisplayData(best);
    return { id: best, size: dd.size, ratio: __vg.renderer.getCamera().getState().ratio }; })()`);
  if (!pick) return { ok: false, detail: "no visible note to aim at" };
  const WANT_PX = 0.6;
  const ratio = Math.min(40, Math.max(pick.ratio, pick.size / WANT_PX));
  await p.eval(`__vg.renderer.getCamera().setState({ x: 0.5, y: 0.5, ratio: ${ratio}, angle: 0 }); __vg.renderer.refresh(); void 0`);
  await p.eval(`new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); })`);
  const at = await p.j(`(function(){
    var a = __vg.graph.getNodeAttributes(${JSON.stringify(pick.id)});
    var o = document.getElementById("vg-graph").getBoundingClientRect();
    var v = __vg.renderer.graphToViewport({ x: a.x, y: a.y });
    return { x: v.x + o.left, y: v.y + o.top, r: __vg.renderer.scaleSize(__vg.renderer.getNodeDisplayData(${JSON.stringify(pick.id)}).size) }; })()`);
  const corners = [[Math.floor(at.x), Math.floor(at.y)], [Math.ceil(at.x), Math.floor(at.y)],
                   [Math.floor(at.x), Math.ceil(at.y)], [Math.ceil(at.x), Math.ceil(at.y)]];
  let hitSelf = 0, hitAny = 0, nearestHit = null;
  let nearest = corners[0], nd = Infinity;
  for (const c of corners) { const d = Math.hypot(c[0] - at.x, c[1] - at.y); if (d < nd) { nd = d; nearest = c; } }
  for (const c of corners) {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, buttons: 0 });
    await sleep(120);
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: c[0], y: c[1], buttons: 0 });
    await sleep(200);
    const h = await p.j(`__vg.state.hovered`);
    if (h) hitAny++;
    if (h === pick.id) hitSelf++;
    if (c === nearest) nearestHit = h;
  }
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, buttons: 0 });
  await sleep(300);
  await camReset(p);
  const ok = nearestHit === pick.id && hitAny === 4;
  return { ok,
           detail: `note ${pick.id} drawn at ${at.r.toFixed(2)}px radius (ratio ${ratio.toFixed(2)}): the nearest whole-pixel ` +
                   `pointer (${nd.toFixed(2)}px off) hovered ${nearestHit}; ${hitSelf}/4 whole-pixel corners hit it, ${hitAny}/4 hit a note` };
}, { on: ["demo-vault","test-vault"], clock: "real" });

check("a highlighted note is drawn larger", async (p) => {
  const r = await p.j(`(function(){
    var id = null, g = null;
    __vg.graph.forEachNode(function(i){ if (!id) { id = i; g = __vg.groupOf(i); } });
    return {g: g, id: id, before: +__vg.renderer.getNodeDisplayData(id).size.toFixed(2)};
  })()`);
  await p.eval(`__vg.state.highlight = {${JSON.stringify(r.g)}: true}; __vg.renderer.refresh(); void 0`);
  await sleep(700);
  const after = await p.j(`+__vg.renderer.getNodeDisplayData(${JSON.stringify(r.id)}).size.toFixed(2)`);
  await p.eval(`__vg.state.highlight = {}; __vg.renderer.refresh(); void 0`);
  await sleep(700);
  const ratio = after / r.before;
  return { ok: ratio > 1.3 && ratio < 1.7, detail: `${r.before} -> ${after} (${ratio.toFixed(2)}x)` };
}, { clock: "real" });

/* ----------------------------------------------------------------- camera --
 * Panning, wheel zoom and the two ways to reset. Driven with real input, because every one of
 * these is a gesture and three of them are sigma settings -- a constant that reads fine can
 * still be the wrong constant, and only the input says so.
 *
 * These leave the camera reset, so nothing after them inherits a moved view.
 */

async function camState(p) {
  return p.j(`(function(){ var c = __vg.renderer.getCamera().getState();
    return { x: +c.x.toFixed(4), y: +c.y.toFixed(4), ratio: +c.ratio.toFixed(4) }; })()`);
}

async function stageBox(p) {
  return p.j(`(function(){ var r = document.querySelector("#vg-graph").getBoundingClientRect();
    return { left: r.left, top: r.top, w: r.width, h: r.height,
             cx: r.left + r.width/2, cy: r.top + r.height/2 }; })()`);
}

// github#111 -- reads the page's own FIT_RATIO, not a copy
async function camReset(p) {
  const fr = await p.j(`__vg.FIT_RATIO`);
  await p.eval(`__vg.renderer.getCamera().setState({x:0.5,y:0.5,ratio:${fr},angle:0}); void 0`);
  await sleep(250);
  return fr;
}

async function camSettle(p, ms = 4000) {
  const deadline = Date.now() + ms;
  let prev = null, same = 0;
  for (;;) {
    const c = await camState(p);
    const key = c.x + "|" + c.y + "|" + c.ratio;
    if (key === prev) { if (++same >= 2) return c; } else { same = 0; }
    prev = key;
    if (Date.now() > deadline) return c;
    await sleep(60);
  }
}

check("one wheel notch is a step, not a leap", async (p) => {
  await camReset(p);
  const box = await stageBox(p);
  const a = await camState(p);
  await p.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: box.cx, y: box.cy, deltaX: 0, deltaY: -120 });
  const b = await camSettle(p);
  await camReset(p);
  const step = a.ratio / b.ratio;
  return {
    ok: step > 1.1 && step < 1.35,
    detail: `ratio ${a.ratio} -> ${b.ratio}, x${step.toFixed(3)} per notch (sigma's default is 1.7)`,
  };
});

check("dragging the stage pans the camera", async (p) => {
  await camReset(p);
  const box = await stageBox(p);
  const a = await camState(p);
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.cx, y: box.cy, button: "left", clickCount: 1, buttons: 1 });
  for (let k = 1; k <= 8; k++) {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.cx - k * 14, y: box.cy - k * 8, button: "left", buttons: 1 });
    await sleep(30);
  }
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.cx - 112, y: box.cy - 64, button: "left", clickCount: 1, buttons: 0 });
  const b = await camSettle(p);
  const sel = await p.j(`__vg.state.selected`);
  await camReset(p);
  return {
    ok: Math.abs(b.x - a.x) + Math.abs(b.y - a.y) > 0.01 &&
        Math.abs(b.ratio - a.ratio) < 1e-6 && sel === null,
    detail: `camera (${a.x}, ${a.y}) -> (${b.x}, ${b.y}), ratio held at ${b.ratio}, ` +
            `selection ${sel === null ? "untouched" : "CLEARED"}`,
  };
});

check("double-clicking the graph resets the view", async (p) => {
  await p.eval(`__vg.renderer.getCamera().setState({x:0.28,y:0.66,ratio:4.2,angle:0}); void 0`);
  await sleep(250);
  const box = await stageBox(p);
  const x = box.cx - 160, y = box.cy - 90;
  for (const n of [1, 2]) {
    await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: n, buttons: 1 });
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: n, buttons: 0 });
    await sleep(40);
  }
  const c = await camSettle(p);
  const fr = await camReset(p);
  return {
    ok: Math.abs(c.x - 0.5) < 0.002 && Math.abs(c.y - 0.5) < 0.002 && Math.abs(c.ratio - fr) < 0.02,
    detail: `from (0.28, 0.66) ratio 4.2 -> (${c.x}, ${c.y}) ratio ${c.ratio}; reset is (0.5, 0.5) ${fr}`,
  };
});

// github#4
check("the camera cluster is bottom-right, in order, and 31px", async (p) => {
  const box = await p.j(`(function(){
    var cam = document.querySelector("#vg-cam");
    if (!cam) return null;
    var g = document.querySelector("#vg-canvas").getBoundingClientRect();
    var ids = ["vg-zin", "vg-zout", "vg-reset", "vg-pan"];
    var out = { fromBottom: null, fromRight: null, buttons: [] };
    var cr = cam.getBoundingClientRect();
    out.fromBottom = Math.round(g.bottom - cr.bottom);
    out.fromRight = Math.round(g.right - cr.right);
    for (var i = 0; i < ids.length; i++) {
      var b = document.getElementById(ids[i]);
      if (!b) { out.buttons.push({ id: ids[i], missing: true }); continue; }
      var r = b.getBoundingClientRect();
      out.buttons.push({ id: ids[i], w: Math.round(r.width), h: Math.round(r.height),
                         top: Math.round(r.top), label: b.getAttribute("aria-label"),
                         svg: !!b.querySelector("svg"),
                         inside: r.top >= cr.top - 1 && r.bottom <= cr.bottom + 1 });
    }
    // The old Fit button in View is gone -- one job, one control.
    out.oldFit = !!document.querySelector("#vg-fit");
    // AND THE CARD YIELDS. They share the right-hand gutter, and of the two it is the card
    // that gives way: a control that relocates when a panel opens is a moving target. Forced
    // open with more content than could ever fit rather than by clicking a hub, because the
    // claim is about the max-height calc, not about any particular note.
    var d = document.querySelector("#vg-detail");
    if (d) {
      var wasHidden = d.hasAttribute("hidden"), html = d.innerHTML;
      d.removeAttribute("hidden");
      d.innerHTML = new Array(400).join("<p>tall</p>");
      var dr = d.getBoundingClientRect();
      out.cardClears = Math.round(cr.top - dr.bottom);
      d.innerHTML = html;
      if (wasHidden) d.setAttribute("hidden", "");
    }
    // github#79 -- a SIBLING left of the cluster, bottom-aligned with it, so the four
    // buttons keep their box AND the card keeps its max-height: the tile sits inside the
    // band --controls-h already reserves, so of the two neither has to yield.
    var ov = document.querySelector("#vg-ov");
    var vgroot = document.querySelector(".vault-graph");
    out.ovInCluster = !!(ov && cam.contains(ov));
    out.ovHiddenAtRest = !!(ov && ov.hidden);
    if (ov) {
      var wasOv = ov.hidden;
      ov.hidden = false;
      var or = ov.getBoundingClientRect();
      out.ovBox = { w: Math.round(or.width), h: Math.round(or.height) };
      out.ovBottomGap = Math.round(cr.bottom - or.bottom);
      out.ovSideGap = Math.round(cr.left - or.right);
      out.ovFromRight = Math.round(g.right - or.right);
      out.ovInStage = or.left >= g.left - 1 && or.bottom <= g.bottom + 1;
      if (d) {
        var capOf = function (v) {
          var w = vgroot.getAttribute("data-ov");
          vgroot.setAttribute("data-ov", v);
          var hid = d.hasAttribute("hidden");
          d.removeAttribute("hidden");
          var mh = getComputedStyle(d).maxHeight;
          if (hid) d.setAttribute("hidden", "");
          if (w === null) vgroot.removeAttribute("data-ov");
          else vgroot.setAttribute("data-ov", w);
          return mh;
        };
        out.cardCapOff = capOf("off");
        out.cardCapOn = capOf("on");
        var wasH2 = d.hasAttribute("hidden"), html2 = d.innerHTML;
        d.removeAttribute("hidden");
        d.innerHTML = new Array(400).join("<p>tall</p>");
        out.cardClearsOv = Math.round(or.top - d.getBoundingClientRect().bottom);
        d.innerHTML = html2;
        if (wasH2) d.setAttribute("hidden", "");
      }
      ov.hidden = wasOv;
    }
    return out;
  })()`);
  if (!box) return { ok: false, detail: "no #vg-cam inside the stage" };
  const bad = box.buttons.filter((b) => b.missing || b.w !== 31 || b.h !== 31 || !b.svg || !b.label);
  let ordered = true;
  for (let i = 1; i < box.buttons.length; i++) {
    if (box.buttons[i].missing || box.buttons[i - 1].missing) { ordered = false; break; }
    if (!(box.buttons[i].top > box.buttons[i - 1].top)) ordered = false;
  }
  return {
    ok: bad.length === 0 && ordered && !box.oldFit &&
        box.fromBottom >= 0 && box.fromBottom < 60 && box.fromRight >= 0 && box.fromRight < 60 &&
        box.buttons.every((b) => b.inside) && box.cardClears > 0 &&
        // github#79
        !box.ovInCluster && box.ovHiddenAtRest && box.ovBox && box.ovBox.w === box.ovBox.h &&
        box.ovBottomGap === 0 && box.ovSideGap === 8 && box.ovInStage &&
        box.cardCapOff === box.cardCapOn && box.cardClearsOv > 0,
    detail: bad.length
      ? `wrong: ${bad.map((b) => b.missing ? b.id + " missing" : b.id + " " + b.w + "x" + b.h).join(", ")}`
      : `${box.buttons.length} buttons at ${box.buttons[0].w}x${box.buttons[0].h}px, ` +
        `${box.fromBottom}px from the bottom and ${box.fromRight}px from the right, ` +
        `top-to-bottom ${box.buttons.map((b) => b.id.replace("vg-", "")).join(" ")}` +
        `${box.oldFit ? "; #vg-fit IS STILL THERE" : "; #vg-fit gone"}` +
        `; a full detail card clears it by ${box.cardClears}px` +
        `; the overview is ${box.ovInCluster ? "INSIDE THE CLUSTER" : "a sibling"}, ` +
        `hidden at rest ${box.ovHiddenAtRest}, ` +
        `${box.ovBox ? box.ovBox.w + "x" + box.ovBox.h : "missing"}px, ` +
        `bottom-aligned with the cluster (${box.ovBottomGap}px) and ${box.ovSideGap}px left of ` +
        `it, ${box.ovFromRight}px from the stage edge; the card's cap is ` +
        `${box.cardCapOff === box.cardCapOn ? "UNCHANGED (" + box.cardCapOn + ")" :
           "MOVED: " + box.cardCapOff + " -> " + box.cardCapOn} and a full card clears the ` +
        `tile by ${box.cardClearsOv}px`,
  };
});

// github#82
check("the panel toggles fold each panel away and give the space back", async (p) => {
  // github#82 -- pinned: this suite's own window is a grid slot
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  await p.send("Emulation.setDeviceMetricsOverride",
               { width: 1280, height: 900, deviceScaleFactor: dpr, mobile: false });
  await sleep(400);

  const shot = () => p.j(`(function(){
    var root = document.querySelector(".vault-graph");
    var box = function (sel) {
      var el = document.querySelector(sel);
      if (!el) return null;
      var b = el.getBoundingClientRect();
      return { x: Math.round(b.left), y: Math.round(b.top),
               w: Math.round(b.width), h: Math.round(b.height),
               // github#82 -- null offsetParent: not laid out at all
               laidOut: el.offsetParent !== null };
    };
    var sheetBtn = document.getElementById("vg-sheet");
    var bandBtn = document.getElementById("vg-band");
    return {
      root: box(".vault-graph"), sidebar: box("#vg-sidebar"), stage: box("#vg-stage"),
      heat: box("#vg-heat"), canvas: box("#vg-canvas"),
      sheet: root.getAttribute("data-sheet"), band: root.getAttribute("data-band"),
      sheetOpen: __vg.sheetOpen, bandOpen: __vg.bandOpen, narrow: __vg.narrow,
      expanded: sheetBtn ? sheetBtn.getAttribute("aria-expanded") : null,
      pressed: bandBtn ? bandBtn.getAttribute("aria-pressed") : null
    };
  })()`);

  const press = async (id) => {
    await p.eval(`(function(){ var b = document.getElementById("vg-${id}");
                               if (b) b.click(); })(); void 0`);
    await sleep(320);
  };
  const stored = () => p.j(`(function(){
    try { return JSON.parse(window.localStorage.getItem(SETTINGS_KEY) || "{}"); }
    catch (e) { return { unreadable: String((e && e.name) || e) }; }
  })()`);

  const a = await shot();
  if (a.narrow) {
    await p.send("Emulation.clearDeviceMetricsOverride");
    return { ok: false, detail: "the page still calls itself narrow at a 1280px override -- " +
                                "NARROW_PX in page.js and the breakpoint in page.css disagree" };
  }

  // github#82 -- the cluster: 31px squares at the disc's corner
  const btns = await p.j(`(function(){
    var g = document.querySelector("#vg-canvas").getBoundingClientRect();
    var mob = document.querySelector("#vg-mob");
    var mr = mob ? mob.getBoundingClientRect() : null;
    var out = { fromLeft: mr ? Math.round(mr.left - g.left) : null,
                fromTop: mr ? Math.round(mr.top - g.top) : null, buttons: [] };
    ["vg-sheet", "vg-band"].forEach(function (id) {
      var b = document.getElementById(id);
      if (!b) { out.buttons.push({ id: id, missing: true }); return; }
      var r = b.getBoundingClientRect();
      out.buttons.push({ id: id, w: Math.round(r.width), h: Math.round(r.height),
                         left: Math.round(r.left), svg: !!b.querySelector("svg"),
                         label: b.getAttribute("aria-label"),
                         inside: mr ? r.left >= mr.left - 1 && r.right <= mr.right + 1 : false });
    });
    return out;
  })()`);

  // github#82 -- neither auto-close may fold a column
  await p.eval(`__vg.renderer.emit("clickStage", {}); void 0`).catch(() => {});
  await sleep(200);
  const afterStageClick = await shot();
  const picked = await p.j(`(function(){
    var best = null, bd = -1;
    __vg.graph.forEachNode(function (id, at) { if (at.deg > bd) { bd = at.deg; best = id; } });
    if (best === null) return null;
    __vg.renderer.emit("clickNode", { node: best });
    return best;
  })()`);
  await sleep(280);
  const afterSelect = await shot();
  await p.eval(`__vg.renderer.emit("clickStage", {}); void 0`).catch(() => {});
  await sleep(200);

  await press("sheet");
  const b = await shot();
  const afterSheetStore = await stored();
  await press("band");
  const c = await shot();
  const afterBandStore = await stored();

  await press("sheet");
  await press("band");
  const d = await shot();
  await p.send("Emulation.clearDeviceMetricsOverride");
  await sleep(360);
  // github#151
  await storeBack(p, storedWas);

  const badBtn = btns.buttons.filter((x) => x.missing || x.w !== 31 || x.h !== 31 ||
                                            !x.svg || !x.label || !x.inside);
  const cluster = badBtn.length === 0 &&
                  btns.fromLeft !== null && btns.fromLeft >= 0 && btns.fromLeft < 60 &&
                  btns.fromTop !== null && btns.fromTop >= 0 && btns.fromTop < 60 &&
                  btns.buttons[1].left > btns.buttons[0].left;

  const heldOnStageClick = afterStageClick.sheet === "on" && afterStageClick.sheetOpen === true;
  const heldOnSelect = afterSelect.sheet === "on" && afterSelect.sheetOpen === true;

  const widthGain = b.canvas.w - a.canvas.w;
  const sheetFolds = b.sheet === "off" && b.sheetOpen === false && b.expanded === "false" &&
                     b.sidebar !== null && !b.sidebar.laidOut &&
                     widthGain === a.sidebar.w && b.stage.x === b.root.x &&
                     b.canvas.w === b.root.w;

  const heightGain = c.canvas.h - b.canvas.h;
  const bandFolds = c.band === "off" && c.bandOpen === false && c.pressed === "false" &&
                    c.heat !== null && !c.heat.laidOut &&
                    heightGain === a.heat.h && c.canvas.y === c.root.y &&
                    c.canvas.h === c.root.h && c.canvas.w === c.root.w;

  const restored = d.sheet === a.sheet && d.band === a.band &&
                   d.canvas.w === a.canvas.w && d.canvas.h === a.canvas.h;

  // github#82, github#4 -- the plugin's 44px is the other corner's problem
  const host = await p.j(`(function(){
    var root = document.querySelector(".vault-graph");
    var box = function (sel) { var b = document.querySelector(sel).getBoundingClientRect();
                               return { x: Math.round(b.left), y: Math.round(b.top),
                                        r: Math.round(b.right), b: Math.round(b.bottom) }; };
    var canvas = box("#vg-canvas");
    var read = function () {
      var m = box("#vg-mob"), c = box("#vg-cam");
      return { mob: m.x - canvas.x, mobTop: m.y - canvas.y,
               cam: canvas.r - c.r, camBottom: canvas.b - c.b };
    };
    var before = read();
    var had = root.style.getPropertyValue("--controls-inset");
    root.style.setProperty("--controls-inset", "44px");
    var after = read();
    if (had) root.style.setProperty("--controls-inset", had);
    else root.style.removeProperty("--controls-inset");
    return { before: before, after: after };
  })()`);
  const insetIsOwn = host.before.mob === host.after.mob &&
                     host.before.mobTop === host.after.mobTop &&
                     host.after.cam === 44 && host.after.camBottom === 44;

  // github#82 -- an unreadable store is reported, never failed on
  const storeLive = !afterSheetStore.unreadable && !afterBandStore.unreadable;
  const persists = !storeLive ||
                   (afterSheetStore.sheetOpen === false && afterBandStore.bandOpen === false);

  return {
    ok: cluster && insetIsOwn && heldOnStageClick && heldOnSelect && sheetFolds && bandFolds &&
        restored && persists,
    detail: badBtn.length
      ? `wrong: ${badBtn.map((x) => x.missing ? x.id + " missing"
                                              : x.id + " " + x.w + "x" + x.h).join(", ")}`
      : `2 buttons at ${btns.buttons[0].w}x${btns.buttons[0].h}px, ${btns.fromLeft}px from ` +
        `the canvas left edge and ${btns.fromTop}px from its top; canvas ` +
        `${a.canvas.w}x${a.canvas.h} -> ${b.canvas.w}x${b.canvas.h} folding the ` +
        `${a.sidebar.w}px sidebar -> ${c.canvas.w}x${c.canvas.h} folding the ${a.heat.h}px ` +
        `band (= the root's ${c.root.w}x${c.root.h}); back to ${d.canvas.w}x${d.canvas.h}; ` +
        `at --controls-inset 44px (the plugin's) the toggles hold ${host.after.mob}/` +
        `${host.after.mobTop} while the camera moves to ${host.after.cam}/${host.after.camBottom}; ` +
        `a stage click and opening note ${picked} left data-sheet ` +
        `${afterStageClick.sheet}/${afterSelect.sheet}; stored ${storeLive
          ? `sheetOpen ${afterSheetStore.sheetOpen}, bandOpen ${afterBandStore.bandOpen}`
          : `NOT MEASURED (localStorage ${afterSheetStore.unreadable})`}` +
        (cluster ? "" : "  <- THE CLUSTER IS NOT AT THE DISC'S TOP-LEFT") +
        (insetIsOwn ? "" : "  <- IT FOLLOWS --controls-inset, SO OBSIDIAN PUSHES IT 44px IN") +
        (heldOnStageClick && heldOnSelect ? "" : "  <- THE SIDEBAR FOLDED ITSELF") +
        (sheetFolds ? "" : "  <- THE SIDEBAR DID NOT GIVE ITS WIDTH BACK") +
        (bandFolds ? "" : "  <- THE BAND DID NOT GIVE ITS HEIGHT BACK") +
        (restored ? "" : "  <- THE ROUND TRIP DID NOT RESTORE THE BOX") +
        (persists ? "" : "  <- THE FOLD WAS NOT WRITTEN THROUGH"),
  };
});

// github#170, design/0013 -- the only checks here that emulate touch
const PHONE_HIT = 44;
// github#170 -- D-8: the band is read, not driven; its own floors
const PHONE_BAND_H = 26;
const PHONE_YEAR_H = 20;
const PHONE_DEVICES = [{ name: "iPhone 14", w: 390, h: 844 }, { name: "Pixel 7", w: 412, h: 915 }];
const PHONE_PROBE = `(function () {
  var box = function (el) {
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height),
             x: Math.round(r.left), y: Math.round(r.top),
             r2: Math.round(r.right), b2: Math.round(r.bottom) };
  };
  var root = document.querySelector(".vault-graph");
  var g = document.getElementById("vg-graph");
  var gb = g ? g.getBoundingClientRect() : null;
  // github#170 -- "over the disc" is over the CIRCLE, not its square
  // github#170 -- the corner a round disc leaves empty is where the toggle went
  var disc = null;
  if (gb && window.__vg && __vg.renderer && __vg.graph) {
    var R = __vg.renderer, G = __vg.graph;
    var dcx = gb.left + gb.width / 2, dcy = gb.top + gb.height / 2, far = 0;
    G.forEachNode(function (id) {
      var dd = R.getNodeDisplayData(id);
      if (!dd || dd.hidden) return;
      var v = R.graphToViewport(G.getNodeAttributes(id));
      var ax = v.x + gb.left - dcx, ay = v.y + gb.top - dcy;
      var reach = Math.sqrt(ax * ax + ay * ay) + R.scaleSize(dd.size);
      if (reach > far) far = reach;
    });
    // github#170 -- no dots drawn is no measurement; the box is the fallback
    if (far > 0) disc = { cx: dcx, cy: dcy, r: far };
  }
  var SEL = "#vg-cam button, #vg-mob button, #vg-ov, #vg-heatsrc button, #vg-recent button," +
            " #vg-compact, #vg-rangebox .dt, #vg-rangeall, #vg-years button," +
            " #vg-dim button, .dimall button, .tools button, .lgr .eye, .lgr .tw, .lg .only";
  var small = [], over = [], n = 0;
  Array.prototype.forEach.call(document.querySelectorAll(SEL), function (el) {
    var r = el.getBoundingClientRect();
    if (!r.width && !r.height) return;
    n++;
    var owner = el.id || (el.closest("[id]") ? el.closest("[id]").id : el.tagName);
    var name = el.id || owner + " " + (el.className || el.tagName);
    // github#170 D-6 -- the year strip is on a date axis, so its width is the data
    var yr = el.parentElement && el.parentElement.id === "vg-years";
    // github#170 D-8 -- the calendar is a reference, not a keypad: its own floor, by height
    var band = !!el.closest("#vg-heat");
    var bad = yr ? r.height < ${PHONE_YEAR_H}
            : band ? r.height < ${PHONE_BAND_H}
            : (r.width < ${PHONE_HIT} || r.height < ${PHONE_HIT});
    if (bad) small.push(name + " " + Math.round(r.width) + "x" + Math.round(r.height));
    // github#170 -- nearest point of the box to the centre, against the radius
    if (disc) {
      var qx = Math.max(r.left, Math.min(disc.cx, r.right));
      var qy = Math.max(r.top, Math.min(disc.cy, r.bottom));
      var gap = Math.sqrt((qx - disc.cx) * (qx - disc.cx) + (qy - disc.cy) * (qy - disc.cy));
      if (gap < disc.r) {
        over.push(name + " " + Math.round(gap) + "px from the centre, disc r " +
                  Math.round(disc.r));
      }
    } else if (gb && !(r.right <= gb.left || r.left >= gb.right ||
                       r.bottom <= gb.top || r.top >= gb.bottom)) {
      // github#170 -- unmeasurable must not read as clean; the square is stricter
      over.push(name + " over the disc's box (the drawn disc could not be measured)");
    }
  });
  var hrow = document.querySelector("#vg-heat .hrow"), outside = [], lines = {};
  if (hrow) {
    var hb = hrow.getBoundingClientRect();
    Array.prototype.forEach.call(hrow.children, function (c) {
      var r = c.getBoundingClientRect();
      if (!r.width && !r.height) return;
      if (r.left < hb.left - 0.5 || r.right > hb.right + 0.5) {
        outside.push((c.id || c.className) + " " + Math.round(r.left) + ".." + Math.round(r.right));
      }
      if (c.id) lines[c.id] = Math.round(r.top);
    });
  }
  // github#170 D-8 -- one line, never two: a wrapped lens costs the band a whole row
  var lensRow = document.getElementById("vg-recent"), lensLines = 0;
  if (lensRow) {
    var tops = {};
    Array.prototype.forEach.call(lensRow.children, function (c) {
      var r = c.getBoundingClientRect();
      if (r.width || r.height) tops[Math.round(r.top)] = 1;
    });
    lensLines = Object.keys(tops).length;
  }
  var pan = document.getElementById("vg-pan");
  var band = document.getElementById("vg-band");
  var sheet = document.getElementById("vg-sheet");
  return { phone: !!__vg.phone, narrow: !!__vg.narrow,
           lensLines: lensLines,
           // github#170 -- the calendar starts folded on a phone; there is a way back
           bandOpen: !!__vg.bandOpen, dataBand: root.getAttribute("data-band"),
           bandLaidOut: !!(document.getElementById("vg-heat") || {}).offsetParent,
           mob: box(document.getElementById("vg-mob")),
           disc: disc ? { cx: Math.round(disc.cx), cy: Math.round(disc.cy),
                          r: Math.round(disc.r) } : null,
           bandBtn: !!(band && band.offsetParent),
           sheetBtn: !!(sheet && sheet.offsetParent),
           coarse: !!(window.matchMedia && matchMedia("(pointer: coarse)").matches),
           scrollH: root.scrollHeight, clientH: root.clientHeight,
           overflowY: getComputedStyle(root).overflowY,
           graph: box(g), sidebar: box(document.getElementById("vg-sidebar")),
           heat: box(document.getElementById("vg-heat")),
           panning: !!__vg.panEnabled,
           liveSetting: !!__vg.renderer.getSetting("enableCameraPanning"),
           panLaidOut: !!(pan && pan.offsetParent),
           controls: n, small: small, over: over,
           hrowOutside: outside, compactY: lines["vg-compact"], rangeY: lines["vg-rangebox"] };
})()`;

// github#170, design/0013 -- bandOpen is read at mount, so boot at size
// github#170 -- and a default is what a reader who never chose gets
const reboot = async (p) => {
  await p.eval(`(function () {
    try {
      var k = window.SETTINGS_KEY;
      if (!k) return;
      var v = JSON.parse(window.localStorage.getItem(k) || "{}");
      delete v.bandOpen;
      window.localStorage.setItem(k, JSON.stringify(v));
    } catch (e) { /* github#170 -- a page with no store has nothing to forget */ }
  })(); void 0`).catch(() => {});
  await p.eval(`location.reload(); void 0`).catch(() => {});
  await sleep(1200);
  for (let i = 0; i < 160; i++) {
    if (await p.j(`!!(window.__vg && __vg.renderer && __vg.graph)`).catch(() => false)) break;
    await sleep(250);
  }
  for (let i = 0; i < 200; i++) {
    if (!(await p.j(`!!__vg.demo.busy()`).catch(() => false))) break;
    await sleep(150);
  }
  await sleep(400);
};

// github#170 -- see .ai-context/mobile-harness.md
const settlePan = async (p) => {
  await toRest(p);
  await sleep(1200);
  let prev = null, stable = 0;
  for (let i = 0; i < 25 && stable < 3; i++) {
    const now = await p.j(`__vg.panEnabled + "/" +
                           __vg.renderer.getSetting("enableCameraPanning")`);
    stable = now === prev ? stable + 1 : 0;
    prev = now;
    await sleep(200);
  }
};

// github#170
check("a phone gets the disc whole and clear, on a page that scrolls", async (p) => {
  // github#151 -- the phone path writes the store; put back what was there
  const storedWas = await storeSnap(p);
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  // github#170 -- these emulate touch, so they own putting the page back
  const restore = async () => {
    await p.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
    await p.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await sleep(500);
    // github#170 -- a phone-booted page is not a desktop one; boot it again
    await reboot(p);
    await settlePan(p);
  };
  const said = [], bad = [];
  try {
    for (const d of PHONE_DEVICES) {
      // github#170 -- the device before its viewport; see mobile-harness.md
      await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
      await p.send("Emulation.setDeviceMetricsOverride",
                   { width: d.w, height: d.h, deviceScaleFactor: dpr, mobile: true });
      await sleep(700);
      // github#170 -- boot it at this size; the default is a mount read
      await reboot(p);
      // github#170 -- see .ai-context/mobile-harness.md
      await settlePan(p);
      // github#170 -- the trace below scrolls the page; measure from the top
      await p.eval(`document.querySelector(".vault-graph").scrollTop = 0; void 0`);
      await sleep(200);
      const r = await p.j(PHONE_PROBE);
      const say = (cond, what) => { if (!cond) bad.push(d.name + ": " + what); return cond; };

      say(r.coarse && r.phone, `the page does not call itself a phone (coarse ${r.coarse}, ` +
                               `__vg.phone ${r.phone}) -- NARROW_PX and page.css disagree`);
      say(r.over.length === 0, `${r.over.join(", ")} over the disc`);
      say((r.overflowY === "auto" || r.overflowY === "scroll") && r.scrollH > r.clientH,
          `the page does not scroll (overflow-y ${r.overflowY}, ${r.scrollH} in ${r.clientH})`);
      say(!!r.graph && !!r.sidebar && r.sidebar.y >= r.graph.b2 - 1,
          `the panel is not below the disc (panel top ${r.sidebar && r.sidebar.y}, ` +
          `disc ends ${r.graph && r.graph.b2})`);
      // github#170 -- the disc is the first thing on screen, not a reference band
      say(!r.bandOpen && r.dataBand === "off" && !r.bandLaidOut,
          `the calendar did not start folded (__vg.bandOpen ${r.bandOpen}, ` +
          `data-band ${r.dataBand}, laid out ${r.bandLaidOut})`);
      say(!!r.graph && r.graph.y <= 1,
          `the disc does not start the page (disc top ${r.graph && r.graph.y})`);
      // github#170 -- the toggle is in the disc square's own top-left corner
      // github#170 -- a 0x0 box sits inside every corner; require a real one
      say(!!r.mob && r.mob.w > 0 && r.mob.h > 0 &&
          !!r.graph && r.mob.x >= r.graph.x - 1 && r.mob.y >= r.graph.y - 1 &&
          r.mob.r2 <= r.graph.x + r.graph.w / 2 && r.mob.b2 <= r.graph.y + r.graph.h / 2,
          `the calendar's toggle is not in the disc's top-left corner ` +
          `(toggle ${r.mob && r.mob.x},${r.mob && r.mob.y}..${r.mob && r.mob.r2},` +
          `${r.mob && r.mob.b2}; disc square ${r.graph && r.graph.x},${r.graph && r.graph.y} ` +
          `${r.graph && r.graph.w}x${r.graph && r.graph.h})`);
      say(r.bandBtn && !r.sheetBtn,
          `the calendar's toggle is ${r.bandBtn ? "drawn" : "NOT DRAWN"} and the sheet's is ` +
          `${r.sheetBtn ? "STILL DRAWN" : "not"}`);
      say(!r.panning && !r.panLaidOut,
          `pan is ${r.panning ? "ON" : "off"} and its toggle is ` +
          `${r.panLaidOut ? "drawn" : "not drawn"}`);

      // github#170 -- folded is a fold, not a removal: the toggle brings it back
      // github#170 -- and everything INSIDE the band can only be measured open
      const tapBand = async () => {
        await p.eval(`document.getElementById("vg-band").click(); void 0`);
        await sleep(900);
        await p.eval(`document.querySelector(".vault-graph").scrollTop = 0; void 0`);
        await sleep(200);
        return p.j(PHONE_PROBE);
      };
      const ro = await tapBand();
      say(ro.bandOpen && ro.dataBand === "on" && ro.bandLaidOut,
          `the toggle did not open the calendar (__vg.bandOpen ${ro.bandOpen}, ` +
          `data-band ${ro.dataBand}, laid out ${ro.bandLaidOut})`);
      say(!!ro.heat && !!ro.graph && ro.heat.b2 <= ro.graph.y + 1,
          `the opened band is not above the disc (band ends ${ro.heat && ro.heat.b2}, ` +
          `disc starts ${ro.graph && ro.graph.y})`);
      say(ro.over.length === 0, `${ro.over.join(", ")} over the disc with the band open`);
      say(ro.lensLines === 1, `the recent lens wrapped onto ${ro.lensLines} lines`);
      say(ro.small.length === 0, `${ro.small.length} control(s) under their floor ` +
                                 `(${PHONE_HIT}px, or ${PHONE_BAND_H}/${PHONE_YEAR_H}px tall ` +
                                 `inside the calendar): ` + ro.small.join(", "));
      say(ro.hrowOutside.length === 0,
          `band controls outside their row: ${ro.hrowOutside.join(", ")}`);
      say(ro.compactY !== undefined && ro.compactY === ro.rangeY,
          `the compact toggle is on its own line (y ${ro.compactY} against the range's ` +
          `${ro.rangeY})`);
      // github#170 -- and folds again, back to the geometry r was measured at
      const rf = await tapBand();
      say(!rf.bandOpen && rf.dataBand === "off" && !rf.bandLaidOut &&
          !!rf.graph && rf.graph.y <= 1,
          `the toggle did not fold the calendar again (__vg.bandOpen ${rf.bandOpen}, ` +
          `data-band ${rf.dataBand}, disc top ${rf.graph && rf.graph.y})`);

      // github#170 -- a thumb lands on the disc; it must scroll from there
      const gx = r.graph ? r.graph.x + Math.round(r.graph.w / 2) : Math.round(d.w / 2);
      const gy = r.graph ? r.graph.y + Math.round(r.graph.h / 2) : Math.round(d.h / 4);
      await p.eval(`(function () { window.__sev = [];
        var l = document.querySelector("#vg-graph .vg-layer-mouse"); if (!l) return false;
        window.__soff = function () {};
        ["touchstart", "touchmove"].forEach(function (t) {
          var h = function (e) { window.__sev.push(t + ":" + (e.cancelable ? "live" : "TAKEN") +
            ":" + (e.defaultPrevented ? "prevented" : "free")); };
          l.addEventListener(t, h, false);
          var prev = window.__soff;
          window.__soff = function () { l.removeEventListener(t, h, false); prev(); };
        }); return true; })()`);
      for (const [type, pts] of [["touchStart", [{ x: gx, y: gy, id: 1 }]],
                                 ["touchMove", [{ x: gx, y: gy - 40, id: 1 }]],
                                 ["touchMove", [{ x: gx, y: gy - 100, id: 1 }]],
                                 ["touchEnd", []]]) {
        await p.send("Input.dispatchTouchEvent", { type, touchPoints: pts }).catch(() => {});
        await sleep(60);
      }
      await sleep(250);
      const trace = await p.j(`(window.__sev || []).join(" | ")`);
      await p.eval(`if (window.__soff) window.__soff(); void 0`);
      const freed = trace.indexOf("touchmove:live:prevented") < 0 && trace.indexOf("TAKEN") >= 0;
      say(freed, `a thumb cannot scroll the page from the disc [${trace}] ` +
                 `(panEnabled ${r.panning}, enableCameraPanning ${r.liveSetting}, ` +
                 `touch-action ${await p.j(
                   `getComputedStyle(document.querySelector("#vg-graph .vg-layer-mouse")).touchAction`)})`);
      const cam = await p.j(`(function () { var c = __vg.renderer.getCamera().getState();
                             return { x: c.x, y: c.y }; })()`);
      say(Math.abs(cam.x - 0.5) < 1e-6 && Math.abs(cam.y - 0.5) < 1e-6,
          `that swipe panned the camera to ${cam.x.toFixed(4)},${cam.y.toFixed(4)}`);

      // github#170 -- and the same while a cascade walks, not only at rest
      const g2 = await biggestGroup(p);
      let midOver = [];
      if (g2) {
        await clickEye(p, g2);
        await sleep(240);
        midOver = (await p.j(PHONE_PROBE)).over;
        await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
        await sleep(200);
        await toRest(p);
      }
      say(midOver.length === 0, `mid-cascade, ${midOver.join(", ")} over the disc`);
      // github#170 -- D-9: a fitted disc has nowhere to pan to; a zoomed one does
      // github#170 -- not settlePan: that clicks Fit, the thing being measured
      const panAt = async () => {
        let prev = null, stable = 0;
        for (let i = 0; i < 25 && stable < 3; i++) {
          const now = await p.j(`__vg.panEnabled + "/" + __vg.camAtRest`);
          stable = now === prev ? stable + 1 : 0;
          prev = now;
          await sleep(160);
        }
        return p.j(`__vg.panEnabled`);
      };
      const atRest = await panAt();
      await p.eval(`(function () { var b = document.getElementById("vg-zin");
                     if (b) { b.click(); b.click(); } })(); void 0`);
      const zoomed = await panAt();
      await p.eval(`(function () { var b = document.getElementById("vg-reset");
                     if (b) b.click(); })(); void 0`);
      const refit = await panAt();
      say(!atRest && zoomed && !refit,
          `pan across a zoom: at rest ${atRest}, zoomed in ${zoomed}, back at fit ${refit}`);

      said.push(`${d.name}: band folded at load, disc ${r.graph.w}x${r.graph.h} at ` +
                `${r.graph.y} (drawn r ${r.disc && r.disc.r}), toggle ${r.mob.w}x${r.mob.h} at ` +
                `${r.mob.x},${r.mob.y}, panel at ${r.sidebar.y}, scrolls by ` +
                `${r.scrollH - r.clientH}px; opened: band ${ro.heat.h}px at ${ro.heat.y}, ` +
                `disc at ${ro.graph.y}, lens on ${ro.lensLines} line, ${ro.controls} ` +
                `controls with ${ro.small.length} under ${PHONE_HIT}, pan ` +
                `${r.panning ? "on" : "off"}`);
    }

    // github#170, design/0013 -- a desk's stored open must not reach a phone
    // github#170 -- nor its own tap write over one; found on the real vault
    const stored = await p.j(`(function () {
      try {
        var k = window.SETTINGS_KEY;
        if (!k) return false;
        var v = JSON.parse(window.localStorage.getItem(k) || "{}");
        v.bandOpen = true;
        window.localStorage.setItem(k, JSON.stringify(v));
        return JSON.parse(window.localStorage.getItem(k)).bandOpen === true;
      } catch (e) { return false; }
    })()`);
    if (!stored) bad.push(`could not store a band choice to check a phone ignores it`);
    await p.eval(`location.reload(); void 0`).catch(() => {});
    await sleep(1200);
    for (let i = 0; i < 160; i++) {
      if (await p.j(`!!(window.__vg && __vg.renderer && __vg.graph)`).catch(() => false)) break;
      await sleep(250);
    }
    await sleep(600);
    const rs = await p.j(PHONE_PROBE);
    if (!(rs.phone && !rs.bandOpen && rs.dataBand === "off")) {
      bad.push(`a desk's stored "open" reached a phone (__vg.phone ${rs.phone}, ` +
               `__vg.bandOpen ${rs.bandOpen}, data-band ${rs.dataBand})`);
    }
    // github#170 -- opening it here leaves the desk's choice as it was
    await p.eval(`document.getElementById("vg-band").click(); void 0`);
    await sleep(900);
    const kept = await p.j(`(function () {
      try {
        return JSON.parse(window.localStorage.getItem(window.SETTINGS_KEY) || "{}").bandOpen;
      } catch (e) { return "unreadable"; }
    })()`);
    const openedHere = await p.j(`!!__vg.bandOpen`);
    if (kept !== true || !openedHere) {
      bad.push(`a phone's tap wrote over the desk's choice (stored now ${kept}, ` +
               `opened here ${openedHere})`);
    }
    said.push(`a desk's stored "open" does not reach a phone, and a tap here left it ${kept}`);
  } finally {
    await restore();
    // github#151
    await storeBack(p, storedWas);
  }
  return { ok: bad.length === 0, detail: said.join(" | ") + (bad.length ? "  <- " + bad.join("; ") : "") };
});

// github#170 -- the other half of the predicate: narrow alone is not a phone
check("a narrow window with a pointer keeps the desktop's answer", async (p) => {
  // github#151 -- the phone path writes the store; put back what was there
  const storedWas = await storeSnap(p);
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  let r = null;
  try {
    await p.send("Emulation.setDeviceMetricsOverride",
                 { width: 390, height: 844, deviceScaleFactor: dpr, mobile: false });
    await sleep(700);
    // github#170 -- booted here, so the calendar's default is the real one
    await reboot(p);
    await settlePan(p);
    r = await p.j(PHONE_PROBE);
  } finally {
    await p.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    // github#151 -- the resize saves again a frame later, so restore after it
    await settle(p);
    await sleep(1200);
    await storeBack(p, storedWas);
    await sleep(500);
    await reboot(p);
    await settlePan(p);
  }
  // github#170 -- the calendar folds for a phone, never a narrow mouse
  const ok = r && !r.coarse && !r.phone && r.narrow && r.panning && r.panLaidOut &&
             r.overflowY === "hidden" && r.bandOpen && r.dataBand === "on";
  return {
    ok: !!ok,
    detail: `390x844 with a fine pointer: coarse ${r && r.coarse}, __vg.narrow ${r && r.narrow}, ` +
            `__vg.phone ${r && r.phone}, overflow-y ${r && r.overflowY}, ` +
            `pan ${r && r.panning ? "on" : "OFF"}, toggle ` +
            `${r && r.panLaidOut ? "drawn" : "NOT DRAWN"}, calendar ` +
            `${r && r.bandOpen ? "open" : "FOLDED"} (data-band ${r && r.dataBand})` +
            (ok ? "" : "  <- A NARROW DESKTOP WINDOW TOOK THE PHONE LAYOUT"),
  };
  // github#151 -- leaves store.settings: the resize saves after the check
}, { leaves: ["store.settings"] });

// github#173, design/0013 -- the three items that reproduced, one check each
const PHONE_TRACE_ON = `(function () { window.__sev = [];
  var l = document.querySelector("#vg-graph .vg-layer-mouse"); if (!l) return false;
  window.__soff = function () {};
  ["touchstart", "touchmove"].forEach(function (t) {
    var h = function (e) { window.__sev.push(t + "/" + e.touches.length + ":" +
      (e.cancelable ? "live" : "TAKEN") + ":" +
      (e.defaultPrevented ? "prevented" : "free")); };
    l.addEventListener(t, h, false);
    var prev = window.__soff;
    window.__soff = function () { l.removeEventListener(t, h, false); prev(); };
  }); return true; })()`;

const traceOff = async (p) => {
  const t = await p.j(`(window.__sev || []).join(" | ")`);
  await p.eval(`if (window.__soff) window.__soff(); void 0`);
  return t;
};
// github#173 -- a real finger; see .ai-context/mobile-harness.md
const finger = async (p, type, pts) => {
  await p.send("Input.dispatchTouchEvent", { type, touchPoints: pts }).catch(() => {});
  await sleep(60);
};
const camRatio = (p) => p.j(`+__vg.renderer.getCamera().getState().ratio.toFixed(5)`);
// github#173 -- the disc's centre now, not before a scroll
const discAt = (p) => p.j(`(function () { var g = document.getElementById("vg-graph");
  var r = g.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
// github#173, github#170 -- not settlePan: that clicks Fit, the thing measured
const panSettled = async (p) => {
  let prev = null, stable = 0;
  for (let i = 0; i < 25 && stable < 3; i++) {
    const now = await p.j(`__vg.panEnabled + "/" + __vg.camAtRest + "/" +
                           __vg.renderer.getCamera().getState().ratio`);
    stable = now === prev ? stable + 1 : 0;
    prev = now;
    await sleep(160);
  }
};
const phoneOn = async (p, d, dpr) => {
  // github#170 -- the device before its viewport; see mobile-harness.md
  await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await p.send("Emulation.setDeviceMetricsOverride",
               { width: d.w, height: d.h, deviceScaleFactor: dpr, mobile: true });
  await sleep(700);
  await reboot(p);
  await settlePan(p);
};
const phoneOff = async (p) => {
  await p.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
  await p.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
  await sleep(500);
  await reboot(p);
  await settlePan(p);
};

// github#173 -- item 1: every settings change pushes this
check("a settings push keeps a phone's zoom", async (p) => {
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const said = [], bad = [];
  const putBack = await keepSettings(p);
  try {
    for (const d of PHONE_DEVICES) {
      await phoneOn(p, d, dpr);
      const rest = await camRatio(p), panRest = await p.j(`!!__vg.panEnabled`);
      if (panRest) bad.push(`${d.name}: pan was already armed at fit (ratio ${rest})`);
      // github#170, design/0013 -- the zoom is what arms pan on a phone
      await p.eval(`(function () { var b = document.getElementById("vg-zin");
                     if (b) { b.click(); b.click(); } })(); void 0`);
      await panSettled(p);
      const zoomed = await camRatio(p), panZoom = await p.j(`!!__vg.panEnabled`);
      if (!(zoomed < rest - 1e-4 && panZoom)) {
        bad.push(`${d.name}: the zoom did not arm pan (ratio ${rest} -> ${zoomed}, ` +
                 `pan ${panZoom}) -- nothing to discard, so this check cannot fail`);
      }
      // github#173 -- exactly what plugin/main.js applyHiddenDefaults() does
      await p.eval(`__vg.setPanEnabled(true); void 0`);
      await sleep(900);
      await panSettled(p);
      const after = await camRatio(p), panAfter = await p.j(`!!__vg.panEnabled`);
      if (Math.abs(after - zoomed) > 1e-4 || !panAfter) {
        bad.push(`${d.name}: a settings push discarded the zoom (ratio ${zoomed} -> ` +
                 `${after}, pan ${panZoom} -> ${panAfter})`);
      }
      // github#173 -- and at fit it still answers false, so pan is not simply on
      await p.eval(`(function () { var b = document.getElementById("vg-reset");
                     if (b) b.click(); })(); void 0`);
      await settlePan(p);
      await p.eval(`__vg.setPanEnabled(true); void 0`);
      await sleep(600);
      await settlePan(p);
      const panFit = await p.j(`!!__vg.panEnabled`);
      if (panFit) bad.push(`${d.name}: a settings push armed pan on a fitted disc`);
      said.push(`${d.name}: fit ${rest} pan off, zoomed ${zoomed} pan on, after the push ` +
                `${after} pan ${panAfter ? "on" : "OFF"}, refit pan ${panFit ? "ON" : "off"}`);
    }
    // github#173 -- off a phone the settings row still wins, as it always did
    await phoneOff(p);
    await p.eval(`__vg.setPanEnabled(false); void 0`);
    await sleep(700);
    const deskOff = await p.j(`!!__vg.panEnabled`);
    await p.eval(`__vg.setPanEnabled(true); void 0`);
    await sleep(700);
    const deskOn = await p.j(`!!__vg.panEnabled`);
    if (deskOff || !deskOn) {
      bad.push(`a desk no longer follows the settings row (off -> ${deskOff}, on -> ${deskOn})`);
    }
    said.push(`a desk still follows the row: off ${deskOff}, on ${deskOn}`);
  } finally {
    await phoneOff(p);
    await putBack();
  }
  return { ok: bad.length === 0,
           detail: said.join(" | ") + (bad.length ? "  <- " + bad.join("; ") : "") };
});

// github#173 -- item 2: bandOpen was a mount read, the layout a query
check("the calendar follows a phone that rotates", async (p) => {
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const said = [], bad = [];
  const putBack = await keepSettings(p);
  const store = (v) => p.j(`(function () { try {
      var k = window.SETTINGS_KEY; if (!k) return "no key";
      var s = JSON.parse(window.localStorage.getItem(k) || "{}");
      ${v === undefined ? "" : `s.bandOpen = ${v}; window.localStorage.setItem(k, JSON.stringify(s));`}
      return String(JSON.parse(window.localStorage.getItem(k) || "{}").bandOpen);
    } catch (e) { return "unreadable"; } })()`);
  const at = async (w, h) => {
    await p.send("Emulation.setDeviceMetricsOverride",
                 { width: w, height: h, deviceScaleFactor: dpr, mobile: true });
    await sleep(1400);
    return p.j(`(function () { var root = document.querySelector(".vault-graph");
      return JSON.stringify({ phone: !!__vg.phone, bandOpen: !!__vg.bandOpen,
        dataBand: root.getAttribute("data-band"),
        laidOut: !!(document.getElementById("vg-heat") || {}).offsetParent }); })()`)
      .then(JSON.parse);
  };
  try {
    await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    // github#173 -- a coarse device narrow enough to be a phone
    await p.send("Emulation.setDeviceMetricsOverride",
                 { width: 700, height: 900, deviceScaleFactor: dpr, mobile: true });
    await sleep(700);
    const wrote = await store(true);
    if (wrote !== "true") bad.push(`could not store a desk's open (${wrote})`);
    await p.eval(`location.reload(); void 0`).catch(() => {});
    await sleep(1200);
    for (let i = 0; i < 160; i++) {
      if (await p.j(`!!(window.__vg && __vg.renderer && __vg.graph)`).catch(() => false)) break;
      await sleep(250);
    }
    await sleep(600);
    const booted = await at(700, 900);
    if (!(booted.phone && !booted.bandOpen && booted.dataBand === "off")) {
      bad.push(`700x900 coarse did not fold (phone ${booted.phone}, bandOpen ` +
               `${booted.bandOpen}, data-band ${booted.dataBand})`);
    }
    // github#173 -- rotate: the same device, wide enough to stop being a phone
    const wide = await at(900, 700);
    if (!(!wide.phone && wide.bandOpen && wide.dataBand === "on" && wide.laidOut)) {
      bad.push(`rotating to 900x700 kept the phone's fold (phone ${wide.phone}, ` +
               `bandOpen ${wide.bandOpen}, data-band ${wide.dataBand}, laid out ${wide.laidOut}) ` +
               `-- the desk's stored open did not come back`);
    }
    // github#173 -- and a tap at desk width is the desk's, written through
    await p.eval(`document.getElementById("vg-band").click(); void 0`);
    await sleep(900);
    const folded = await store();
    const foldedHere = await p.j(`!!__vg.bandOpen`);
    if (folded !== "false" || foldedHere) {
      bad.push(`a tap at desk width was not written through (stored ${folded}, ` +
               `bandOpen ${foldedHere})`);
    }
    // github#173 -- back folds; out again honours the new choice
    const back = await at(700, 900);
    if (!(back.phone && !back.bandOpen && back.dataBand === "off")) {
      bad.push(`rotating back to 700x900 did not fold (phone ${back.phone}, ` +
               `bandOpen ${back.bandOpen}, data-band ${back.dataBand})`);
    }
    const again = await at(900, 700);
    if (!(!again.phone && !again.bandOpen)) {
      bad.push(`the desk's new "folded" was not honoured on the way out (phone ` +
               `${again.phone}, bandOpen ${again.bandOpen}) -- storedBand went stale`);
    }
    // github#173, github#170 -- a phone's tap still writes nothing
    const onPhone = await at(700, 900);
    const was = await store();
    await p.eval(`document.getElementById("vg-band").click(); void 0`);
    await sleep(900);
    const kept = await store();
    const openedHere = await p.j(`!!__vg.bandOpen`);
    if (kept !== was || !openedHere) {
      bad.push(`a phone's tap did not open the band for the session only (stored ` +
               `${was} -> ${kept}, opened here ${openedHere}, phone ${onPhone.phone})`);
    }
    said.push(`booted 700x900 coarse folded, rotated to 900x700 open, a desk tap stored ` +
              `${folded}, rotated back folded, out again ${again.bandOpen ? "open" : "folded"}, ` +
              `a phone's tap opened it and left the store ${kept}`);
  } finally {
    await phoneOff(p);
    await putBack();
  }
  return { ok: bad.length === 0,
           detail: said.join(" | ") + (bad.length ? "  <- " + bad.join("; ") : "") };
});

// github#173 -- item 3: what the flight claims, what a late finger does
check("a swipe after Fit still scrolls, and a late finger still pinches", async (p) => {
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const said = [], bad = [];
  const swipe = async (p2, c) => {
    await p2.eval(PHONE_TRACE_ON);
    await finger(p2, "touchStart", [{ x: c.x, y: c.y, id: 1 }]);
    await finger(p2, "touchMove", [{ x: c.x, y: c.y - 40, id: 1 }]);
    await finger(p2, "touchMove", [{ x: c.x, y: c.y - 100, id: 1 }]);
    await finger(p2, "touchEnd", []);
    return traceOff(p2);
  };
  const free = (t) => t.indexOf("live:prevented") < 0 && t.indexOf("TAKEN") >= 0;
  try {
    for (const d of PHONE_DEVICES) {
      await phoneOn(p, d, dpr);
      await p.eval(`document.querySelector(".vault-graph").scrollTop = 0; void 0`);
      await sleep(200);
      const c = await discAt(p);

      // github#173 -- the control: a thumb on a resting disc is the browser's
      const rest = await swipe(p, c);
      if (!free(rest)) {
        bad.push(`${d.name}: a thumb cannot scroll from a resting disc [${rest}] ` +
                 `-- the control failed, so the row below means nothing`);
      }
      // github#173 -- and the same swipe inside fit()'s 380ms flight
      await settlePan(p);
      await p.eval(`(function () { var b = document.getElementById("vg-reset");
                     if (b) b.click(); })(); void 0`);
      const flying = await p.j(`!!__vg.renderer.getCamera().enabledPanning`);
      const after = await swipe(p, c);
      if (!flying) {
        bad.push(`${d.name}: the fit flight was over before the swipe (enabledPanning ` +
                 `${flying}) -- this check could not have failed`);
      }
      if (!free(after)) {
        bad.push(`${d.name}: the fit flight claimed the swipe [${after}]`);
      }
      await sleep(700);
      await settlePan(p);

      // github#173 -- the other half does NOT reproduce; the measurement
      const pinch = async (late) => {
        await p.eval(`(function () { var b = document.getElementById("vg-reset");
                       if (b) b.click(); })(); void 0`);
        await sleep(900);
        await settlePan(p);
        // github#173 -- the swipes above really scroll; aim from the top again
        await p.eval(`document.querySelector(".vault-graph").scrollTop = 0; void 0`);
        await sleep(200);
        const c = await discAt(p);
        const from = await camRatio(p);
        if (late) {
          await finger(p, "touchStart", [{ x: c.x, y: c.y, id: 1 }]);
          await finger(p, "touchMove", [{ x: c.x, y: c.y - 40, id: 1 }]);
          await finger(p, "touchMove", [{ x: c.x, y: c.y - 100, id: 1 }]);
          await finger(p, "touchStart", [{ x: c.x, y: c.y - 100, id: 1 },
                                         { x: c.x + 60, y: c.y, id: 2 }]);
          await finger(p, "touchMove", [{ x: c.x, y: c.y - 140, id: 1 },
                                        { x: c.x + 140, y: c.y + 40, id: 2 }]);
          await finger(p, "touchMove", [{ x: c.x, y: c.y - 180, id: 1 },
                                        { x: c.x + 220, y: c.y + 80, id: 2 }]);
        } else {
          await finger(p, "touchStart", [{ x: c.x, y: c.y, id: 1 },
                                         { x: c.x + 60, y: c.y, id: 2 }]);
          await finger(p, "touchMove", [{ x: c.x, y: c.y - 40, id: 1 },
                                        { x: c.x + 140, y: c.y + 40, id: 2 }]);
          await finger(p, "touchMove", [{ x: c.x, y: c.y - 80, id: 1 },
                                        { x: c.x + 220, y: c.y + 80, id: 2 }]);
        }
        const to = await camRatio(p);
        await finger(p, "touchEnd", [{ x: c.x + 220, y: c.y + 80, id: 2 }]);
        await finger(p, "touchEnd", []);
        await sleep(300);
        return { from, to, by: +(from / to).toFixed(3) };
      };
      const clean = await pinch(false), late = await pinch(true);
      if (clean.by < 2) {
        bad.push(`${d.name}: the control pinch barely zoomed (x${clean.by}, ` +
                 `${clean.from} -> ${clean.to})`);
      }
      if (late.by < 1.3) {
        bad.push(`${d.name}: a late second finger lost the pinch (x${late.by}, ` +
                 `${late.from} -> ${late.to})`);
      }
      said.push(`${d.name}: at rest [${rest}], after Fit [${after}]; pinch x${clean.by} ` +
                `both down, x${late.by} second finger late`);
    }
  } finally {
    await phoneOff(p);
  }
  return { ok: bad.length === 0,
           detail: said.join(" | ") + (bad.length ? "  <- " + bad.join("; ") : "") };
});

// github#175, design/0013 -- the four items raised after github#173 merged
// github#175 -- items 1 and 2: setPan(false) flew a disc home
check("a swipe in the tail of a fit flight still scrolls", async (p) => {
  // github#151, github#180 -- the phone path writes the store
  const storedWas = await storeSnap(p);
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const said = [], bad = [];
  const swipe = async (c) => {
    await p.eval(PHONE_TRACE_ON);
    await finger(p, "touchStart", [{ x: c.x, y: c.y, id: 1 }]);
    // github#175 -- the flag claimsTouch reads, sampled after stopAnimation()
    const held = await p.j(`!!__vg.renderer.getCamera().enabledPanning`);
    await finger(p, "touchMove", [{ x: c.x, y: c.y - 40, id: 1 }]);
    await finger(p, "touchMove", [{ x: c.x, y: c.y - 100, id: 1 }]);
    await finger(p, "touchEnd", []);
    return { trace: await traceOff(p), held };
  };
  const free = (t) => t.indexOf("live:prevented") < 0 && t.indexOf("TAKEN") >= 0;
  try {
    for (const d of PHONE_DEVICES) {
      await phoneOn(p, d, dpr);
      // github#175 -- the settled ratio at rest IS fitRatio(); nothing to expose
      const FIT = await camRatio(p);
      if (await p.j(`!!__vg.panEnabled`)) {
        bad.push(`${d.name}: pan was armed at fit (ratio ${FIT})`);
      }
      await p.eval(`(function () { var b = document.getElementById("vg-zin");
                     if (b) { b.click(); b.click(); } })(); void 0`);
      await sleep(700);
      await panSettled(p);
      const zoomed = await camRatio(p);
      if (!(zoomed < FIT - 1e-4 && await p.j(`!!__vg.panEnabled`))) {
        bad.push(`${d.name}: the zoom did not arm pan (${FIT} -> ${zoomed}) -- ` +
                 `nothing would claim the swipe, so this check cannot fail`);
      }
      await p.eval(`document.querySelector(".vault-graph").scrollTop = 0; void 0`);
      await sleep(150);
      const c = await discAt(p);
      await p.eval(`(function () { var b = document.getElementById("vg-reset");
                     if (b) b.click(); })(); void 0`);
      // github#175, github#180 -- the tail of a 380ms flight, where the ratio climbs back
      // github#175, github#180 -- over phonePanWanted()'s own threshold. A fixed sleep(345)
      // github#175, github#180 -- took one sample and left the swipe to whatever CDP
      // github#175, github#180 -- round-trip jitter landed around that instant -- flaky by
      // github#175, github#180 -- as little as 0.00009 of the ratio. Poll into the band
      // github#175, github#180 -- itself instead, and swipe the moment it is entered, so
      // github#175, github#180 -- the sample cannot miss by a fraction of a percent the way
      // github#175, github#180 -- a single fixed-delay read can.
      const threshold = FIT * 0.995, ceiling = FIT - 1e-5;
      let tail = await camRatio(p);
      for (const dl = Date.now() + 379; Date.now() < dl && !(tail > threshold && tail < ceiling);) {
        tail = await camRatio(p);
      }
      const { trace, held } = await swipe(c);
      // github#175 -- both halves, or a pass is meaningless: the finger has to
      // github#175 -- land with the flight still up AND past the pan threshold
      if (!(tail > threshold && tail < ceiling)) {
        bad.push(`${d.name}: the finger missed the tail (ratio ${tail}, fit ${FIT}, ` +
                 `threshold ${+threshold.toFixed(5)}) -- retimed, not fixed`);
      }
      if (held) {
        bad.push(`${d.name}: panning was armed as the swipe began -- setPan(false) ` +
                 `flew a disc already home [${trace}]`);
      }
      if (!free(trace)) {
        bad.push(`${d.name}: the flight's tail claimed the swipe [${trace}]`);
      }
      said.push(`${d.name}: fit ${FIT}, zoomed ${zoomed}, at the tail ${tail}, ` +
                `panning ${held ? "ARMED" : "off"}, [${trace}]`);
      await sleep(700);
      await settlePan(p);
    }
  } finally {
    await phoneOff(p);
    // github#151, github#180
    await storeBack(p, storedWas);
  }
  return { ok: bad.length === 0,
           detail: said.join(" | ") + (bad.length ? "  <- " + bad.join("; ") : "") };
});

// github#179 -- see .ai-context/awaiting-a-page-promise.md
const RIDE_CAP_MS = 5000;
const rideCap = (promise, what) => {
  // github#179 -- the race's loser still settles, and may reject
  promise.catch(() => {});
  return Promise.race([promise, new Promise((_, rej) => {
    const t = setTimeout(() => rej(new Error(`${what} did not settle in ${RIDE_CAP_MS}ms`)),
                         RIDE_CAP_MS);
    if (t.unref) t.unref();
  })]);
};

// github#175 -- item 3 did NOT reproduce; asserted, not fixed
// github#179 -- p.eval awaits; p.j stringifies the Promise first
check("a settings push during a fit flight changes nothing", async (p) => {
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const said = [], bad = [];
  // github#175 -- the same flight twice, with and without the push that
  // github#175 -- applyHiddenDefaults() makes; the two rides have to agree
  // github#179 -- a throwing tick stops the sampler, with its message
  // github#179 -- rideCap() ends a page that stopped ticking at all
  const ride = (push) => rideCap(p.eval(`(function () {
    var s = [], t0 = Date.now(), pushed = -1;
    var b = document.getElementById("vg-reset");
    if (!b) return Promise.resolve(JSON.stringify({ why: "the page has no #vg-reset" }));
    b.click();
    return new Promise(function (res) {
      var stop = function (why) {
        clearInterval(iv);
        res(JSON.stringify({ s: s, pushed: pushed, why: why }));
      };
      var iv = setInterval(function () {
        try {
          var t = Date.now() - t0, st = __vg.renderer.getCamera().getState();
          if (${push ? "true" : "false"} && pushed < 0 && t >= 110) {
            pushed = t; __vg.setPanEnabled(true);
          }
          s.push([t, +st.ratio.toFixed(5), __vg.panEnabled ? 1 : 0,
                  __vg.renderer.getSetting("enableCameraPanning") ? 1 : 0]);
          if (t > 1500) stop("");
        } catch (e) { stop("the sampler threw: " + ((e && e.message) || e)); }
      }, 30);
    });
  })()`), `the ${push ? "pushed" : "plain"} ride`).then(JSON.parse);
  const read = (r) => {
    const a = r.s || [];
    const edge = (k) => {
      for (let i = 1; i < a.length; i++) if (!a[i][k] && a[i - 1][k]) return a[i][0];
      return -1;
    };
    return { panOff: edge(2), panningOff: edge(3), pushed: r.pushed, why: r.why || "",
             samples: a.length,
             flips: a.reduce((n, x, i) => n + (i && x[2] !== a[i - 1][2] ? 1 : 0), 0) };
  };
  try {
    await phoneOn(p, PHONE_DEVICES[0], dpr);
    const out = [];
    for (const push of [false, true]) {
      await settlePan(p);
      await p.eval(`(function () { var b = document.getElementById("vg-zin");
                     if (b) { b.click(); b.click(); } })(); void 0`);
      await sleep(700);
      await panSettled(p);
      if (!(await p.j(`!!__vg.panEnabled`))) {
        bad.push(`the zoom did not arm pan, so the push has no transient to read`);
      }
      out.push(read(await ride(push)));
      await sleep(600);
    }
    const plain = out[0], pushed = out[1];
    // github#179 -- a ride that stopped early measured nothing
    for (const [name, r] of [["plain", plain], ["pushed", pushed]]) {
      if (r.why) bad.push(`the ${name} ride stopped early: ${r.why}`);
      else if (r.samples < 40) {
        bad.push(`the ${name} ride sampled ${r.samples} time(s) over 1500ms -- ` +
                 `too coarse to place an edge`);
      }
    }
    if (pushed.pushed < 0) bad.push(`the push never fired -- this could not have failed`);
    if (pushed.flips !== plain.flips) {
      bad.push(`the push changed how often pan flipped (${plain.flips} -> ${pushed.flips})`);
    }
    // github#175 -- 60ms is two sample periods; the measured spread was 1ms
    if (Math.abs(pushed.panningOff - plain.panningOff) > 60) {
      bad.push(`the push extended the flying (panning off ${plain.panningOff}ms -> ` +
               `${pushed.panningOff}ms)`);
    }
    // github#175 -- and one 380ms ride, not the two items 1 and 2 used to leave
    if (!(plain.panningOff > 300 && plain.panningOff < 700)) {
      bad.push(`the disc did not fly home exactly once (panning off at ` +
               `${plain.panningOff}ms against a 380ms flight)`);
    }
    said.push(`no push: pan off ${plain.panOff}ms, panning off ${plain.panningOff}ms, ` +
              `flips ${plain.flips} | pushed at ${pushed.pushed}ms: pan off ` +
              `${pushed.panOff}ms, panning off ${pushed.panningOff}ms, flips ${pushed.flips}`);
  } finally {
    await phoneOff(p);
  }
  return { ok: bad.length === 0,
           detail: said.join(" | ") + (bad.length ? "  <- " + bad.join("; ") : "") };
});

// github#175 -- item 4: the flip re-assigned storedBand to itself and saved
check("a rotation to landscape writes the host nothing", async (p) => {
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const said = [], bad = [];
  const at = async (w, h) => {
    await p.send("Emulation.setDeviceMetricsOverride",
                 { width: w, height: h, deviceScaleFactor: dpr, mobile: true });
    await sleep(1400);
    return p.j(`(function () { var r = document.querySelector(".vault-graph");
      return JSON.stringify({ phone: !!__vg.phone, bandOpen: !!__vg.bandOpen,
        dataBand: r.getAttribute("data-band"),
        laidOut: !!(document.getElementById("vg-heat") || {}).offsetParent }); })()`)
      .then(JSON.parse);
  };
  try {
    await p.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await p.send("Emulation.setDeviceMetricsOverride",
                 { width: 700, height: 900, deviceScaleFactor: dpr, mobile: true });
    await sleep(700);
    // github#175 -- a desk that stored "open", so the flip has one to restore
    await p.eval(`(function () { var k = window.SETTINGS_KEY;
      var s = JSON.parse(window.localStorage.getItem(k) || "{}");
      s.bandOpen = true; window.localStorage.setItem(k, JSON.stringify(s)); })(); void 0`);
    await p.eval(`location.reload(); void 0`).catch(() => {});
    await sleep(1200);
    for (let i = 0; i < 160; i++) {
      if (await p.j(`!!(window.__vg && __vg.renderer && __vg.graph)`).catch(() => false)) break;
      await sleep(250);
    }
    await sleep(600);
    const folded = await at(700, 900);
    if (!(folded.phone && !folded.bandOpen)) {
      bad.push(`700x900 coarse did not fold (phone ${folded.phone}, bandOpen ` +
               `${folded.bandOpen}) -- there is no flip to count`);
    }
    // github#175 -- onBandOpen here IS saveSettings({bandOpen}); count the calls
    const wrapped = await p.j(`(function () { window.__vgBw = 0;
      var o = window.saveSettings; if (typeof o !== "function") return false;
      window.__vgBwOff = function () { window.saveSettings = o; };
      window.saveSettings = function (patch) {
        if (patch && Object.prototype.hasOwnProperty.call(patch, "bandOpen")) window.__vgBw++;
        return o(patch);
      }; return true; })()`);
    if (!wrapped) bad.push(`no saveSettings to wrap -- the count would mean nothing`);
    const wide = await at(900, 700);
    const writes = await p.j(`window.__vgBw`);
    await p.eval(`if (window.__vgBwOff) window.__vgBwOff(); void 0`);
    if (!(!wide.phone && wide.bandOpen && wide.dataBand === "on" && wide.laidOut)) {
      bad.push(`rotating to 900x700 lost the desk's open (phone ${wide.phone}, ` +
               `bandOpen ${wide.bandOpen}, data-band ${wide.dataBand}, laid out ` +
               `${wide.laidOut}) -- github#173's restore must survive this`);
    }
    if (writes !== 0) {
      bad.push(`the rotation wrote the host ${writes} time(s) for a stored value`);
    }
    // github#175 -- a real desk choice still writes: the gate is "it moved"
    await p.eval(`document.getElementById("vg-band").click(); void 0`);
    await sleep(900);
    const stored = await p.j(`(function () { try { return String(JSON.parse(
      window.localStorage.getItem(window.SETTINGS_KEY) || "{}").bandOpen);
    } catch (e) { return "unreadable"; } })()`);
    if (stored !== "false") {
      bad.push(`a tap at desk width stopped being written through (stored ${stored})`);
    }
    said.push(`folded at 700x900, rotated to 900x700 open and laid out, host writes ` +
              `${writes}, a desk tap still stored ${stored}`);
  } finally {
    await phoneOff(p);
  }
  return { ok: bad.length === 0,
           detail: said.join(" | ") + (bad.length ? "  <- " + bad.join("; ") : "") };
});

// github#175 -- item 5: the allocation github#173 took out of phone()
check("narrow() costs no MediaQueryList", async (p) => {
  const per = (expr, n) => p.j(`(function () { var c = 0, o = window.matchMedia;
    window.matchMedia = function (q) { c++; return o.call(window, q); };
    try { for (var i = 0; i < ${n}; i++) { ${expr} } } finally { window.matchMedia = o; }
    return c / ${n}; })()`);
  const narrow = await per(`void __vg.narrow;`, 20);
  const phone = await per(`void __vg.phone;`, 20);
  const bad = [];
  if (narrow !== 0) bad.push(`narrow() builds ${narrow} MediaQueryList per read`);
  // github#175 -- github#173's hoist, so a regression there surfaces here too
  if (phone !== 0) bad.push(`phone() builds ${phone} MediaQueryList per read`);
  return { ok: bad.length === 0,
           detail: `matchMedia per read: narrow() ${narrow}, phone() ${phone}` +
                   (bad.length ? `  <- ${bad.join("; ")}` : "") };
});

// github#13

// github#13
check("the disc's density follows the notes on screen", async (p) => {
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  await camReset(p);

  const at = async (keepFrac) => {
    await p.eval(`(function(){
      var order = __vg.groupOrder();
      var keep = Math.max(1, Math.round(order.length * ${keepFrac}));
      var h = {};
      order.forEach(function (g, i) { if (i >= keep) h[g] = true; });
      __vg.state.hidden.folder = h; __vg.syncAlpha(); __vg.applyLayout(false);
      __vg.renderer.refresh();
    })()`);
    await sleep(400);
    // github#186 -- at ratio 1, so the screen floor reads alike in every state
    await p.eval("__vg.renderer.getCamera().setState({ ratio: 1 }); void 0");
    await sleep(150);
    const r = await p.j("__vg.densityReport()");
    // github#186 -- every shown dot's radius, bounded against its own rest
    r.sizes = await p.j(`(function () { var o = {}; __vg.graph.forEachNode(function (id) {
      var d = __vg.renderer.getNodeDisplayData(id);
      if (!d || d.hidden || (__vg.alpha[id] || 0) < 0.999) return;
      o[id] = __vg.renderer.scaleSize(d.size); }); return o; })()`);
    return r;
  };

  const rows = [await at(1), await at(0.8), await at(0.6), await at(0.4)];
  const lat = [];
  for (const k of [1, 0.8, 0.6, 0.4]) {
    await p.eval(`(function(){
      var order = __vg.groupOrder();
      var keep = Math.max(1, Math.round(order.length * ${k}));
      var h = {};
      order.forEach(function (g, i) { if (i >= keep) h[g] = true; });
      __vg.state.hidden.folder = h; __vg.syncAlpha(); __vg.applyLayout(false);
      __vg.renderer.refresh();
    })()`);
    await sleep(400);
    lat.push(await p.j(`(function(){ var d = __vg.debugDump();
      return { keep: ${k},
               // BOTH HALVES FROM THE SAME MEASUREMENT. The radial pitch is taken from the
               // drawn radii -- (outer - inner) / (rows - 1) -- rather than from the reported
               // spacing, because the reported one can describe a different layout than the one
               // on screen: measured here, a band drawn with a 169-unit step reported a
               // 381-unit pitch, and the ratio was reading that disagreement rather than the
               // lattice. Measured against measured, there is nothing to be stale.
               o: d.bands.outer && d.bands.outer.rows > 1
                 ? { n: d.bands.outer.notes, step: d.bands.outer.step35,
                     rows: d.bands.outer.rows, dot: d.bands.outer.dotRadius.med,
                     pitch: (d.bands.outer.outer - d.bands.outer.inner)
                            / (d.bands.outer.rows - 1) } : null,
               i: d.bands.inner && d.bands.inner.rows > 1
                 ? { n: d.bands.inner.notes, step: d.bands.inner.step35,
                     rows: d.bands.inner.rows, dot: d.bands.inner.dotRadius.med,
                     pitch: (d.bands.inner.outer - d.bands.inner.inner)
                            / (d.bands.inner.rows - 1) } : null }; })()`));
  }
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  await camReset(p);

  const free = rows.filter((r) => r.pitchRoot && r.sp < 2.59);
  const roots = free.map((r) => r.pitchRoot);
  const spread = roots.length > 1 ? Math.max(...roots) / Math.min(...roots) : 1;

  const sq = [];
  for (const L of lat) {
    for (const [band, v] of [["outer", L.o], ["inner", L.i]]) {
      if (!v || v.n < 9 || v.rows < 2 || !(v.pitch > 1) || !(v.step > 1)) continue;
      sq.push({ keep: L.keep, band: band, n: v.n, rows: v.rows,
                step: Math.round(v.step), pitch: Math.round(v.pitch),
                ratio: Math.round((v.step / v.pitch) * 100) / 100,
                ds: Math.round((2 * (v.dot || 0) / v.step) * 100) / 100 });
    }
  }
  const worstSq = sq.reduce((a, b) =>
    (Math.abs(Math.log(b.ratio)) > Math.abs(Math.log(a.ratio)) ? b : a), sq[0] || { ratio: 1 });
  const SQ_LO = 1 / 1.75, SQ_HI = 1.75;
  const square_ok = !sq.length || sq.every((q) => q.ratio >= SQ_LO && q.ratio <= SQ_HI);

  const base = rows[0];
  const widest = rows.reduce((a, b) => (b.sp > a.sp ? b : a), rows[0]);
  const grew = widest.sp > 1.05 ? widest.sizeMedian / base.sizeMedian : 1;
  const dss = sq.map((q) => q.ds).filter((v) => v > 0);
  const dsLo = dss.length ? Math.min(...dss) : 1, dsHi = dss.length ? Math.max(...dss) : 1;
  // github#186 -- the lattice follows the notes; a dot stays within
  // github#186 -- the accepted count floor may exceed DOT_GROW_MAX
  const GROW = (await p.j("__vg.debugDump().dots.growMax").catch(() => null)) || 3;
  let under = 0, over = 0, compared = 0, worstLo = 1, worstHi = 1;
  for (const r of rows.slice(1)) {
    const countFloor = Math.min(7.5, 1.5 + 0.7 * Math.log2(Math.max(1, Object.keys(base.sizes).length / Math.max(1, Object.keys(r.sizes).length))));
    for (const id of Object.keys(r.sizes || {})) {
      const a = base.sizes ? base.sizes[id] : undefined;
      if (!(a > 0)) continue;
      compared++;
      const q = r.sizes[id] / a;
      if (q < 0.97) { under++; if (q < worstLo) worstLo = q; }
      if (r.sizes[id] > Math.max(GROW * a, countFloor) * 1.03) { over++; if (q > worstHi) worstHi = q; }
    }
  }
  const size_ok = under === 0 && over === 0;

  return {
    ok: square_ok && size_ok,
    detail: `step/pitch per band over ${sq.length} sampled states: ` +
            sq.map((q) => `${q.band[0]}${q.n}:${q.ratio}/d${q.ds}`).join(" ") +
            ` -- worst square ${worstSq.ratio} (needs ${SQ_LO.toFixed(2)}-${SQ_HI.toFixed(2)}),` +
            ` ${compared} dot-states against their unfiltered size: ${under} under (worst ${worstLo.toFixed(2)}x), ` +
            `${over} past the rest/count bound (worst ${worstHi.toFixed(2)}x); median dot grew ${grew.toFixed(2)}x, ` +
            `diameter/step ${dsLo}-${dsHi} (context, not asserted)` +
            `; context, not asserted: pitch*sqrt(shown) ` +
            roots.map((v) => Math.round(v)).join("/") + ` spread ${spread.toFixed(3)}x` +
            `; spacing reached ${widest.sp} at ${widest.shown} of ` +
            `${base.shown} shown, median dot ${base.sizeMedian} -> ${widest.sizeMedian}` +
            ` (${grew.toFixed(2)}x)`,
  };
}, { on: "all" });

// github#186
check("hidden defaults do not change visible geometry or dots on mount and Refresh", hiddenBaselineCheck);
check("hidden defaults do not change visible geometry or dots after animated Refresh", hiddenBaselineCheck,
  { clock: "real" });
check("hidden defaults do not change the separate unlinked group", p => hiddenBaselineCheck(p, false));
check("a cascade keeps moving notes inside separate wedges", cascadeWedgesCheck,
  { on: ["demo-vault", "shape-vault", "tag-vault"], clock: "real" });

check("a page that lays out filtered still takes its dots' rest from the unfiltered disc", async (p) => {
  const clear = `__vg.state.hidden[__vg.state.dim] = Object.fromEntries(
    __vg.groupOrder().filter(g => __vg.hiddenByDefault(g)).map(g => [g, true])); __vg.state.hiddenSub = {};
    __vg.state.from = null; __vg.state.to = null; __vg.state.until = null;
    __vg.syncAlpha(); __vg.applyLayout(false); void 0`;
  await p.eval(clear);
  await sleep(200);
  const direct = await p.j(`__vg.restDots()`);
  const hid = await p.j(`(function () {
    var order = __vg.groupOrder();
    var g = order.filter(function (x) { return !__vg.hiddenByDefault(x); })[0];
    var h = Object.assign({}, __vg.state.hidden[__vg.state.dim]); h[g] = true;
    __vg.forgetRest();
    __vg.state.hidden[__vg.state.dim] = h; __vg.syncAlpha(); __vg.applyLayout(false);
    return g; })()`);
  await sleep(200);
  const retaken = await p.j(`__vg.restDots()`);
  await p.eval(`__vg.state.until = Math.max(2, Math.round(__vg.graph.order * 0.1));
    __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  const ranged = await p.j(`__vg.restDots()`);
  await p.eval(clear);
  await sleep(200);
  await camReset(p);

  const ids = Object.keys(direct);
  let missing = 0, worst = 0, drift = 0;
  for (const id of ids) {
    if (!(retaken[id] > 0)) { missing++; continue; }
    const d = Math.abs(retaken[id] / direct[id] - 1);
    if (d > worst) worst = d;
    if (ranged[id] !== retaken[id]) drift++;
  }
  return {
    ok: ids.length > 0 && missing === 0 && worst < 0.01 && drift === 0,
    detail: `${ids.length} dots at the unfiltered rest; with "${hid}" hidden and the rest forgotten, ` +
            `${ids.length - missing} retaken (${missing} missing), worst ${(worst * 100).toFixed(2)}% off ` +
            `(needs <1%); a sparse timeline then moved ${drift} of them (needs 0)`,
  };
}, { on: "all" });

// github#186
check("a rest taken at one stage size still bounds the dots at another", async (p) => {
  const SIZES = `(function () { var R = __vg.renderer, o = {};
    __vg.graph.forEachNode(function (id) { if ((__vg.alpha[id] || 0) > 0.5) o[id] = R.scaleSize(R.getNodeDisplayData(id).size); });
    return o; })()`;
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const was = await p.j(`JSON.stringify(__vg.state.hidden[__vg.state.dim] || {})`);
  const hid = await p.j(`(function () {
    var order = __vg.groupOrder(), g = order[order.length - 1], h = {}; h[g] = true;
    __vg.forgetRest();
    __vg.state.hidden[__vg.state.dim] = h; __vg.syncAlpha(); __vg.applyLayout(false);
    return g; })()`);
  await sleep(200);
  let carried, retaken;
  try {
    await p.send("Emulation.setDeviceMetricsOverride", { width: 760, height: 640, deviceScaleFactor: dpr, mobile: false });
    await sleep(900);
    await settle(p);
    await p.eval(`__vg.applyLayout(false); void 0`);
    await sleep(200);
    carried = await p.j(SIZES);
    await p.eval(`__vg.forgetRest(); __vg.applyLayout(false); void 0`);
    await sleep(200);
    retaken = await p.j(SIZES);
  } finally {
    await p.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await sleep(600);
    await p.eval(`__vg.state.hidden[__vg.state.dim] = ${was}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
    await sleep(200);
    await camReset(p);
  }
  const ids = Object.keys(retaken);
  let worst = 0, off = 0;
  for (const id of ids) {
    const d = Math.abs((carried[id] || 0) / retaken[id] - 1);
    if (d > 0.01) off++;
    if (d > worst) worst = d;
  }
  return {
    ok: ids.length > 0 && off === 0,
    detail: `"${hid}" hidden, rest taken, stage resized to 760x640: ${off} of ${ids.length} dots ` +
            `differ from a rest retaken at the new size by more than 1% (worst ${(worst * 100).toFixed(1)}%)`,
  };
}, { on: "all" });

// github#171
check("a dot is the same size against the lattice in a bigger window", async (p) => {
  const UNITS = `(function () { var R = __vg.renderer, u = __vg.densityReport().unitPx, o = {};
    __vg.graph.forEachNode(function (id) { var d = R.getNodeDisplayData(id);
      if ((__vg.alpha[id] || 0) > 0.5 && d && !d.hidden) o[id] = R.scaleSize(d.size) / u; });
    return o; })()`;
  const dpr = await p.j(`window.devicePixelRatio || 1`);
  const at = async (width, height) => {
    await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: dpr, mobile: false });
    await sleep(900);
    await settle(p);
    await camReset(p);
    await p.eval(`__vg.applyLayout(false); void 0`);
    await sleep(300);
    return p.j(UNITS);
  };
  let small, big;
  try {
    small = await at(1700, 1100);
    big = await at(2400, 1560);
  } finally {
    await p.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await sleep(600);
    await settle(p);
    await camReset(p);
  }
  const ids = Object.keys(small).filter((id) => big[id] > 0);
  let worst = 0, off = 0;
  for (const id of ids) {
    const d = Math.abs(big[id] / small[id] - 1);
    if (d > 0.01) off++;
    if (d > worst) worst = d;
  }
  return {
    ok: ids.length > 0 && off === 0,
    detail: `stage at 1700x1100 then 2400x1560: ${off} of ${ids.length} dots change their size in ` +
            `lattice units by more than 1% (worst ${(worst * 100).toFixed(2)}%)`,
  };
}, { on: "all" });

// github#13
check("the hub stays the same share of the disc as it is filtered", async (p) => {
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  const full = await p.j("__vg.densityReport()");

  await p.eval(`(function(){
    var order = __vg.groupOrder();
    var keep = Math.max(1, Math.round(order.length * 0.5));
    var h = {};
    order.forEach(function (g, i) { if (i >= keep) h[g] = true; });
    __vg.state.hidden.folder = h; __vg.syncAlpha(); __vg.applyLayout(false);
    __vg.renderer.refresh();
  })()`);
  await sleep(400);
  const half = await p.j("__vg.densityReport()");

  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  await camReset(p);

  const drift = Math.abs(half.holeShare - full.holeShare);
  const reaches = half.reach >= 0.95;
  return {
    ok: reaches ? drift < 0.06 : true,
    detail: `hole ${full.holeShare} of the disc at ${full.shown} shown, ` +
            `${half.holeShare} at ${half.shown} -- drift ${drift.toFixed(3)}` +
            (reaches ? ` (needs <0.060)`
                     : ` NOT ASSERTED: the disc only reaches ${half.reach} of the lock, so no ` +
                       `survivor can hold the radius the share depends on`),
  };
}, { on: "all" });

// github#13
check("fit frames the disc that is actually there", async (p) => {
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  // github#151 -- toRest(), not camSettle(): the page says it is at rest
  await toRest(p);
  const full = await camState(p);
  const base = await p.j(`__vg.FIT_RATIO`); // github#111

  const hid = await p.j(`(function(){
    var order = __vg.groupOrder();
    var keep = order.slice(-2);
    var h = {};
    order.forEach(function (g) { if (keep.indexOf(g) < 0) h[g] = true; });
    __vg.state.hidden.folder = h; __vg.syncAlpha(); __vg.applyLayout(false);
    var max = 0;
    __vg.graph.forEachNode(function (id, a) {
      if ((__vg.alpha[id] || 0) <= 0.004) return;
      var r = Math.hypot(a.x, a.y); if (r > max) max = r;
    });
    return { kept: keep.length, hidden: Object.keys(h).length, extent: Math.round(max) };
  })()`);
  await sleep(250);
  // github#151 -- as above: the landed ratio is the whole assertion here
  await toRest(p);
  const small = await camState(p);

  const dens = await p.j(`__vg.densityReport()`);
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  // github#151 -- wait the re-fit out, then come home the page's own way
  await settle(p);
  await toRest(p);
  const want = base * Math.max(0.12, Math.min(1.35, dens.reach));
  return {
    ok: Math.abs(full.ratio - base) < 0.02 && Math.abs(small.ratio - want) < 0.03 &&
        Math.abs(small.x - 0.5) < 0.002 && Math.abs(small.y - 0.5) < 0.002,
    detail: `full vault ratio ${full.ratio}; with ${hid.hidden} of ${hid.hidden + hid.kept} ` +
            `groups hidden the disc reaches ${hid.extent} (${dens.reach} of the lock) and fit ` +
            `gives ${small.ratio} against ${want.toFixed(4)} promised, centred at ` +
            `(${small.x}, ${small.y})`,
  };
}, { on: WALK, clock: "real" });

// github#182 -- the drawn disc centre, from the two real rects
const DRAWN_OFF = `(function () {
  var r = __vg.renderer, st = r.getCamera().getState();
  var cont = document.getElementById("vg-graph");
  var cr = cont.getBoundingClientRect(), vr = cont.querySelector("canvas").getBoundingClientRect();
  var v = r.graphToViewport({ x: 0, y: 0 });
  return { dx: +((vr.left + v.x) - (cr.left + cr.width / 2)).toFixed(2),
           dy: +((vr.top + v.y) - (cr.top + cr.height / 2)).toFixed(2),
           stage: Math.round(cr.width) + "x" + Math.round(cr.height),
           ratio: +st.ratio.toFixed(4) };
})()`;

// github#182 -- a fitted disc that loses the centre on a resize
check("a resize re-centres a fitted disc on the new stage", async (p) => {
  const bad = [];
  const seen = [];
  const host = `document.querySelector(".vault-graph")`;
  try {
    await p.eval(`document.querySelector("#vg-reset").click(); void 0`);
    const fitted = await camSettle(p);
    await sleep(400);
    const at0 = await p.j(DRAWN_OFF);
    seen.push(`fit ${at0.stage} (${at0.dx}, ${at0.dy})`);

    // github#182 -- the viewport half; this one held on develop
    for (const [w, h] of [[900, 1200], [1400, 700], [1600, 1000]]) {
      await p.send("Emulation.setDeviceMetricsOverride",
                   { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await sleep(900);
      const m = await p.j(DRAWN_OFF);
      seen.push(`${w}x${h} -> stage ${m.stage} (${m.dx}, ${m.dy})`);
      if (Math.abs(m.dx) > 1 || Math.abs(m.dy) > 1) {
        bad.push(`viewport ${w}x${h} left the disc (${m.dx}, ${m.dy}) off the stage centre`);
      }
      if (Math.abs(m.ratio - fitted.ratio) > fitted.ratio * 0.005) {
        bad.push(`viewport ${w}x${h} moved the ratio off fit (${m.ratio} vs ${fitted.ratio})`);
      }
    }

    // github#182 -- the container half; the one that actually failed
    for (const [w, h] of [[640, 760], [1180, 420], [900, 640]]) {
      await p.eval(`(function () { var el = ${host};
        el.style.width = "${w}px"; el.style.height = "${h}px"; })(); void 0`);
      await sleep(900);
      const m = await p.j(DRAWN_OFF);
      seen.push(`host ${w}x${h} -> stage ${m.stage} (${m.dx}, ${m.dy})`);
      if (Math.abs(m.dx) > 1 || Math.abs(m.dy) > 1) {
        bad.push(`a ${w}x${h} container left the disc (${m.dx}, ${m.dy}) off the stage centre`);
      }
      if (Math.abs(m.ratio - fitted.ratio) > fitted.ratio * 0.005) {
        bad.push(`a ${w}x${h} container moved the ratio off fit (${m.ratio} vs ${fitted.ratio})`);
      }
    }
    return { ok: !bad.length, detail: bad.length ? bad.join("; ") : seen.join(" | ") };
  } finally {
    await p.eval(`(function () { var el = ${host};
      el.style.width = ""; el.style.height = ""; })(); void 0`).catch(() => {});
    await p.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await sleep(600);
    await camReset(p).catch(() => {});
  }
}, { on: ["demo-vault"], clock: "real" });

// github#14
// github#151 -- snapshot the stored settings around a persisted control
async function storeSnap(p) {
  return p.j(`(function(){
    try { return window.SETTINGS_KEY
                 ? (window.localStorage.getItem(window.SETTINGS_KEY) === null
                      ? null : window.localStorage.getItem(window.SETTINGS_KEY))
                 : null; }
    catch (e) { return null; }
  })()`).catch(() => null);
}
/** @param {string | null} was */
async function storeBack(p, was) {
  await p.eval(`(function(){
    try {
      var k = window.SETTINGS_KEY;
      if (!k) return;
      var was = ${JSON.stringify(was)};
      if (was === null) window.localStorage.removeItem(k);
      else window.localStorage.setItem(k, was);
    } catch (e) { /* a page with no store has nothing to put back */ }
  })(); void 0`).catch(() => {});
}

// github#151
async function keepSettings(p) {
  const was = await p.j(`window.SETTINGS_KEY ? window.localStorage.getItem(window.SETTINGS_KEY) : null`);
  return () => p.eval(`(function (v) { var k = window.SETTINGS_KEY; if (!k) return;
    if (v === null) window.localStorage.removeItem(k); else window.localStorage.setItem(k, v);
  })(${JSON.stringify(was)}); void 0`);
}
async function toRest(p) {
  await p.eval(`document.querySelector("#vg-reset").click(); void 0`);
  await camSettle(p);
  const dl = Date.now() + 4000;
  while (Date.now() < dl) {
    if (await p.j(`!!__vg.camAtRest && !__vg.demo.busy()`)) return;
    await sleep(60);
  }
}
async function clickEye(p, group) {
  await p.eval(`(function(){
    var want = ${JSON.stringify(group)};
    var els = document.querySelectorAll("[data-eye]");
    for (var i = 0; i < els.length; i++) {
      if (els[i].getAttribute("data-eye") === want) { els[i].click(); return; }
    }
  })(); void 0`);
}
async function biggestGroup(p) {
  return p.j(`(function(){
    var order = __vg.groupOrder(), counts = {};
    __vg.graph.forEachNode(function (id, a) { counts[a.folder] = (counts[a.folder] || 0) + 1; });
    var best = null;
    order.forEach(function (g) { if (!best || (counts[g] || 0) > (counts[best] || 0)) best = g; });
    return best;
  })()`);
}
// github#55
async function watchDuringCascade(p, startRatio, capMs = 8000) {
  var movedWhileBusy = false, movedEarly = false, movedByLanding = false, firstMovePr = null, landingRatio = null;
  var deadline = Date.now() + capMs;
  for (;;) {
    // THE CASCADE, not busy(): the question is whether the camera moved while notes were still
    // leaving, and busy() also counts the hover-highlight ramp the eye click starts, which can
    // outlast the cascade under load -- measured once as "moved early: true" in a gate run and
    // 0 of 3 alone, the fit having begun after the last note left but with that ramp still up.
    var s = await p.j(`(function(){ var w = __vg.demo.busyWhy(); var c = __vg.lastCascade(); return { busy: !!(w.cascade || w.play || w.anim),
      cascade: !!w.cascade, pr: c && c.last ? c.last.pr : null,
      ratio: +__vg.renderer.getCamera().getState().ratio.toFixed(4) }; })()`);
    // github#19
    if (!s.busy) break;
    const moved = Math.abs(s.ratio - startRatio) > 0.01;
    if (moved) movedWhileBusy = true;
    // github#186 -- a deferred fit rides the last third: nothing before pr 0.6,
    // github#186 -- and by the landing the camera is on its way or there
    if (s.cascade) {
      if (moved && firstMovePr === null) firstMovePr = s.pr;
      if (moved && s.pr !== null && s.pr < 0.6) movedEarly = true;
      landingRatio = s.ratio;
    }
    if (Date.now() > deadline) break;
    await sleep(60);
  }
  if (landingRatio !== null && Math.abs(landingRatio - startRatio) > 0.01) movedByLanding = true;
  await sleep(500);
  const settled = await camState(p);
  return { movedWhileBusy, movedEarly, movedByLanding, firstMovePr, finalRatio: settled.ratio };
}

// github#14, github#186 -- the flight rides the last third and lands with the notes
check("hiding the biggest group auto-fits the camera, riding the last third of the walk", async (p) => {
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  await toRest(p);
  const rest = await camState(p);

  const g = await biggestGroup(p);
  if (!g) return { ok: false, detail: "no group to hide" };

  await clickEye(p, g);
  const { movedEarly, movedByLanding, firstMovePr, finalRatio } = await watchDuringCascade(p, rest.ratio);
  const dens = await p.j(`__vg.densityReport()`);
  const fr = await p.j(`__vg.FIT_RATIO`); // github#111
  const want = fr * Math.max(0.12, Math.min(1.35, dens.reach));
  const shrinking = want < rest.ratio - 0.01;

  // github#151 -- the eye, not the dict: the legend must rebuild
  await clickEye(p, g);
  await settle(p);
  await toRest(p);

  const atRest = await p.j(`__vg.camAtRest`);
  const ok = shrinking
    ? (!movedEarly && movedByLanding && Math.abs(finalRatio - want) < 0.03 && atRest)
    : true;
  return {
    ok,
    detail: shrinking
      ? `hid "${g}" (reach ${dens.reach}): ratio ${rest.ratio} held until pr 0.6 (moved early: ${movedEarly}), ` +
        `first camera move at pr ${firstMovePr === null ? "never" : firstMovePr.toFixed(2)}, on its way by the landing: ${movedByLanding}, ` +
        `landed at ${finalRatio.toFixed(4)} against ${want.toFixed(4)} promised, camAtRest ${atRest}`
      : `hid "${g}": reach ${dens.reach} did not shrink the disc below its resting ratio on ` +
        `this fixture -- nothing to assert`,
  };
}, { on: WALK, clock: "real" });

check("showing a hidden group auto-fits the camera while it is still arriving", async (p) => {
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  const g = await biggestGroup(p);
  if (!g) return { ok: false, detail: "no group to hide" };
  await clickEye(p, g);
  await sleep(2500);
  await toRest(p);
  const rest = await camState(p);

  await clickEye(p, g);
  const { movedWhileBusy, finalRatio } = await watchDuringCascade(p, rest.ratio);
  const dens = await p.j(`__vg.densityReport()`);
  const fr = await p.j(`__vg.FIT_RATIO`); // github#111
  const want = fr * Math.max(0.12, Math.min(1.35, dens.reach));
  const growing = want > rest.ratio + 0.01;

  // github#151 -- nothing to put back: the second eye click already did
  await settle(p);
  await toRest(p);

  const atRest = await p.j(`__vg.camAtRest`);
  const ok = growing
    ? (movedWhileBusy && Math.abs(finalRatio - want) < 0.03 && atRest)
    : true;
  return {
    ok,
    detail: growing
      ? `showed "${g}" again (reach ${dens.reach}): ratio moved while notes arrived ` +
        `(${movedWhileBusy}), landed at ${finalRatio.toFixed(4)} against ${want.toFixed(4)} ` +
        `promised, camAtRest ${atRest}`
      : `showed "${g}" again: reach ${dens.reach} did not grow the disc past its resting ` +
        `ratio on this fixture -- nothing to assert`,
  };
}, { on: WALK, clock: "real" });

check("a manually moved camera is left alone by a visibility toggle", async (p) => {
  await p.eval(`__vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false); void 0`);
  await sleep(200);
  await toRest(p);

  const g = await biggestGroup(p);
  if (!g) return { ok: false, detail: "no group to hide" };

  const panWas = await p.j(`__vg.renderer.getSetting("enableCameraPanning")`);
  await p.eval(`__vg.renderer.setSetting("enableCameraPanning", true); void 0`);
  await p.eval(`__vg.renderer.getCamera().animate({ x: 0.4, y: 0.6, ratio: 0.5, angle: 0 }, { duration: 60 }); void 0`);
  const dl = Date.now() + 3000;
  let before = await camState(p);
  while (Date.now() < dl && Math.abs(before.ratio - 0.5) > 0.01) { await sleep(60); before = await camState(p); }
  await sleep(150);
  before = await camState(p);
  const atRestAfterMove = await p.j(`__vg.camAtRest`);

  await clickEye(p, g);
  await sleep(3000);
  const after = await camState(p);

  await p.eval(`__vg.renderer.setSetting("enableCameraPanning", ${JSON.stringify(!!panWas)}); void 0`);
  // github#151 -- the eye, not the dict: see the check above
  await clickEye(p, g);
  await settle(p);
  await toRest(p);

  return {
    ok: !atRestAfterMove && before.ratio === after.ratio && before.x === after.x && before.y === after.y,
    detail: `after a manual move: camAtRest=${atRestAfterMove} (must be false); camera before ` +
      `hiding "${g}" ${JSON.stringify(before)}, after ${JSON.stringify(after)} (must be identical)`,
  };
}, { on: WALK, clock: "real" });

check("the zoom buttons step by one wheel notch", async (p) => {
  await camReset(p);
  const step = await p.j(`__vg.renderer.getSetting("zoomingRatio")`);
  const a = await camState(p);
  await p.eval(`document.querySelector("#vg-zin").click(); void 0`);
  const inn = await camSettle(p);
  await p.eval(`document.querySelector("#vg-zout").click(); void 0`);
  const back = await camSettle(p);
  await camReset(p);
  const got = a.ratio / inn.ratio;
  return {
    ok: Math.abs(got - step) < 0.02 && Math.abs(back.ratio - a.ratio) < 0.01,
    detail: `in: ${a.ratio} -> ${inn.ratio} (x${got.toFixed(3)}, setting is ${step}); ` +
            `out returns to ${back.ratio}`,
  };
});

check("the pan toggle locks the camera and flies home", async (p) => {
  // github#151 -- first writer of store.settings; snapshot and restore
  const storedWas = await storeSnap(p);
  await camReset(p);
  const box = await stageBox(p);
  const on = await p.j(`document.querySelector("#vg-pan").getAttribute("aria-pressed")`);

  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.cx, y: box.cy, button: "left", clickCount: 1, buttons: 1 });
  for (let i = 1; i <= 6; i++) {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.cx - i * 18, y: box.cy - i * 10, button: "left", buttons: 1 });
    await sleep(25);
  }
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.cx - 108, y: box.cy - 60, button: "left", clickCount: 1, buttons: 0 });
  const moved = await camSettle(p);

  await p.eval(`document.querySelector("#vg-pan").click(); void 0`);
  for (const dl = Date.now() + 4000; Date.now() < dl && !(await p.j(`!!__vg.camAtRest`));) await sleep(60);
  const home = await camState(p);
  const off = await p.j(`(function(){
    return { pressed: document.querySelector("#vg-pan").getAttribute("aria-pressed"),
             setting: !!__vg.renderer.getSetting("enableCameraPanning"),
             api: !!__vg.panEnabled };
  })()`);

  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.cx, y: box.cy, button: "left", clickCount: 1, buttons: 1 });
  for (let i = 1; i <= 6; i++) {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.cx + i * 18, y: box.cy + i * 10, button: "left", buttons: 1 });
    await sleep(25);
  }
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.cx + 108, y: box.cy + 60, button: "left", clickCount: 1, buttons: 0 });
  const locked = await camSettle(p);

  await p.eval(`document.querySelector("#vg-pan").click(); void 0`);
  await camSettle(p);
  const back = await p.j(`document.querySelector("#vg-pan").getAttribute("aria-pressed")`);
  await camReset(p);
  // github#151
  await storeBack(p, storedWas);
  return {
    ok: on === "true" && off.pressed === "false" && !off.setting && !off.api &&
        Math.abs(moved.x - 0.5) > 0.01 &&
        Math.abs(home.x - 0.5) < 0.002 && Math.abs(home.y - 0.5) < 0.002 &&
        Math.abs(locked.x - home.x) < 0.002 && back === "true",
    detail: `on by default ${on}; dragged to (${moved.x}, ${moved.y}), toggling off flew home ` +
            `to (${home.x}, ${home.y}); a drag while locked left it at (${locked.x}, ${locked.y}); ` +
            `toggles back to ${back}`,
  };
});

// github#79
async function ovState(p) {
  return p.j(`(function(){ var o = __vg.overview();
    return { shown: o.shown, hidden: o.hidden, paints: o.paints, cropped: o.cropped,
             liveR: o.liveR,
             fp: o.footprint ? { x0: +o.footprint.x0.toFixed(2), x1: +o.footprint.x1.toFixed(2),
                                 y0: +o.footprint.y0.toFixed(2), y1: +o.footprint.y1.toFixed(2) } : null,
             shape: o.shape ? { s: o.shape.s, k: o.shape.k,
                                rect: o.shape.rect.map(function(v){ return +v.toFixed(2); }),
                                chevron: o.shape.chevron, nSectors: o.shape.sectors.length,
                                ringO: +o.shape.rings.o.toFixed(2),
                                ringI: +o.shape.rings.i.toFixed(2),
                                inner: o.shape.inner.map(function(v){ return +v.toFixed(2); }),
                                // github#79 -- how much of each ring the folder sectors cover
                                cover: (function(){ var c = { i: 0, o: 0 };
                                  o.shape.sectors.forEach(function(s){ c[s.band] += s.a1 - s.a0; });
                                  return { i: +(c.i / (2*Math.PI)).toFixed(4),
                                           o: +(c.o / (2*Math.PI)).toFixed(4) }; })() } : null }; })()`);
}
async function camTo(p, s) {
  await p.eval(`__vg.renderer.getCamera().setState(${JSON.stringify(s)}); void 0`);
  await sleep(260);
}

// github#79
check("the overview is absent at rest and appears only while the disc is cropped", async (p) => {
  await camReset(p);
  const rest = await ovState(p);
  await p.eval(`__vg.renderer.refresh(); __vg.renderer.refresh(); __vg.renderer.refresh();
                __vg.placeLogo(); __vg.renderer.refresh(); __vg.renderer.refresh(); void 0`);
  await sleep(400);
  const still = await ovState(p);

  await camTo(p, { x: 0.5, y: 0.5, ratio: 0.35, angle: 0 });
  const zoomed = await ovState(p);
  // github#79, design/0017 -- the guard itself, with the tile UP and the camera still
  await p.eval(`__vg.renderer.refresh(); __vg.renderer.refresh(); __vg.renderer.refresh();
                __vg.placeLogo(); __vg.renderer.refresh(); __vg.renderer.refresh(); void 0`);
  await sleep(500);
  const heldUp = await ovState(p);
  // github#79, design/0017 -- the tight axis; the stage is wider than tall
  await camTo(p, { x: 0.5, y: 0.9, ratio: 1.08, angle: 0 });
  const panned = await ovState(p);
  await camReset(p);
  const back = await ovState(p);
  const quiet = back.paints;
  await sleep(500);
  const quiet2 = await ovState(p);

  // github#79, design/0017
  const margin = rest.fp ? Math.min(-rest.fp.x0, rest.fp.x1, -rest.fp.y0, rest.fp.y1) / rest.liveR : 0;
  return {
    ok: rest.hidden && !rest.shown && !rest.cropped && rest.paints === 0 &&
        still.paints === rest.paints &&
        zoomed.shown && !zoomed.hidden && zoomed.paints > rest.paints &&
        heldUp.shown && heldUp.paints === zoomed.paints &&
        panned.shown && back.hidden && !back.shown &&
        quiet2.paints === quiet && margin > 1.02,
    detail: `at rest hidden=${rest.hidden} cropped=${rest.cropped} with ${rest.paints} paints ` +
            `ever; the frame is ${margin.toFixed(3)}x the live disc radius; 5 forced refreshes ` +
            `added ${still.paints - rest.paints}; ratio 0.35 -> shown=${zoomed.shown} ` +
            `(${zoomed.shape ? zoomed.shape.nSectors : 0} sectors, ` +
            `${zoomed.paints - rest.paints} paint(s)); then 5 more refreshes and 500ms with it ` +
            `SHOWN and the camera still added ${heldUp.paints - zoomed.paints}; ` +
            `panned at fit ratio -> shown=${panned.shown}; ` +
            `back at rest hidden=${back.hidden}, 500ms still added ${quiet2.paints - quiet}`,
  };
});

// github#79
check("the overview footprint is drawn to the disc's scale and is never clamped", async (p) => {
  await camTo(p, { x: 0.5, y: 0.5, ratio: 0.35, angle: 0 });
  const inside = await ovState(p);
  const rings = await p.j(`__vg.rings()`);
  // github#79, design/0017 -- true scale, not a shape fitted to the tile
  const wantW = inside.shape ? (inside.fp.x1 - inside.fp.x0) * inside.shape.k : 0;
  const gotW = inside.shape ? inside.shape.rect[2] - inside.shape.rect[0] : 0;
  const scaleErr = wantW > 0 ? Math.abs(gotW - wantW) / wantW : 1;
  const discPx = inside.shape ? inside.shape.k * rings.maxR : 0;
  // github#79, design/0017 -- the sectors must actually span the rings
  const cov = inside.shape ? inside.shape.cover : { i: 0, o: 0 };
  const bandsOK = cov.o > 0.8 && cov.o < 1.2 && cov.i > 0.8 && cov.i < 1.2 &&
                  !!inside.shape && inside.shape.ringO > inside.shape.inner[1] &&
                  inside.shape.ringI > inside.shape.inner[0] &&
                  inside.shape.inner[1] > inside.shape.ringI;

  // github#79, design/0017 -- measured, not a fixed camera: the window shape varies
  const wideCrop = async () => {
    await camTo(p, { x: 0.5, y: 0.5, ratio: 0.35, angle: 0 });
    const a = await ovState(p);
    const span = a.fp ? a.fp.x1 - a.fp.x0 : 0;
    if (!(span > 0) || !(a.liveR > 0)) return a;
    const ratio = 0.35 * (3.4 * a.liveR) / span;
    let last = a;
    for (const dy of [0.3, 0.45, 0.6, 0.8, 1.1, 1.5]) {
      await camTo(p, { x: 0.5, y: 0.5 + dy, ratio: ratio, angle: 0 });
      last = await ovState(p);
      if (last.shown && last.shape && last.shape.rect &&
          last.shape.rect[0] < 0 && last.shape.rect[2] > last.shape.s) return last;
    }
    return last;
  };
  const wide = await wideCrop();
  const overflows = !!wide.shape && !!wide.shape.rect &&
                    wide.shape.rect[2] - wide.shape.rect[0] > wide.shape.s &&
                    wide.shape.rect[0] < 0 && wide.shape.rect[2] > wide.shape.s;

  await camTo(p, { x: 2.5, y: 0.5, ratio: 0.35, angle: 0 });
  const away = await ovState(p);
  const offTile = !!away.shape && away.shape.chevron !== null &&
                  away.shape.rect[0] > away.shape.s;
  // github#79, design/0017 -- the arrow's meaning is spoken, not left to be guessed
  const said = await p.j(`(function(){ var o = document.querySelector("#vg-ov");
    return { title: o.title, aria: o.getAttribute("aria-label") }; })()`);
  const saysRight = /viewport right of the disc/i.test(said.title) &&
                    said.aria === said.title;
  // github#79, design/0017 -- the arrow says where the FRAME is
  const chevOK = !!away.shape && away.shape.chevron !== null &&
                 Math.abs(away.shape.chevron) < 0.02;
  await camReset(p);
  return {
    ok: scaleErr < 0.01 && overflows && offTile && chevOK && bandsOK && saysRight,
    detail: `at ratio 0.35 the rect is ${gotW.toFixed(2)}px wide against ${wantW.toFixed(2)} ` +
            `promised (${(scaleErr * 100).toFixed(3)}% off), disc drawn at ${discPx.toFixed(1)}px ` +
            `radius in a ${inside.shape ? inside.shape.s : 0}px tile; sectors cover ` +
            `${(cov.o * 100).toFixed(1)}% of the outer ring and ${(cov.i * 100).toFixed(1)}% of ` +
            `the inner, radii ${inside.shape ? inside.shape.inner[0].toFixed(1) + "/" +
              inside.shape.ringI.toFixed(1) + " and " + inside.shape.inner[1].toFixed(1) + "/" +
              inside.shape.ringO.toFixed(1) : "?"}px; zoomed out and panned, the rect ` +
            `spans ${wide.shape ? (wide.shape.rect[0].toFixed(0) + ".." + wide.shape.rect[2].toFixed(0)) : "?"} ` +
            `across a ${wide.shape ? wide.shape.s : 0}px tile (not clamped: ${overflows}); ` +
            `panned right off the disc the rect starts at ` +
            `${away.shape ? away.shape.rect[0].toFixed(0) : "?"} and the chevron reads ` +
            `${away.shape && away.shape.chevron !== null ? (away.shape.chevron * 180 / Math.PI).toFixed(1) : "none"}deg ` +
            `and the control says "${said.title}"`,
  };
});

// github#79
check("clicking the overview fits the disc through fit(), with panning on or off", async (p) => {
  // github#151, github#180 -- #vg-pan: snapshot and restore, not the value
  const storedWas = await storeSnap(p);
  // github#79, design/0017 -- ask Fit where it lands; FIT_RATIO is develop's to move
  const fitLanding = async () => {
    await camTo(p, { x: 0.5, y: 0.5, ratio: 0.35, angle: 0 });
    await p.eval(`document.querySelector("#vg-reset").click(); void 0`);
    for (const dl = Date.now() + 4000; Date.now() < dl && !(await p.j(`!!__vg.camAtRest`));) await sleep(60);
    return (await camSettle(p)).ratio;
  };
  const want1 = await fitLanding();
  await camTo(p, { x: 0.5, y: 0.5, ratio: 0.35, angle: 0 });
  const shown = await p.j(`!document.querySelector("#vg-ov").hidden`);
  // github#79, design/0017 -- camAtRest first: camSettle can beat fit()'s first frame
  const flown = async () => {
    for (const dl = Date.now() + 4000; Date.now() < dl;) {
      if (await p.j(`!!__vg.camAtRest`)) return true;
      await sleep(60);
    }
    return false;
  };
  await p.eval(`document.querySelector("#vg-ov").click(); void 0`);
  const flew1 = await flown();
  const landed = await camSettle(p);
  const restOv = await ovState(p);

  // github#79, design/0017, github#175 -- lent only for a real flight, not an at-fit toggle
  const panRestored = async () => {
    for (const dl = Date.now() + 4000; Date.now() < dl;) {
      if (!(await p.j(`!!__vg.renderer.getSetting("enableCameraPanning")`))) return true;
      await sleep(60);
    }
    return false;
  };
  await p.eval(`document.querySelector("#vg-pan").click(); void 0`);
  const lentOnToggle = await p.j(`!!__vg.renderer.getSetting("enableCameraPanning")`);
  const settledToggle = await panRestored();
  await camTo(p, { x: 0.5, y: 0.5, ratio: 0.35, angle: 0 });
  const want2 = want1;
  await p.eval(`document.querySelector("#vg-ov").click(); void 0`);
  const lentOnTile = await p.j(`!!__vg.renderer.getSetting("enableCameraPanning")`);
  const settledTile = await panRestored();
  const landed2 = await camSettle(p);
  const panOff = await p.j(`(function(){ return { setting: !!__vg.renderer.getSetting("enableCameraPanning"),
                                                  api: !!__vg.panEnabled }; })()`);
  await p.eval(`document.querySelector("#vg-pan").click(); void 0`);
  await camSettle(p);
  await camReset(p);
  // github#151, github#180
  await storeBack(p, storedWas);
  return {
    ok: shown === true && flew1 &&
        Math.abs(landed.x - 0.5) < 0.002 && Math.abs(landed.y - 0.5) < 0.002 &&
        Math.abs(landed.ratio - want1) < 0.03 && restOv.hidden &&
        Math.abs(landed2.x - 0.5) < 0.002 && Math.abs(landed2.ratio - want2) < 0.03 &&
        !lentOnToggle && settledToggle && lentOnTile && settledTile &&
        !panOff.setting && !panOff.api,
    detail: `from ratio 0.35 a click landed at (${landed.x}, ${landed.y}) ratio ${landed.ratio} ` +
            `against ${want1.toFixed(4)} promised, and it hid itself again ` +
            `(${restOv.hidden}); with panning off it landed at (${landed2.x}, ${landed2.y}) ` +
            `ratio ${landed2.ratio} against ${want2.toFixed(4)}; toggling at rest lent panning ` +
            `${lentOnToggle} (must be false), a genuine flight from the tile lent it ${lentOnTile} ` +
            `(must be true), and restored it ` +
            `${settledToggle && settledTile ? "both times" : "NOT both times"} -- ended ` +
            `${panOff.setting ? "ON, leaked" : "off"}, api ${panOff.api}`,
  };
});

// github#79
check("the overview stays away while a programmatic auto-fit crops the disc", async (p) => {
  await camReset(p);
  await toRest(p);
  const g = await biggestGroup(p);
  await clickEye(p, g);
  await toRest(p);
  const before = await ovState(p);
  // github#79, design/0017 -- sampled in-page: a CDP round trip cannot see 214ms
  await p.eval(`(function(){ window.__ovT = { on: [], t0: performance.now(), last: null };
    var el = document.querySelector("#vg-ov");
    var tick = function(){ var v = !el.hidden;
      if (v !== window.__ovT.last) {
        window.__ovT.on.push([Math.round(performance.now() - window.__ovT.t0), v]);
        window.__ovT.last = v;
      }
      if (performance.now() - window.__ovT.t0 < 5000) requestAnimationFrame(tick); };
    requestAnimationFrame(tick); })(); void 0`);
  await sleep(60);
  await clickEye(p, g);
  await sleep(5200);
  const tr = await p.j(`window.__ovT.on`);
  let shownMs = 0;
  for (let i = 0; i < tr.length; i++) {
    if (tr[i][1]) shownMs += (i + 1 < tr.length ? tr[i + 1][0] : 5000) - tr[i][0];
  }
  const after = await ovState(p);
  // github#79, design/0017 -- the control: the gate is scoped, not a blanket
  await camTo(p, { x: 0.5, y: 0.5, ratio: 0.35, angle: 0 });
  const onZoom = await ovState(p);
  await camReset(p);
  await toRest(p);
  return {
    ok: before.hidden && after.hidden && shownMs === 0 &&
        after.paints === before.paints && onZoom.shown && !onZoom.hidden,
    detail: `hiding then re-showing "${g}" with the camera at rest: the control was visible for ` +
            `${shownMs}ms across ${tr.length} transition(s) and painted ` +
            `${after.paints - before.paints} time(s); a deliberate zoom straight after still ` +
            `shows it (${onZoom.shown})`,
  };
});

check("a link's stroke holds its width at any zoom", async (p) => {
  // github#39
  // github#43
  await camReset(p);
  const hub = await p.j(`(function(){
    var best = null, bd = -1;
    __vg.graph.forEachNode(function (id) {
      var d = __vg.renderer.getNodeDisplayData(id);
      if (!d || d.hidden) return;
      if (__vg.graph.degree(id) > bd) { bd = __vg.graph.degree(id); best = id; }
    });
    return { id: best, degree: bd };
  })()`);

  const at = async (ratio) => {
    await p.eval(`__vg.renderer.getCamera().setState({x:0.5,y:0.5,ratio:${ratio},angle:0}); void 0`);
    let prev = null, same = 0;
    for (let i = 0; i < 60; i++) {
      const r = await p.j(`__vg.edgeReport(${JSON.stringify(hub.id)})`);
      const key = `${r.maxPx}|${r.mult}`;
      if (key === prev) { if (++same >= 2) return r; } else { same = 0; }
      prev = key;
      await sleep(60);
    }
    return p.j(`__vg.edgeReport(${JSON.stringify(hub.id)})`);
  };

  const rest = await at(1.04);
  const five = await at(0.216);
  const ten = await at(0.108);

  await p.eval(`__vg.state.query = "note"; __vg.renderer.refresh(); void 0`);
  const query = await at(0.108);
  await p.eval(`__vg.state.query = ""; __vg.renderer.refresh(); void 0`);
  await camReset(p);

  const cap = rest.capPx;
  const capped = (r) => r.maxPx <= cap + 0.01;
  return {
    ok: capped(rest) && capped(five) && capped(ten) && capped(query) &&
        Math.abs(ten.maxPx - five.maxPx) < 0.02 &&
        Math.abs(ten.ribbonPx - five.ribbonPx) < 0.5 &&
        rest.mult === 1 && ten.mult < 1,
    detail: `hub ${hub.id} (degree ${hub.degree}, ${rest.shown} links shown), cap ${cap}px: ` +
            `rest ${rest.maxPx}px/fan ${rest.ribbonPx}px (mult ${rest.mult}) -> ` +
            `5x ${five.maxPx}px/fan ${five.ribbonPx}px -> ` +
            `10x ${ten.maxPx}px/fan ${ten.ribbonPx}px (mult ${ten.mult}); ` +
            `10x with a search running ${query.maxPx}px; dot ${ten.dotPx}px`,
  };
});

check("the resting web is not floored wider than it asks for", async (p) => {
  // github#42
  await camReset(p);
  const r = await p.j(`(function(){
    var R = __vg.renderer, v = [];
    // The UNFLOORED width of each drawn link -- what it would draw if nothing clipped it.
    // edgeReport deliberately reports the floored value, because that is what the canvas
    // shows; the question here is how far the floor moved it, so it needs the other one.
    __vg.graph.forEachEdge(function (e) {
      var ed = R.getEdgeDisplayData(e);
      if (!ed || ed.hidden) return;
      v.push(R.scaleSize(ed.size));
    });
    v.sort(function (a, b) { return a - b; });
    var r3 = function (x) { return Math.round(x * 1000) / 1000; };
    return { floor: R.getSetting("minEdgeThickness"), n: v.length,
             ratio: r3(R.getCamera().getState().ratio),
             median: r3(v[Math.floor(v.length / 2)]), min: r3(v[0]), max: r3(v[v.length - 1]) };
  })()`);
  const ink = await p.j(`__vg.edgeInk()`);
  const mult = await p.j(`__vg.edgeReport().mult`);

  const inflation = r.floor / r.median;
  return {
    // github#43
    ok: r.floor <= 1.0 && inflation <= 2 && mult === 1 && ink.litPct > 0,
    detail: `floor ${r.floor}px against a median natural stroke of ${r.median}px = ` +
            `${inflation.toFixed(2)}x (needs <= 2; sigma's 1.7 default was ${(1.7 / r.median).toFixed(2)}x). ` +
            `${r.n} links draw ${r.min}..${r.max}px unfloored at ratio ${r.ratio}. ` +
            `Context, not asserted: the web covers ${ink.litPct}% of the stage, ` +
            `mean alpha ${ink.meanAlphaOfLit} where lit, ink ${ink.ink}`,
  };
}, { on: "all" });

/* -------------------------------------------------------------- date range --
 * The brush is DRIVEN, not called. Every one of these dispatches real pointer events at real
 * pixels, because the bugs it exists to catch were all in the gesture rather than in the
 * filter: which end a press grabs, whether the other end stays put, whether the disc waits
 * for the release. `__vg.setRange()` exercises none of that -- it was green while grabbing
 * one handle dragged both.
 *
 * These run LAST and each one leaves the range clear, so nothing above can be affected by
 * the order the suite happens to run in.
 */

const RIB_BARS = 26;

async function ribbonBox(p) {
  return p.j(`(function(){
    var r = document.querySelector("#vg-ribbon").getBoundingClientRect();
    return { left: r.left, top: r.top, w: r.width, h: r.height };
  })()`);
}

async function rangeSnap(p) {
  return p.j(`(function(){
    var r = __vg.rangeReport();
    return { from: r.from, to: r.to, lit: r.lit, total: r.total,
             fromISO: r.from ? new Date(r.from).toISOString().slice(0,10) : null,
             toISO: r.to ? new Date(r.to).toISOString().slice(0,10) : null,
             winStart: new Date(__vg.heat.start).toISOString().slice(0,10),
             winEnd: new Date(__vg.heat.start + __vg.heat.cols * 7 * 86400000).toISOString().slice(0,10),
             // The same two in ms, for the checks that do arithmetic on the window rather
             // than just comparing it to itself.
             winEndMs: __vg.heat.start + __vg.heat.cols * 7 * 86400000,
             winSpanMs: __vg.heat.cols * 7 * 86400000 };
  })()`);
}

// github#23
function xOfMs(p, ms) {
  return p.j(`__vg.ribbonXOf(${ms})`);
}

async function trackPress(p, box, x, yTrack) {
  await p.send("Input.dispatchMouseEvent",
    { type: "mousePressed", x: box.left + x, y: yTrack, button: "left", clickCount: 1, buttons: 1 });
  await p.send("Input.dispatchMouseEvent",
    { type: "mouseReleased", x: box.left + x, y: yTrack, button: "left", clickCount: 1, buttons: 0 });
  await sleep(200);
  await settle(p);
  return rangeSnap(p);
}

// github#18
async function winTravel(p, box, yTrack) {
  const lo = await trackPress(p, box, 1, yTrack);
  const hi = await trackPress(p, box, Math.round(box.w - 1), yTrack);
  const span = hi.winSpanMs;
  return {
    moves: lo.winEndMs !== hi.winEndMs,
    loMs: lo.winEndMs, hiMs: hi.winEndMs, spanMs: span,
    days: Math.round((hi.winEndMs - lo.winEndMs) / 86400000),
    weeks: Math.round(span / (7 * 86400000)),
    aim: (f) => lo.winEndMs + (hi.winEndMs - lo.winEndMs) * f - span / 2,
  };
}

async function ribbonDrag(p, box, x0, x1, y) {
  await p.send("Input.dispatchMouseEvent",
    { type: "mousePressed", x: box.left + x0, y: y, button: "left", clickCount: 1, buttons: 1 });
  for (let k = 1; k <= 6; k++) {
    await p.send("Input.dispatchMouseEvent",
      { type: "mouseMoved", x: box.left + x0 + (x1 - x0) * (k / 6), y: y, button: "left", buttons: 1 });
    await sleep(45);
  }
  await p.send("Input.dispatchMouseEvent",
    { type: "mouseReleased", x: box.left + x1, y: y, button: "left", clickCount: 1, buttons: 0 });
  await sleep(150);
  await settle(p);
  await sleep(120);
  return rangeSnap(p);
}

async function clearRange(p) {
  await p.eval(`__vg.setRange(null, null); __vg.setHeatEnd(null); void 0`);
  await sleep(150);
  await settle(p);
}

check("a drag on the ribbon caps the date range", async (p) => {
  await clearRange(p);
  const box = await ribbonBox(p);
  const before = await rangeSnap(p);
  const r = await ribbonDrag(p, box, Math.round(box.w * 0.25), Math.round(box.w * 0.55), box.top + 12);
  await clearRange(p);
  return {
    ok: r.fromISO !== null && r.toISO !== null && r.fromISO < r.toISO && r.lit < before.lit,
    detail: `${r.fromISO} -> ${r.toISO}, lit ${before.lit} -> ${r.lit} of ${r.total}`,
  };
});

check("dragging one brush edge leaves the other alone", async (p) => {
  await clearRange(p);
  const box = await ribbonBox(p);
  const y = box.top + 12;
  const a = await ribbonDrag(p, box, Math.round(box.w * 0.30), Math.round(box.w * 0.60), y);

  const xAt = (ms) => xOfMs(p, ms);

  const b = await ribbonDrag(p, box, Math.round(await xAt(a.from)), Math.round(await xAt(a.from) - box.w * 0.1), y);
  const leftOk = b.to === a.to && b.from < a.from;

  const c = await ribbonDrag(p, box, Math.round(await xAt(b.to)), Math.round(await xAt(b.to) + box.w * 0.08), y);
  const rightOk = c.from === b.from && c.to > b.to;

  await clearRange(p);
  return {
    ok: leftOk && rightOk,
    detail: `left edge ${a.fromISO}->${b.fromISO} (far end ${leftOk ? "held" : "MOVED"}), ` +
            `right edge ${b.toISO}->${c.toISO} (far end ${rightOk ? "held" : "MOVED"})`,
  };
});

check("dragging inside the brush pans it and keeps its width", async (p) => {
  await clearRange(p);
  const box = await ribbonBox(p);
  const y = box.top + 12;
  const a = await ribbonDrag(p, box, Math.round(box.w * 0.30), Math.round(box.w * 0.50), y);
  const mid = Math.round(box.w * 0.40);
  const b = await ribbonDrag(p, box, mid, mid + Math.round(box.w * 0.08), y);
  const wA = a.to - a.from, wB = b.to - b.from;
  await clearRange(p);
  return {
    ok: Math.abs(wA - wB) <= 86400000 && b.from > a.from,
    detail: `width ${Math.round(wA / 86400000)}d -> ${Math.round(wB / 86400000)}d, ` +
            `moved to ${b.fromISO} -> ${b.toISO}`,
  };
});

check("the band's window and the brush move independently", async (p) => {
  await clearRange(p);
  const box = await ribbonBox(p);
  const yBars = box.top + 12, yTrack = box.top + RIB_BARS + 5;

  const t = await winTravel(p, box, yTrack);
  await clearRange(p);
  if (!t.moves) {
    return { ok: true,
             detail: `the ${t.weeks}-week window covers this vault's whole history, so it has ` +
                     `nowhere to travel; nothing to move independently of` };
  }

  const a = await ribbonDrag(p, box, Math.round(box.w * 0.25), Math.round(box.w * 0.50), yBars);
  const b = await ribbonDrag(p, box, Math.round(await xOfMs(p, t.aim(1))),
                             Math.round(await xOfMs(p, t.aim(0))), yTrack);
  const winMoved = b.winEnd !== a.winEnd;
  const brushHeld = b.from === a.from && b.to === a.to;

  const c = await ribbonDrag(p, box, Math.round(await xOfMs(p, b.from)),
                             Math.round(await xOfMs(p, b.from) - box.w * 0.09), yBars);
  const brushMoved = c.from < b.from;
  const winHeld = c.winEnd === b.winEnd;

  await clearRange(p);
  return {
    ok: winMoved && brushHeld && brushMoved && winHeld,
    // github#18
    detail: `over ${t.days}d of travel: window ${a.winEnd} -> ${b.winEnd} ` +
            `(${winMoved ? "moved" : "HELD"}, brush ${brushHeld ? "held" : "MOVED"}), ` +
            `brush ${b.fromISO} -> ${c.fromISO} ` +
            `(${brushMoved ? "moved" : "HELD"}, window ${winHeld ? "held" : "MOVED"})`,
  };
});

check("a press on the window track centres the window there", async (p) => {
  // github#23
  // github#18
  await clearRange(p);
  const box = await ribbonBox(p);
  const yBars = box.top + 12, yTrack = box.top + RIB_BARS + 5;

  const t = await winTravel(p, box, yTrack);
  await clearRange(p);
  if (t.days < 14) {
    return { ok: true,
             detail: `the ${t.weeks}-week window has ${t.days}d of travel on this vault -- no ` +
                     `interior position to centre on` };
  }

  const a = await ribbonDrag(p, box, Math.round(box.w * 0.30), Math.round(box.w * 0.55), yBars);
  // github#18
  // github#18
  // github#23
  const [loMidPx, hiMidPx] = await p.j(`[
    (__vg.ribbonXOf(${t.loMs} - ${t.spanMs}) + __vg.ribbonXOf(${t.loMs})) / 2,
    (__vg.ribbonXOf(${t.hiMs} - ${t.spanMs}) + __vg.ribbonXOf(${t.hiMs})) / 2
  ]`);
  const pressX = Math.round((loMidPx + hiMidPx) / 2);
  const b = await trackPress(p, box, pressX, yTrack);
  // github#23
  const [resultMidPx, pxPerWeek] = await p.j(`[
    (__vg.ribbonXOf(${b.winEndMs} - ${b.winSpanMs}) + __vg.ribbonXOf(${b.winEndMs})) / 2,
    __vg.ribbonXOf(${b.winEndMs}) - __vg.ribbonXOf(${b.winEndMs} - 7 * 86400000)
  ]`);
  const offPx = Math.round(Math.abs(resultMidPx - pressX) * 10) / 10;
  const budget = Math.round((Math.abs(pxPerWeek) * 1.5 + 2) * 10) / 10;
  const brushHeld = b.from === a.from && b.to === a.to;

  await clearRange(p);
  return {
    ok: b.winEnd !== a.winEnd && brushHeld && offPx <= budget,
    detail: `pressed at pixel ${pressX}, pill's own midpoint landed at ${resultMidPx.toFixed(1)} ` +
            `(${offPx}px off, budget ${budget}px = 1.5 local weeks) within ${t.days}d of travel; ` +
            `brush ${brushHeld ? "held" : "MOVED"}`,
  };
});

check("the disc waits for the release", async (p) => {
  await clearRange(p);
  const box = await ribbonBox(p);
  const y = box.top + 12;
  const x0 = Math.round(box.w * 0.30), x1 = Math.round(box.w * 0.60);
  const litOf = () => p.j(`(function(){ var n = 0;
    __vg.graph.forEachNode(function(id){ if ((__vg.alpha[id]||0) > 0.004) n++; }); return n; })()`);

  const before = await litOf();
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: box.left + x0, y: y, button: "left", clickCount: 1, buttons: 1 });
  for (let k = 1; k <= 6; k++) {
    await p.send("Input.dispatchMouseEvent",
      { type: "mouseMoved", x: box.left + x0 + (x1 - x0) * (k / 6), y: y, button: "left", buttons: 1 });
    await sleep(45);
  }
  const during = await litOf();
  const previewing = await p.j(`(function(){
    var t = document.querySelector("#vg-rtip");
    return !t.hidden && /\\d{4}-\\d{2}-\\d{2}/.test(t.textContent); })()`);
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.left + x1, y: y, button: "left", clickCount: 1, buttons: 0 });
  await settle(p);
  const after = await litOf();
  await clearRange(p);
  return {
    ok: during === before && after < before && previewing,
    detail: `lit ${before} during drag ${during} (${during === before ? "untouched" : "MOVED"}), ` +
            `after release ${after}; tooltip ${previewing ? "tracking" : "ABSENT"}`,
  };
}, { clock: "real" });

check("All dates clears the range and the window", async (p) => {
  const box = await ribbonBox(p);
  await ribbonDrag(p, box, Math.round(box.w * 0.30), Math.round(box.w * 0.55), box.top + 12);
  await p.eval(`document.querySelector("#vg-rangeall").click(); void 0`);
  await settle(p);
  const r = await p.j(`(function(){ var r = __vg.rangeReport();
    return { from: r.from, to: r.to, heatEnd: r.heatEnd, lit: r.lit, total: r.total,
             disabled: !!document.querySelector("#vg-rangeall").disabled }; })()`);
  return {
    ok: r.from === null && r.to === null && r.heatEnd === null && r.lit === r.total && r.disabled,
    detail: `from/to/heatEnd null, ${r.lit} of ${r.total} lit, button ` +
            (r.disabled ? "disabled" : "STILL LIVE"),
  };
});

check("a range change animates instead of snapping", async (p) => {
  // github#13
  const ts = await p.j(`__vg.timeScale`);
  await clearRange(p);
  // github#15
  await p.eval(`__vg.setRange("2019-06-01", "2020-06-01"); void 0`);
  await sleep(200);
  await settle(p, 20000);
  await clearRange(p);
  await sleep(300);
  await p.eval(`__vg.timeScale = 4; void 0`);
  await p.eval(`__vg.probe(true); void 0`);
  await p.eval(`__vg.setRange("2018-01-01", "2021-01-01"); void 0`);
  await sleep(200);
  await settle(p, 30000);
  await sleep(250);
  const r = await p.j(`__vg.probeReport()`);
  await p.eval(`__vg.probe(false); __vg.timeScale = ${ts}; void 0`);
  await clearRange(p);
  const ONE_ROW = 160;
  // github#17
  const perGapWorst = (key) => {
    const smp = r.samples || [];
    let worst = 0;
    for (let i = 1; i < smp.length; i++) {
      if (smp[i].tag !== "cascade" || smp[i - 1].tag !== "cascade") continue;
      const gapFrames = Math.max(1, (smp[i].ms - smp[i - 1].ms) / 16.67);
      const d = Math.abs((smp[i][key] || 0) - (smp[i - 1][key] || 0)) / gapFrames;
      if (d > worst) worst = d;
    }
    return Math.round(worst);
  };
  const oWorst = perGapWorst("outerMax"), iWorst = perGapWorst("innerMax");
  const budget = (path) =>
    Math.max(40, ONE_ROW * 1.25, 6 * path / Math.max(1, r.frames));
  const oBudget = budget(r.outerPath), iBudget = budget(r.innerPath);
  const rad = r.radMaxStep || { step: 0, atMs: 0 };
  return {
    ok: r.frames > 20 && oWorst <= oBudget && iWorst <= iBudget,
    detail: `${r.frames} frames over ${r.spanMs}ms at 4x: outer band stepped ` +
            `${oWorst}/gap-frame of ${Math.round(oBudget)} allowed over a path of ` +
            `${Math.round(r.outerPath)} (net ${Math.round(r.outerTravel)}, raw worst ` +
            `${r.outerMaxStep}), inner ${iWorst} of ${Math.round(iBudget)} over ` +
            `${Math.round(r.innerPath)} (net ${Math.round(r.innerTravel)}); one row = 160. ` +
            `Context, not asserted: worst single note ${rad.step} at ` +
            `${Math.round(100 * rad.atMs / Math.max(1, r.spanMs))}% through, mean note ` +
            `${r.radMeanStep}/frame; settle moved tan ${r.settleStep ? r.settleStep.tan : "?"}`,
  };
}, { on: WALK, clock: "real" });

check("the last frame of a cascade is the resting layout", async (p) => {
  await clearRange(p);
  await settle(p);
  await sleep(200);

  const sampler = `(function (trigger) {
    window.__LF = { prev: null, last: null, rest: null, frames: 0 };
    var snap = function () {
      var a0 = __vg.renderer.graphToViewport({ x: 0, y: 0 });
      var b0 = __vg.renderer.graphToViewport({ x: 160, y: 0 });
      var perPx = 160 / Math.hypot(b0.x - a0.x, b0.y - a0.y);
      var m = {};
      __vg.graph.forEachNode(function (id, at) {
        var d = __vg.renderer.getNodeDisplayData(id);
        if (!d || d.hidden) return;
        if ((__vg.alpha[id] || 0) < 0.999) return;      // only notes that have arrived
        m[id] = { r: Math.hypot(at.x, at.y), th: Math.atan2(at.y, at.x),
                  dot: __vg.renderer.scaleSize(d.size) * perPx };
      });
      return m;
    };
    var tick = function () {
      if (__vg.demo.busy()) {
        window.__LF.prev = window.__LF.last; window.__LF.last = snap(); window.__LF.frames++;
        requestAnimationFrame(tick);
      } else {
        // SNAP ON THE TRANSITION TOO, or last is the second-to-last animated frame.
        //
        // The loop used to stop here without snapping, so last came from the previous
        // iteration -- one whole frame before the animation's last drawn frame. Cost of that
        // frame, measured: nothing on a vault that draws 120 frames per cascade, and 22 to 27
        // units on the 10k fixture, which draws 43 because every frame re-plans the whole
        // vault (github#19). Against a 16-unit threshold that is a coin flip, and it read as
        // bimodal -- exactly 0 or 22-27, never in between -- because it is a discrete
        // question: did the sampler catch the final frame or miss it. Measured 3 failures in
        // 6 runs with nothing else running, which is what ruled out contention.
        //
        // This is still BEFORE the final assignment, which is the frame the check wants: the
        // beat below exists because busy() clears before that assignment lands, so snapping
        // the instant it clears captures the last ANIMATED frame and not the resting one.
        // github#159 -- keep the last busy frame too, and assert sizes across it
        window.__LF.prev = window.__LF.last; window.__LF.last = snap(); window.__LF.frames++;
        // A BEAT: busy() clears before the final assignment lands. Without this the check
        // measures its own stopwatch -- see the note in animation.md.
        setTimeout(function () { window.__LF.rest = snap(); }, 320);
      }
    };
    trigger();
    requestAnimationFrame(tick);
  })`;

  const run = async (label, triggerJs) => {
    await p.eval(`${sampler}(function () { ${triggerJs} }); void 0`);
    for (let i = 0; i < 400; i++) {
      if (await p.j(`!!window.__LF.rest`).catch(() => false)) break;
      await sleep(100);
    }
    return await p.j(`(function () {
      var L = window.__LF.last, R = window.__LF.rest, P = window.__LF.prev;
      if (!L || !R) return { frames: window.__LF.frames, n: 0 };
      // github#159 -- the size step ON the landing frame, prev -> last
      var ddT = 0, worstT = "";
      if (P) Object.keys(L).forEach(function (id) {
        if (!P[id] || !(P[id].dot > 0.01)) return;
        var sT = Math.abs(L[id].dot - P[id].dot) / P[id].dot;
        if (sT > ddT) { ddT = sT; worstT = id; }
      });
      var dr = 0, dt = 0, dd = 0, n = 0, worst = "";
      Object.keys(R).forEach(function (id) {
        if (!L[id]) return;
        n++;
        var a = Math.abs(R[id].r - L[id].r);
        var da = R[id].th - L[id].th;
        while (da > Math.PI) da -= 2 * Math.PI;
        while (da < -Math.PI) da += 2 * Math.PI;
        var t = Math.abs(da) * R[id].r;
        var s = L[id].dot > 0.01 ? Math.abs(R[id].dot - L[id].dot) / L[id].dot : 0;
        if (a > dr) dr = a;
        if (t > dt) { dt = t; worst = __vg.graph.getNodeAttribute(id, "folder") || "?"; }
        if (s > dd) dd = s;
      });
      return { frames: window.__LF.frames, n: n, worst: worst,
               dr: Math.round(dr * 10) / 10, dt: Math.round(dt * 10) / 10,
               dd: Math.round(dd * 1000) / 10,
               ddT: Math.round(ddT * 1000) / 10, worstT: worstT };
    })()`).then((r) => ({ label, ...r }));
  };

  const out = [];
  // github#50
  const groups = await p.j(`__vg.groupOrder().filter(function (x) { return __vg.groupCount(x) > 0; })
                             .map(function (x) { return [x, __vg.groupCount(x)]; })`);
  const g = groups[0][0];
  // github#159 -- and the largest group: the release needs a big toggle
  const gBig = groups.reduce((a, b) => (b[1] > a[1] ? b : a), groups[0])[0];
  const eye = (name) => `document.querySelector('[data-eye="' +
    ${JSON.stringify("NAME")}.replace(/"/g, String.fromCharCode(92) + '"') + '"]').click();`
    .replace(JSON.stringify("NAME"), JSON.stringify(name));
  for (const [label, name] of gBig === g ? [["folder toggle", g]]
                                        : [["folder toggle", g], ["largest folder toggle", gBig]]) {
    out.push(await run(label, eye(name)));
    await p.eval(eye(name) + " void 0");
    await settle(p);
    await sleep(200);
  }

  const span = await p.j(`(function () { var f = document.querySelector("#vg-from");
    return f ? { min: f.min, max: f.max } : null; })()`);
  if (span && span.min && span.max) {
    const lo = Date.parse(span.min), hi = Date.parse(span.max);
    const from = new Date(hi - (hi - lo) * 0.15).toISOString().slice(0, 10);
    out.push(await run("range change", `__vg.setRange(${JSON.stringify("PLACEHOLDER")}, null);`
      .replace("PLACEHOLDER", from)));
  }
  await clearRange(p);

  const bad = out.filter((r) => !r.n || r.dr > 16 || r.dt > 16 || r.dd > 5 || r.ddT > 5);
  return {
    ok: !bad.length,
    detail: out.map((r) => r.n
      ? `${r.label}: ${r.frames}f, ${r.n} notes, dr ${r.dr} dtan ${r.dt}` +
        (r.dt > 1 ? ` (${r.worst})` : "") + ` dot ${r.dd}%` +
        ` landing-frame dot ${r.ddT}%` + (r.ddT > 5 ? ` (${r.worstT})` : "")
      : `${r.label}: nothing sampled`).join(" | "),
  };
}, { on: WALK, clock: "real" });

// github#186
check("sparse filtered results stay unlabelled without explicit interaction", async (p) => {
  await clearRange(p);
  await settle(p);
  const day = await p.j(`(function () {
    var days = {};
    __vg.graph.forEachNode(function (id, a) {
      if ((__vg.alpha[id] || 0) > 0.999 && a.created) {
        var d = String(a.created).slice(0, 10);
        days[d] = (days[d] || 0) + 1;
      }
    });
    return Object.keys(days).sort().reverse().find(function (d) { return days[d] > 0 && days[d] <= 12; }) || null;
  })()`);
  if (!day) return { ok: false, detail: "fixture has no day with 1–12 notes" };
  const labelInk = async () => p.j(`(function () {
    var c = __vg.renderer.getCanvases().labels;
    var bytes = c.getContext('2d').getImageData(0, 0, c.width, c.height).data, ink = 0;
    for (var i = 3; i < bytes.length; i += 4) if (bytes[i] > 32) ink++;
    return ink;
  })()`);
  let sparseInk = 0;
  try {
    await p.eval(`__vg.setRange(${JSON.stringify(day)}, ${JSON.stringify(day)}); void 0`);
    await settle(p);
    await sleep(200);
    sparseInk = await labelInk();
  } finally {
    await clearRange(p);
    await settle(p);
    await toRest(p);
  }
  const restInk = await labelInk();
  return { ok: sparseInk === 0 && restInk === 0, detail: `${day}: ${sparseInk} automatic label pixels; cleared: ${restInk}` };
});

check("count-based note sizes ease through filtering and interruption", countSizingCheck, { on: "all", clock: "real" });

check("filtered to the bone, the disc stays drawable", async (p) => {
  await clearRange(p);
  await settle(p);
  const probe = `(function () {
    var a0 = __vg.renderer.graphToViewport({ x: 0, y: 0 });
    var b0 = __vg.renderer.graphToViewport({ x: 160, y: 0 });
    var perPx = 160 / Math.hypot(b0.x - a0.x, b0.y - a0.y);
    var rows = {}, n = 0, sizes = {};
    __vg.graph.forEachNode(function (id, at) {
      var d = __vg.renderer.getNodeDisplayData(id);
      if (!d || d.hidden || (__vg.alpha[id] || 0) < 0.999) return;
      n++;
      // github#186 -- every lit dot's radius in units, bounded against its rest
      sizes[id] = __vg.renderer.scaleSize(d.size) * perPx;
      var r = Math.hypot(at.x, at.y);
      var k = Math.round(r / 8) * 8;
      (rows[k] || (rows[k] = [])).push({ th: Math.atan2(at.y, at.x),
                                         rad: __vg.renderer.scaleSize(d.size) * perPx,
                                         // Which WEDGE this note is in. A gap between two
                                         // wedges is a seam and belongs there; a gap inside one
                                         // is a hole. Without this the two are the same number.
                                         w: (at.folder || at.group || at.dir || "?")
                                            + "\u0000" + (at.sub || "") });
    });
    var worstClear = 1e9, overlaps = 0, holeRatio = 0, dots = [], steps = [], worstRel = 0;
    // Seams are reported but NOT asserted on. They are a design quantity -- SEAM_ROWS, the
    // per-band gap factor and the wedge margin all deliberately put empty arc at a wedge
    // boundary -- so a threshold over them is a threshold over the look of the disc, which is
    // not what this check is for. It measures whether a wedge has arc it cannot fill.
    var seamRatio = 0, seamAt = "";
    Object.keys(rows).forEach(function (k) {
      var row = rows[k].slice().sort(function (x, y) { return x.th - y.th; });
      if (row.length < 4) { row.forEach(function (q) { dots.push(q.rad); }); return; }
      var arcs = [];
      for (var i = 1; i < row.length; i++) {
        var arc = (row[i].th - row[i - 1].th) * (+k);
        if (!(arc > 0.5 && arc < 1e5)) continue;
        arcs.push(arc);
        var cl = arc - row[i].rad - row[i - 1].rad;
        if (cl < worstClear) worstClear = cl;
        if (cl < 0) overlaps++;
      }
      if (!arcs.length) return;
      var srt = arcs.slice().sort(function (x, y) { return x - y; });
      var med = srt[Math.floor(srt.length / 2)];
      // The worst overlap AS A FRACTION of this row's own spacing, which is the scale that
      // decides whether it is visible. Absolute units are not comparable between the inner and
      // outer bands, let alone between a 450-note vault and a 10,000-note one.
      for (var q = 1; q < row.length; q++) {
        var a3 = (row[q].th - row[q - 1].th) * (+k);
        if (!(a3 > 0.5 && a3 < 1e5)) continue;
        var c3 = a3 - row[q].rad - row[q - 1].rad;
        if (c3 < 0 && med > 0 && -c3 / med > worstRel) worstRel = -c3 / med;
      }
      steps.push(med);
      // THE BIGGEST GAP INSIDE A WEDGE, which is what a hole is. The old line took the biggest
      // gap of any kind, so it reported the widest SEAM in the ring -- and a seam is put there
      // on purpose. Measured on the 10k vault filtered to its last 2.5%: the flagged gap was
      // the boundary between 15 - Courses and 11 - Clippings, in HEAD as well, at 2.61x against
      // this build's 3.52x. Both are seams; neither is a hole. Tightening the bound to 3.2x
      // therefore turned a change in wedge margins into a failing test.
      for (var w = 1; w < row.length; w++) {
        var a4 = (row[w].th - row[w - 1].th) * (+k);
        if (!(a4 > 0.5 && a4 < 1e5)) continue;
        var same = row[w].w === row[w - 1].w;
        if (same) { if (med > 0 && a4 / med > holeRatio) holeRatio = a4 / med; }
        else if (med > 0 && a4 / med > seamRatio) {
          seamRatio = a4 / med;
          seamAt = row[w - 1].w.split("\u0000")[0] + " -> " + row[w].w.split("\u0000")[0];
        }
      }
      row.forEach(function (q) { dots.push(q.rad); });
    });
    dots.sort(function (x, y) { return x - y; });
    steps.sort(function (x, y) { return x - y; });
    var medDot = dots.length ? dots[Math.floor(dots.length / 2)] : 0;
    var medStep = steps.length ? steps[Math.floor(steps.length / 2)] : 0;
    return { shown: n, overlaps: overlaps,
             worstRel: Math.round(worstRel * 1000) / 10,
             worstClear: worstClear === 1e9 ? null : Math.round(worstClear),
             holeRatio: Math.round(holeRatio * 100) / 100,
             seamRatio: Math.round(seamRatio * 100) / 100, seamAt: seamAt,
             ds: medStep > 0 ? Math.round(2 * medDot / medStep * 100) / 100 : 0,
             // How many rows were dense enough to measure a step at all. ds is 0 when
             // this is 0, and that 0 is "unmeasured", not "collapsed" -- see judge().
             stepped: steps.length,
             // Dot radii in PIXELS (rad above is graph units, so the arcs compare to it):
             // the smallest one on screen, and the median. The legibility floor below reads
             // these when there is no step to size a dot against.
             minDotPx: dots.length ? Math.round(dots[0] / perPx * 100) / 100 : 0,
             medDotPx: Math.round(medDot / perPx * 100) / 100,
             rows: Object.keys(rows).length, sizes: sizes, perPx: perPx };
  })()`;
  // github#186 -- every probe at ratio 1: the floor is a screen size
  // github#186 -- and the auto-fit would move it under the measure
  const atOne = async () => { await p.eval("__vg.renderer.getCamera().setState({ ratio: 1 }); void 0"); await sleep(150); };
  await atOne();
  const rest = await p.j(probe);
  // github#186 -- growth is bounded by its rest or the accepted count floor
  const GROW = (await p.j("__vg.debugDump().dots.growMax").catch(() => null)) || 3;
  const bad = [];
  const seen = [];
  const judge = (label, r) => {
    seen.push(`${label}: ${r.shown}n ${r.rows}r d/s ${r.stepped ? r.ds : "n/a"} ` +
      `dot ${r.medDotPx}px hole ${r.holeRatio}x ` +
      `seam ${r.seamRatio}x${r.seamAt ? " (" + r.seamAt + ")" : ""} ` +
              `clear ${r.worstClear}${r.worstRel ? " (-" + r.worstRel + "%)" : ""}`);
    if (r.shown < 4) return;
    if (r.worstRel > 4) {
      bad.push(`${label}: ${r.overlaps} overlapping pair(s), worst ${r.worstClear} = ` +
               `${r.worstRel}% of the row median`);
    }
    // github#186 -- in place of github#65's step floor and github#53's
    // github#186
    let under = 0, over = 0, worstLo = 1, worstHi = 1, compared = 0;
    const countFloor = Math.min(7.5, 1.5 + 0.7 * Math.log2(Math.max(1, rest.shown / Math.max(1, r.shown)))) * r.perPx;
    for (const id of Object.keys(r.sizes || {})) {
      const a = rest.sizes ? rest.sizes[id] : undefined;
      if (!(a > 0)) continue;
      compared++;
      const q = r.sizes[id] / a;
      if (q < 0.97) { under++; if (q < worstLo) worstLo = q; }
      if (r.sizes[id] > Math.max(GROW * a, countFloor) * 1.03) { over++; if (q > worstHi) worstHi = q; }
    }
    if (under) bad.push(`${label}: ${under} of ${compared} dots under their resting size (worst ${worstLo.toFixed(2)}x)`);
    if (over) bad.push(`${label}: ${over} of ${compared} dots past the rest/count bound (worst ${worstHi.toFixed(2)}x)`);
    if (r.holeRatio > 3.2) bad.push(`${label}: a gap ${r.holeRatio}x the row median INSIDE one wedge`);
  };

  const groups = await p.j(`__vg.groupOrder()`);
  for (const g of groups) {
    const hid = await p.j(`(function(){
      var b = document.querySelector('[data-eye="' + ${JSON.stringify("")} + ${JSON.stringify(g)}.replace(/"/g, '\\\\"') + '"]');
      if (!b) return false; b.click(); return true; })()`);
    if (!hid) continue;
    await settle(p);
    await sleep(600);
    await atOne();
    judge(`hidden through ${g}`, await p.j(probe));
  }
  for (const g of groups) {
    await p.j(`(function(){
      var b = document.querySelector('[data-eye="' + ${JSON.stringify("")} + ${JSON.stringify(g)}.replace(/"/g, '\\\\"') + '"]');
      if (b && b.getAttribute("aria-pressed") === "false") b.click();
      return true; })()`).catch(() => 0);
  }
  await settle(p);

  // github#57
  // github#65
  const span = await p.j(`(function(){
    var lo = null, hi = null;
    __vg.graph.forEachNode(function (id, a) {
      var d = a.created ? String(a.created).slice(0, 10) : "";
      if (Number.isNaN(Date.parse(d))) return;      // undated, or an unrendered placeholder
      if (lo === null || d < lo) lo = d;
      if (hi === null || d > hi) hi = d;
    });
    return lo !== null ? { min: lo, max: hi } : null; })()`);
  if (span && span.min && span.max) {
    const lo = Date.parse(span.min), hi = Date.parse(span.max);
    for (const frac of [0.1, 0.025, 0.005]) {
      const from = new Date(hi - (hi - lo) * frac).toISOString().slice(0, 10);
      await p.eval(`__vg.setRange(${JSON.stringify(from)}, null); void 0`);
      await settle(p);
      await sleep(600);
      await atOne();
      judge(`range last ${Math.round(frac * 1000) / 10}%`, await p.j(probe));
    }
  }
  await clearRange(p);
  // github#151 -- filtering crops the disc and lights the overview
  await settle(p);
  await toRest(p);
  return {
    ok: !bad.length,
    // github#186
    detail: bad.length ? bad.slice(0, 4).join("; ") + "  ||  " + seen.slice(-4).join(" | ")
                       : seen.slice(-4).join(" | "),
  };
}, { on: "all" });

// github#66
// github#14
// design/0011
// github#151 -- the legend's eyes, snapshotted and put back
async function eyesSnapshot(p) {
  const eyes = await p.j(`(function(){
    var out = {}, els = document.querySelectorAll("[data-eye]");
    for (var i = 0; i < els.length; i++) {
      out[els[i].getAttribute("data-eye")] = els[i].getAttribute("aria-pressed");
    }
    return out; })()`).catch(() => ({}));
  const hidden = await p.j(`JSON.stringify(__vg.state.hidden.folder || {})`).catch(() => "{}");
  return { eyes, hidden };
}

/** @param {{ eyes: Record<string, string>, hidden: string }} snap */
async function restoreEyes(p, snap) {
  // github#151 -- re-query after every click: the legend rebuilds
  await p.j(`(function(){
    var map = JSON.parse(${JSON.stringify(JSON.stringify(snap.eyes))});
    for (var n = 0; n < 60; n++) {
      var els = document.querySelectorAll("[data-eye]"), did = false;
      for (var i = 0; i < els.length; i++) {
        var k = els[i].getAttribute("data-eye");
        if (map[k] !== undefined && els[i].getAttribute("aria-pressed") !== map[k]) {
          els[i].click(); did = true; break;
        }
      }
      if (!did) break;
    }
    return true; })()`).catch(() => 0);
  await settle(p);
  // github#151 -- applyHiddenDefaults() is the page's own way back
  const stillOff = await p.j(
    `JSON.stringify(__vg.state.hidden.folder || {}) !== ${JSON.stringify(snap.hidden)}`
  ).catch(() => false);
  if (stillOff) {
    await p.eval(`__vg.applyHiddenDefaults(); void 0`).catch(() => {});
    await settle(p);
  }
}

async function walkSolo(p, fitOn) {
  await clearRange(p);
  await settle(p);
  await camSettle(p);
  const hasFit = await p.j(`typeof __vg.fitCap === "boolean"`);
  if (fitOn && !hasFit) return { skip: "this build has no per-frame dot-size cap to switch on" };
  await p.eval(`__vg.fitCap = ${fitOn ? "true" : "false"}; void 0`);
  // github#151 -- what the eyes read before this walk touches them
  const eyesWere = await eyesSnapshot(p);
  const pick = await p.j(`(function(){
    var best = null;
    __vg.groupOrder().forEach(function (g) {
      var n = __vg.groupCount(g);
      if (n >= 2 && (!best || n < best.n)) best = { g: g, n: n };
    });
    return best; })()`);
  if (!pick) return { skip: "no group with two or more notes to solo -- nothing to walk" };
  const SAMPLE = `(function(){
    var a0 = __vg.renderer.graphToViewport({ x: 0, y: 0 });
    var b0 = __vg.renderer.graphToViewport({ x: 160, y: 0 });
    var perPx = 160 / Math.hypot(b0.x - a0.x, b0.y - a0.y);
    var mx = 0, n = 0;
    __vg.graph.forEachNode(function (id) {
      var d = __vg.renderer.getNodeDisplayData(id);
      if (!d || d.hidden || (__vg.alpha[id] || 0) < 0.999) return;
      n++;
      var r = __vg.renderer.scaleSize(d.size) * perPx;
      if (r > mx) mx = r;
    });
    return { n: n, max: Math.round(mx * 10) / 10, busy: __vg.demo.busy() }; })()`;
  const before = await p.j(SAMPLE);
  const w = await p.j(`__vg.demo.where("only", ${JSON.stringify(pick.g)})`);
  if (!w) return { fail: `no "only" chip resolved for ${pick.g}` };
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: w.x, y: w.y, buttons: 0 });
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: w.x, y: w.y, button: "left", clickCount: 1, buttons: 1 });
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: w.x, y: w.y, button: "left", clickCount: 1, buttons: 0 });
  let peak = 0, peakAt = 0, frames = 0, trough = Infinity;
  const t0 = Date.now();
  for (;;) {
    const smp = await p.j(SAMPLE);
    frames++;
    if (smp.max > peak) { peak = smp.max; peakAt = Date.now() - t0; }
    if (smp.n && smp.max < trough) trough = smp.max;
    if (!smp.busy && frames > 3) break;
    if (Date.now() - t0 > 12000) break;
    await sleep(30);
  }
  await settle(p);
  await camSettle(p);
  await sleep(300);
  const after = await p.j(SAMPLE);
  // github#151
  await restoreEyes(p, eyesWere);
  await settle(p);
  await camSettle(p);
  if (hasFit) await p.eval(`__vg.fitCap = false; void 0`);
  const bound = Math.max(before.max, after.max) * 1.05;
  const floor = Math.min(before.max, after.max);
  return { pick, before, after, peak, peakAt, frames, trough, bound, floor, ok: peak <= bound };
}

function soloDetail(r) {
  return `soloed ${r.pick.g} (${r.pick.n} notes): biggest dot ${r.before.max} units at rest ` +
         `-> peak ${r.peak} at ${r.peakAt}ms over ${r.frames} frames -> ${r.after.max} at rest ` +
         `(${r.after.n} shown); bound ${Math.round(r.bound * 10) / 10}` +
         (r.ok ? "" : `  <- overshoots both resting sizes by ${(r.peak / Math.max(r.before.max, r.after.max)).toFixed(2)}x`);
}

check("a dot never outgrows its resting size while a cascade walks", async (p) => {
  const r = await walkSolo(p, false);
  if (r.skip) return { ok: true, detail: r.skip };
  if (r.fail) return { ok: false, detail: r.fail };
  return { ok: r.ok, detail: soloDetail(r) };
  // github#151 -- nothing declared: walkSolo() restores through the page
}, { on: WALK, clock: "real" });

// design/0011
check("with Size dots from the frame on, a walking dot is held under its two resting sizes, never above", async (p) => {
  const r = await walkSolo(p, true);
  if (r.skip) return { ok: true, detail: r.skip };
  if (r.fail) return { ok: false, detail: r.fail };
  const dip = r.floor > 0 ? Math.round((1 - r.trough / r.floor) * 1000) / 10 : 0;
  return { ok: r.ok,
           detail: soloDetail(r) + `; lowest mid-walk ${r.trough} units, ${dip}% under the smaller resting size (the cap may hold a dot below, never above)` };
}, { on: WALK, clock: "real" });

// github#67
check("an arriving note's fade never reverses during a solo switch", async (p) => {
  await clearRange(p);
  await settle(p);
  await camSettle(p);
  // github#151
  const eyesWere = await eyesSnapshot(p);
  const pair = await p.j(`(function(){
    var gs = __vg.groupOrder().map(function (g) { return { g: g, n: __vg.groupCount(g) }; })
      .filter(function (x) { return x.n >= 2; }).sort(function (x, y) { return x.n - y.n; });
    return gs.length >= 2 ? [gs[0], gs[1]] : null; })()`);
  if (!pair) return { ok: true, detail: "fewer than two groups with two or more notes -- nothing to switch between" };
  const solo = async (g) => {
    const w = await p.j(`__vg.demo.where("only", ${JSON.stringify(g)})`);
    if (!w) throw new Error(`no "only" chip resolved for ${g}`);
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: w.x, y: w.y, buttons: 0 });
    await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: w.x, y: w.y, button: "left", clickCount: 1, buttons: 1 });
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: w.x, y: w.y, button: "left", clickCount: 1, buttons: 0 });
  };
  await solo(pair[0].g);
  await settle(p);
  await camSettle(p);
  const arriving = await p.j(`(function(){ var out = []; __vg.graph.forEachNode(function (id) {
    if (__vg.groupOf(id) === ${JSON.stringify(pair[1].g)}) out.push(id); }); return out; })()`);
  await solo(pair[1].g);
  const last = {}, drops = {}, peakDrop = {};
  let samples = 0;
  const t0 = Date.now();
  for (;;) {
    const s = await p.j(`(function(){ var a = {}; ${JSON.stringify(arriving)}.forEach(function (id) { a[id] = __vg.alpha[id] || 0; }); return { a: a, busy: __vg.demo.busy() }; })()`);
    samples++;
    for (const id of arriving) {
      const v = s.a[id];
      if (last[id] !== undefined && v < last[id] - 0.02) {
        drops[id] = (drops[id] || 0) + 1;
        peakDrop[id] = Math.max(peakDrop[id] || 0, last[id] - v);
      }
      last[id] = v;
    }
    if (!s.busy && samples > 3) break;
    if (Date.now() - t0 > 12000) break;
  }
  await settle(p);
  // github#151 -- the same restore as walkSolo(), for the same reason
  await restoreEyes(p, eyesWere);
  await camSettle(p);
  const flickering = arriving.filter((id) => drops[id]);
  const worst = flickering.sort((x, y) => (drops[y] || 0) - (drops[x] || 0))[0];
  return { ok: flickering.length === 0,
           detail: `${pair[0].g} (${pair[0].n}) -> ${pair[1].g} (${pair[1].n}): ${arriving.length} arriving notes over ` +
                   `${samples} samples, ${flickering.length} with a reversed fade` +
                   (worst ? ` (worst #${worst}: ${drops[worst]} drops, biggest ${peakDrop[worst].toFixed(2)})` : "") };
}, { on: WALK, clock: "real" });

check("the gap reservation holds still while groups only thin", async (p) => {
  await clearRange(p);
  const before = await p.j(`__vg.rangeReport()`);
  // github#20
  const cut = await p.j(`(function () {
    var newest = Object.create(null);
    __vg.graph.forEachNode(function (id, a) {
      var g = __vg.groupOf(id);
      if (!a.created) { newest[g] = "9999-12-31"; return; }   // this group cannot empty
      if (newest[g] !== "9999-12-31" && (!(g in newest) || a.created > newest[g])) {
        newest[g] = a.created;
      }
    });
    var min = null;
    Object.keys(newest).forEach(function (g) {
      if (newest[g] !== "9999-12-31" && (min === null || newest[g] < min)) min = newest[g];
    });
    return min && min.slice(0, 10);   // the range field takes YYYY-MM-DD; a time suffix
  })()`);
  if (!cut) {
    return { ok: true, detail: "every group holds an undated note -- no cut can thin without a date to cut at" };
  }
  await p.eval(`__vg.probe(true); void 0`);
  await p.eval(`__vg.setRange(${JSON.stringify("PLACEHOLDER")}, null); void 0`.replace("PLACEHOLDER", cut));
  await sleep(200);
  await settle(p);
  await sleep(250);
  const r = await p.j(`__vg.probeReport()`);
  await p.eval(`__vg.probe(false); void 0`);
  const after = await p.j(`__vg.rangeReport()`);
  await clearRange(p);
  const s0 = r.samples[0], s1 = r.samples[r.samples.length - 1];
  const emptied = s0.ngO !== s1.ngO || s0.ngI !== s1.ngI;
  if (r.frames < 5) {
    return { ok: false, detail: `only ${r.frames} frame(s) -- nothing was animated to measure` };
  }
  return {
    ok: r.ngMaxStep === 0 && !emptied,
    detail: emptied
      ? `the cut at ${cut} emptied a group (nG outer ${s0.ngO} -> ${s1.ngO}, ` +
        `inner ${s0.ngI} -> ${s1.ngI}), which the derived cut exists to prevent`
      : `cut at ${cut}: nG held (outer ${s1.ngO}, inner ${s1.ngI}) across ${r.frames} frames, ` +
        `worst step ${r.ngMaxStep}; lit ${before.lit} -> ${after.lit}`,
  };
}, { on: WALK, clock: "real" });

check("the date fields set the range and follow it", async (p) => {
  await clearRange(p);
  const box = await p.j(`(function(){
    var b = document.querySelector("#vg-rangebox");
    if (!b) return null;
    var row = document.querySelector("#vg-heat .hrow").getBoundingClientRect();
    var r = b.getBoundingClientRect();
    return { order: [].map.call(b.children, function (c) { return c.id || String(c.className); }),
             fromRowRight: Math.round(row.right - r.right),
             min: document.querySelector("#vg-from").min,
             max: document.querySelector("#vg-to").max };
  })()`);
  if (!box) return { ok: false, detail: "no #vg-rangebox" };

  const set = await p.j(`(function(){
    var f = document.querySelector("#vg-from");
    var mid = f.min.slice(0, 4) === f.max.slice(0, 4) ? f.max : (Number(f.max.slice(0, 4))) + "-01-01";
    f.value = mid;
    f.dispatchEvent(new Event("change", { bubbles: true }));
    return { typed: mid };
  })()`);
  await sleep(200);
  await settle(p);
  const after = await p.j(`(function(){
    var r = __vg.rangeReport();
    return { lit: r.lit, total: r.total, from: r.from,
             field: document.querySelector("#vg-from").value };
  })()`);

  await p.eval(`document.querySelector("#vg-rangeall").click(); void 0`);
  await sleep(200);
  await settle(p);
  const cleared = await p.j(`(function(){
    return { from: document.querySelector("#vg-from").value,
             to: document.querySelector("#vg-to").value,
             state: __vg.rangeReport().from };
  })()`);
  await clearRange(p);
  const ordered = box.order.join(",") === "vg-from,arw,vg-to,vg-rangeall";
  return {
    ok: ordered && box.fromRowRight <= 2 && !!box.min && !!box.max &&
        after.field === set.typed && after.from !== null && after.lit < after.total &&
        cleared.state === null && cleared.from === box.min && cleared.to === box.max,
    detail: `${box.order.length} controls (${box.order.join(" ")}) flush to the row's right ` +
            `edge (${box.fromRowRight}px); typing ${set.typed} lit ${after.lit} of ${after.total}; ` +
            `clearing put the fields back to ${cleared.from} -> ${cleared.to}`,
  };
});

check("the year buttons select a year and halo it on hover", async (p) => {
  await clearRange(p);
  const list = await p.j(`(function(){
    var host = document.querySelector("#vg-years");
    if (!host) return null;
    var bs = [].slice.call(host.querySelectorAll("button[data-yr]"));
    if (!bs.length) return { none: true };
    var rib = document.querySelector("#vg-ribbon").getBoundingClientRect();
    // Each button should sit over its own year. Worst error across all of them, in px.
    var worst = 0;
    bs.forEach(function (b) {
      var yr = +b.getAttribute("data-yr");
      // CLAMPED, like the button is. A year whose January falls before the vault s first
      // note has a negative position on the scale, and the button sits at the strip s edge
      // instead -- which is correct, and is what made this read as 327px of error.
      var want = Math.max(0, Math.min(rib.width, __vg.ribbonXOf(Date.UTC(yr, 0, 1))));
      var got = b.getBoundingClientRect().left + b.getBoundingClientRect().width / 2 - rib.left;
      var d = Math.abs(got - want);
      if (d > worst) worst = d;
    });
    // THE MIDDLE BUTTON IS NOT A SAFE PICK, and this fails on the author's own vault.
    // The hover half of this check demands that the year haloes its notes, so the year has
    // to HAVE some -- and a vault is allowed a year with none. This one has exactly that:
    // 2021 holds 0 notes of 457, it is the 7th of 12 chips, and bs.length / 2 lands on it,
    // so a run against the real vault reported "hovering '2021' haloed 0 of its 0 notes" and
    // failed on a page that was right. The three fixtures all populate every year, which is
    // why the default run never showed it. Nearest populated year to the middle, so the pick
    // is still a middling one wherever there is a choice.
    var counts = {};
    __vg.dateSpan.years.forEach(function (y) { counts[String(y.y)] = y.n; });
    var withNotes = bs.filter(function (b) { return (counts[b.getAttribute("data-yr")] || 0) > 0; });
    if (!withNotes.length) return { none: true, allEmpty: true };
    var want = Math.floor(bs.length / 2);
    var mid = withNotes.reduce(function (best, b) {
      var d = Math.abs(bs.indexOf(b) - want);
      return best === null || d < Math.abs(bs.indexOf(best) - want) ? b : best;
    }, null);
    var r = mid.getBoundingClientRect();
    // THE CHIPS BELONG TO THE STRIP, and the only thing that says so is which gap is
    // smaller. drawRibbon paints a full-width rail along the canvas's bottom edge, and that
    // line reads as the bottom of the timeline section -- so with 8px above the chips and
    // 9px of band padding below them, they read as a row of their own OUTSIDE the control
    // they label. Reported from the Obsidian pane; measured identical in the standalone.
    // Asserted as a RATIO rather than as pixel values, so a padding change cannot fail it
    // while the grouping is still right.
    var hb = document.querySelector("#vg-heat").getBoundingClientRect();
    var yb = document.querySelector("#vg-years").getBoundingClientRect();
    return { n: bs.length, worstPx: Math.round(worst),
             gapAbove: Math.round((yb.top - rib.bottom) * 10) / 10,
             gapBelow: Math.round((hb.bottom - yb.bottom) * 10) / 10,
             years: bs.map(function (b) { return b.getAttribute("data-yr"); }),
             pick: mid.getAttribute("data-yr"),
             x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
             tagged: bs.every(function (b) { return b.tagName === "BUTTON" && b.hasAttribute("aria-pressed"); }) };
  })()`);
  if (!list || list.none) {
    return { ok: false, detail: list && list.allEmpty
      ? "every year chip belongs to a year with no notes -- nothing to hover"
      : "no year buttons under the ribbon" };
  }

  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: list.x, y: list.y });
  await sleep(260);
  const hov = await p.j(`(function(){
    var yr = __vg.state.hoverYear, n = 0, real = 0;
    __vg.graph.forEachNode(function (id, a) {
      if (__vg.isHighlighted(id)) n++;
      if (a.created && a.created.slice(0, 4) === yr) real++;
    });
    return { year: yr, haloed: n, real: real };
  })()`);

  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: list.x, y: list.y, button: "left", clickCount: 1, buttons: 1 });
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: list.x, y: list.y, button: "left", clickCount: 1, buttons: 0 });
  await sleep(260);
  await settle(p);
  const clicked = await p.j(`(function(){
    var r = __vg.rangeReport();
    var b = document.querySelector('#vg-years button[data-yr="' + ${JSON.stringify(list.pick)} + '"]');
    return { fromISO: r.from ? new Date(r.from).toISOString().slice(0, 10) : null,
             toISO: r.to ? new Date(r.to).toISOString().slice(0, 10) : null,
             lit: r.lit, pressed: b && b.getAttribute("aria-pressed"),
             field: document.querySelector("#vg-from").value };
  })()`);

  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: list.x, y: list.y - 220 });
  await sleep(220);
  const left = await p.j(`__vg.state.hoverYear`);
  await clearRange(p);
  const yr = list.pick;
  const okRange = clicked.lit > 0 &&
        (clicked.fromISO === null || clicked.fromISO.slice(0, 4) === yr) &&
        (clicked.toISO === null || clicked.toISO.slice(0, 4) === yr);
  const grouped = list.gapAbove <= 2 && list.gapBelow >= list.gapAbove * 3;
  return {
    ok: list.tagged && list.worstPx <= 2 && hov.year === yr && hov.real > 0 &&
        hov.haloed === hov.real && okRange && clicked.pressed === "true" && left === null &&
        grouped,
    detail: `${list.n} buttons (${list.years.join(" ")}) within ${list.worstPx}px of their own ` +
            `year, ${list.gapAbove}px under the strip against ${list.gapBelow}px above the ` +
            `band's edge` + (grouped ? "" : "  <- CHIPS READ AS OUTSIDE THE STRIP") + "; " +
            `hovering '${yr}' haloed ${hov.haloed} of its ${hov.real} notes; clicking gave ` +
            `${clicked.fromISO} -> ${clicked.toISO} (${clicked.lit} lit, pressed=${clicked.pressed}); ` +
            `leaving cleared it (${left})`,
  };
});

check("the ribbon rescales with its slot", async (p) => {
  const at = async () => p.j(`(function(){
    var rib = document.querySelector("#vg-ribbon");
    var years = document.querySelector("#vg-years");
    var bs = [].slice.call(years.querySelectorAll("button[data-yr]"));
    var rb = rib.getBoundingClientRect();
    // The SLOT is #vg-years: same containing block, same stretch, and nothing pins its
    // width -- so it is the honest answer to "how wide should the strip be".
    var slot = years.getBoundingClientRect().width;
    var last = bs.length ? bs[bs.length - 1] : null;
    var lastX = last ? last.getBoundingClientRect().left + last.getBoundingClientRect().width / 2 - rb.left : null;
    return { rib: Math.round(rb.width), slot: Math.round(slot), ribExact: rb.width,
             inline: rib.style.width, bitmap: rib.width,
             lastX: lastX === null ? null : Math.round(lastX) };
  })()`);

  const base = await p.j(`(function(){ return { w: innerWidth, h: innerHeight,
                            dpr: window.devicePixelRatio || 1 }; })()`);
  const rows = [];
  const widths = [Math.round(base.w * 0.62), Math.round(base.w * 1.28), base.w];
  for (const w of widths) {
    await p.send("Emulation.setDeviceMetricsOverride",
                 { width: w, height: base.h, deviceScaleFactor: base.dpr, mobile: false });
    await sleep(320);
    rows.push({ w, ...(await at()) });
  }
  await p.send("Emulation.clearDeviceMetricsOverride");
  await sleep(320);
  const settled = await at();

  const tracks = rows.every((r) => Math.abs(r.rib - r.slot) <= 1);
  // github#186
  const pinned = rows.every((r) => /px$/.test(r.inline) && Math.abs(parseFloat(r.inline) - r.ribExact) <= 0.5);
  const moved = new Set(rows.map((r) => r.lastX)).size === rows.length || rows.length < 2;
  const restored = Math.abs(settled.rib - settled.slot) <= 1;
  return {
    ok: tracks && pinned && moved && restored,
    detail: rows.map((r) => `${r.w}px -> strip ${r.rib}/slot ${r.slot} (inline ${r.inline})` +
                            (r.lastX === null ? "" : `, last year at ${r.lastX}`)).join("; ") +
            `; cleared -> ${settled.rib}/${settled.slot}` +
            (tracks ? "" : "  <- STRIP DID NOT FOLLOW ITS SLOT") +
            (pinned ? "" : "  <- inline width disagrees with the box") +
            (moved ? "" : "  <- the year buttons did not move"),
  };
});

check("the intro sweeps the range end across the strip", async (p) => {
  await clearRange(p);
  await settle(p);
  const scale = await p.j(`__vg.timeScale`);
  await p.eval(`__vg.timeScale = 0.25; void 0`);
  const SAMPLE = `(function(){
      var b = __vg.brushNow();
      if (!b) return null;
      var lit = 0; __vg.graph.forEachNode(function (id) { if ((__vg.alpha[id] || 0) > 0.004) lit++; });
      var tip = document.querySelector("#vg-rtip");
      return { frac: b.x1 / b.w, x1: Math.round(b.x1), w: Math.round(b.w),
               sweeping: b.sweeping, lit: lit,
               tip: tip && !tip.hidden ? tip.textContent : null,
               from: __vg.state.from, to: __vg.state.to, busy: !!__vg.demo.busy() };
    })()`;
  // github#139
  const seen = [];
  const first = await p.j(`(function(){ document.querySelector("#vg-refresh").click(); return ${SAMPLE}; })()`);
  if (first) seen.push(first);
  for (let i = 0; i < 90; i++) {
    const r = await p.j(SAMPLE);
    if (r) seen.push(r);
    if (seen.length > 2 && r && !r.busy && !r.sweeping) break;
    await sleep(40);
  }
  await p.eval(`__vg.timeScale = ${JSON.stringify(scale)}; void 0`);
  await settle(p);

  const mid = seen.filter((r) => r.sweeping);
  const end = seen[seen.length - 1];
  let back = 0, maxFrac = 0;
  for (const r of mid) { if (r.frac < maxFrac - 0.002) back++; maxFrac = Math.max(maxFrac, r.frac); }
  const startedLeft = mid.length > 0 && mid[0].frac <= 0.08;
  const grew = mid.length >= 3 && mid[mid.length - 1].frac > mid[0].frac;
  const landedRight = !!end && !end.sweeping && Math.abs(end.x1 - end.w) <= 1;
  const stayedPreview = seen.every((r) => r.from === null && r.to === null);
  const labelled = mid.some((r) => !!r.tip) && !end.tip;
  return {
    ok: mid.length >= 3 && startedLeft && grew && back === 0 && landedRight &&
        stayedPreview && labelled,
    detail: `${mid.length} sweeping frames, ${mid.length ? mid[0].frac.toFixed(3) : "-"} -> ` +
            `${mid.length ? mid[mid.length - 1].frac.toFixed(3) : "-"}, ${back} backwards; ` +
            `landed at ${end ? end.x1 + "/" + end.w : "?"}; ` +
            `state stayed null: ${stayedPreview}; handle labelled: ${labelled}` +
            (startedLeft ? "" : "  <- DID NOT START AT THE LEFT END") +
            (landedRight ? "" : "  <- DID NOT LAND ON THE RIGHT END"),
  };
}, { clock: "real" });

// github#139
check("the intro lights the disc note by note, and the heat cells follow", async (p) => {
  await clearRange(p);
  await settle(p);
  const scale = await p.j(`__vg.timeScale`);
  await p.eval(`__vg.timeScale = 0.25; void 0`);
  const SAMPLE = `(function(){
    var lit = 0, total = 0;
    __vg.graph.forEachNode(function (id) { total++; if ((__vg.alpha[id] || 0) > 0.004) lit++; });
    var h = __vg.heat, heatLit = 0;
    if (h) for (var i = 0; i < h.keys.length; i++) { if ((h.days[h.keys[i]].n || 0) > 0.004) heatLit++; }
    var b = __vg.brushNow(), lc = __vg.lastCascade();
    return { lit: lit, total: total, heatLit: heatLit, sweeping: !!(b && b.sweeping),
             path: lc ? lc.path : "", frames: lc ? lc.frames : -1, exit: lc ? lc.exit : "",
             busy: !!__vg.demo.busy() };
  })()`;
  // github#139
  const seen = [await p.j(`(function(){ document.querySelector("#vg-refresh").click(); return ${SAMPLE}; })()`)];
  for (let i = 0; i < 120; i++) {
    const r = await p.j(SAMPLE);
    if (r) seen.push(r);
    if (seen.length > 2 && r && !r.busy && !r.sweeping) break;
    await sleep(40);
  }
  await p.eval(`__vg.timeScale = ${JSON.stringify(scale)}; void 0`);
  await settle(p);
  const rest = await p.j(SAMPLE);

  const mid = seen.filter((r) => r.sweeping);
  const end = seen[seen.length - 1];
  const first = mid[0];
  let litBack = 0, heatBack = 0, restarted = 0;
  for (let i = 1; i < seen.length; i++) {
    if (seen[i].lit < seen[i - 1].lit) litBack++;
    if (seen[i].heatLit < seen[i - 1].heatLit) heatBack++;
    if (seen[i].frames < seen[i - 1].frames) restarted++;
  }
  const startedEmpty = !!first && first.lit <= 0.05 * first.total;
  const grew = mid.length >= 3 && mid[mid.length - 1].lit > first.lit;
  const landedFull = !!end && rest.lit > 0 && end.lit === rest.lit;
  const heatLanded = !!end && end.heatLit === rest.heatLit;
  const oneCascade = !!end && end.path === "animated" && end.exit === "converged" && restarted === 0;
  return {
    ok: mid.length >= 3 && startedEmpty && grew && litBack === 0 && landedFull &&
        heatBack === 0 && heatLanded && oneCascade,
    detail: `${mid.length} sweeping frames; lit ${first ? first.lit : "-"} -> ` +
            `${mid.length ? mid[mid.length - 1].lit : "-"} of ${rest.total}, ${litBack} backwards, ` +
            `at rest ${rest.lit}; heat cells ${first ? first.heatLit : "-"} -> ` +
            `${mid.length ? mid[mid.length - 1].heatLit : "-"}, ${heatBack} backwards, at rest ${rest.heatLit}; ` +
            `cascade ${end ? end.path : "?"}, ${end ? end.frames : "?"} frames, ${restarted} restarts, ` +
            `exit ${end ? end.exit : "?"}` +
            (startedEmpty ? "" : "  <- THE DISC DID NOT START EMPTY") +
            (landedFull ? "" : "  <- THE DISC DID NOT LAND FULL") +
            (heatLanded ? "" : "  <- THE HEAT CELLS DID NOT FOLLOW"),
  };
}, { clock: "real" });

check("compact axis: a year's width tracks its own note count", async (p) => {
  // github#23
  // github#51
  const r = await p.j(`(function(){
    var d = __vg.dateSpan;
    if (!d || d.years.length < 2) return { skip: "fewer than two years on this vault" };
    var ax = d.axis, w = document.querySelector("#vg-ribbon").getBoundingClientRect().width;
    var byYear = {};
    ax.segs.forEach(function (s) {
      var yy = d.months[s.i].y;
      byYear[yy] = (byYear[yy] || 0) + (s.w1 - s.w0) / ax.totalW * w;
    });
    // The year the last month belongs to: the one lastFrac shortens.
    var partialYear = d.months.length ? d.months[d.months.length - 1].y : null;
    var years = d.years
      .filter(function (yy) { return yy.y !== partialYear; })
      .map(function (yy) { return { y: yy.y, n: yy.n, px: byYear[yy.y] || 0 }; });
    if (years.length < 2) {
      return { skip: "only " + years.length + " full year(s) once " + partialYear +
                     " is set aside -- its final month is still running, so its drawn " +
                     "width is foreshortened by design (github#51)" };
    }
    var busiest = years.reduce(function (a, b) { return b.n > a.n ? b : a; });
    var quietest = years.reduce(function (a, b) { return b.n < a.n ? b : a; });
    return { busiest: busiest, quietest: quietest, partialYear: partialYear };
  })()`);
  if (r.skip) return { ok: true, detail: `NOT ASSERTED: ${r.skip}` };
  if (r.busiest.n === r.quietest.n) {
    return { ok: true, detail: `NOT ASSERTED: every full year holds the same note count (${r.busiest.n}) on this vault` };
  }
  const ok = r.busiest.px > r.quietest.px;
  return {
    ok,
    detail: `busiest full year ${r.busiest.y} (${r.busiest.n} notes) draws ${Math.round(r.busiest.px)}px ` +
      `against quietest ${r.quietest.y} (${r.quietest.n} notes) at ${Math.round(r.quietest.px)}px` +
      `; ${r.partialYear} set aside, its final month still running`,
  };
}, { on: "all" });

check("compact axis: sparse years cluster near the same floor width", async (p) => {
  // github#23
  const r = await p.j(`(function(){
    var d = __vg.dateSpan;
    if (!d || d.years.length < 3) return { skip: true };
    var ax = d.axis, w = document.querySelector("#vg-ribbon").getBoundingClientRect().width;
    var byYear = {};
    ax.segs.forEach(function (s) {
      var yy = d.months[s.i].y;
      byYear[yy] = (byYear[yy] || 0) + (s.w1 - s.w0) / ax.totalW * w;
    });
    var counts = d.years.map(function (yy) { return yy.n; }).slice().sort(function (a, b) { return a - b; });
    var median = counts[Math.floor(counts.length / 2)];
    var sparse = d.years.filter(function (yy) { return yy.n <= median; })
                         .map(function (yy) { return byYear[yy.y] || 0; });
    if (sparse.length < 2) return { skip2: true };
    return { min: Math.min.apply(null, sparse), max: Math.max.apply(null, sparse), n: sparse.length };
  })()`);
  if (r.skip || r.skip2) {
    return { ok: true, detail: "skipped — fewer than 2 years at or below the median note count on this vault" };
  }
  const spread = r.max - r.min;
  const ok = spread <= r.max * 0.6 + 5;
  return {
    ok,
    detail: `${r.n} sparse years span ${Math.round(r.min)}-${Math.round(r.max)}px (spread ${Math.round(spread)}px)`,
  };
}, { on: "all" });

check("the ribbon's right edge is a day the vault has actually reached", async (p) => {
  // github#51
  const r = await p.j(`(function(){
    var d = __vg.dateSpan;
    if (!d) return { skip: true };
    // Bare ISO days only, tested by shape rather than by regex -- heatParse is not on __vg,
    // and a template literal would eat the backslashes of one anyway.
    var isDay = function (s) {
      return !!s && s.length === 10 && s.charAt(4) === "-" && s.charAt(7) === "-";
    };
    var newest = null;
    __vg.graph.forEachNode(function (id, a) {
      if (isDay(a.created) && (newest === null || a.created > newest)) newest = a.created;
    });
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    var t = new Date();
    // TODAY'S LOCAL DAY, built the same way src/page.js builds TODAY -- not toISOString,
    // which is UTC and would disagree by a day for most of the evening in a +NN zone.
    var today = t.getFullYear() + "-" + pad(t.getMonth() + 1) + "-" + pad(t.getDate());
    // The last month's segment against a complete month's in the SAME year. Compared in
    // WEIGHT units, not pixels: the ratio is the assertion, so converting would only add
    // rounding to it.
    var last = d.months.length - 1, lastY = d.months[last].y, lastM = d.months[last].m;
    var ax = d.axis;
    var wOf = function (mi) { var s = ax.segs[ax.segOfMonth[mi]]; return s.w1 - s.w0; };
    var sibling = null, yearW = 0;
    for (var mi = 0; mi <= last; mi++) if (d.months[mi].y === lastY) {
      if (sibling === null && mi < last) sibling = mi;
      yearW += wOf(mi);
    }
    return {
      // The number github#51 was written around: "September holds 1/9 of the year's width
      // for two days of content, the same slice August gets for thirty-one." Reported, not
      // asserted -- the ratio against a sibling month above is the same statement with the
      // year's own month count divided out, and is the one worth failing on.
      lastShareOfYear: yearW > 0 ? wOf(last) / yearW : 0,
      lastPx: (wOf(last) / ax.totalW) * document.querySelector("#vg-ribbon").getBoundingClientRect().width,
      hiISO: new Date(d.hi).toISOString().slice(0, 10),
      today: today, newest: newest, lastKey: d.months[last].key,
      monthEndISO: new Date(Date.UTC(lastY, lastM + 1, 0)).toISOString().slice(0, 10),
      daysIn: new Date(Date.UTC(lastY, lastM + 1, 0)).getUTCDate(),
      lastW: wOf(last), sibW: sibling === null ? null : wOf(sibling),
      edgeX: __vg.ribbonXOf(d.hi),
      w: document.querySelector("#vg-ribbon").getBoundingClientRect().width
    };
  })()`);
  if (r.skip) return { ok: false, detail: "no dateSpan on this vault" };
  const later = (a, b) => (a > b ? a : b);
  const earlier = (a, b) => (a < b ? a : b);
  const wantHi = earlier(r.monthEndISO, later(r.newest || r.today, r.today));
  const notFuture = r.hiISO <= r.today;
  const reachesNewest = r.newest === null || r.hiISO >= r.newest;
  const rightDay = r.hiISO === wantHi;
  const edgeAtEnd = Math.abs(r.edgeX - r.w) <= 1;
  const elapsed = Number(wantHi.slice(8, 10));
  const want = elapsed / r.daysIn;
  const got = r.sibW === null ? null : r.lastW / r.sibW;
  const proRated = got === null || Math.abs(got - want) <= 0.01;
  const parts = [
    `span ends ${r.hiISO}, wanted ${wantHi} (today ${r.today}, newest note ` +
      `${r.newest || "none"}, ${r.lastKey} ends ${r.monthEndISO})`,
    `right edge at ${r.edgeX.toFixed(1)}px of ${r.w.toFixed(1)}px`,
    `${r.lastKey} takes ${(r.lastShareOfYear * 100).toFixed(2)}% of ${r.lastKey.slice(0, 4)}'s ` +
      `width (${r.lastPx.toFixed(1)}px)`,
    r.sibW === null
      ? `${r.lastKey} is the only month in ${r.lastKey.slice(0, 4)} -- no complete sibling to compare against`
      : `${r.lastKey} draws ${(got * 100).toFixed(1)}% of a complete month in the same year, ` +
        `wanted ${(want * 100).toFixed(1)}% (${elapsed}/${r.daysIn} days reached)` +
        (elapsed === r.daysIn
          ? " -- VACUOUS on this vault: its last month is already over, so the pro-rating has nothing to do here"
          : ""),
  ];
  if (!notFuture) parts.push("<- THE SPAN ENDS IN THE FUTURE");
  if (!reachesNewest) parts.push("<- THE NEWEST NOTE IS PAST THE RIGHT EDGE");
  if (!rightDay) parts.push("<- THE SPAN DOES NOT END ON THE DAY IT REACHES");
  if (!edgeAtEnd) parts.push("<- dateSpan.hi IS NOT AT THE STRIP'S RIGHT EDGE");
  if (!proRated) parts.push("<- THE MONTH IN PROGRESS IS NOT PRO-RATED BY ITS ELAPSED DAYS");
  return { ok: notFuture && reachesNewest && rightDay && edgeAtEnd && proRated,
           detail: parts.join("; ") };
}, { on: "all" });

check("compact axis: the settings-panel toggle actually flips the live state", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var gear = document.querySelector("#vg-gear");
    if (!gear || gear.hidden) return { noGear: true };
    gear.click();
    var before = document.querySelector("#vg-opt-compactAxis");
    if (!before) return { noButton: true };
    var beforePressed = before.getAttribute("aria-pressed"), beforeState = __vg.compactAxis;
    before.click();
    var after = document.querySelector("#vg-opt-compactAxis");
    var afterPressed = after && after.getAttribute("aria-pressed"), afterState = __vg.compactAxis;
    // Restore, and close the panel again, so the check leaves no trace on the page.
    if (after && afterState !== beforeState) after.click();
    gear.click();
    return { beforePressed: beforePressed, beforeState: beforeState,
             afterPressed: afterPressed, afterState: afterState };
  })()`);
  if (r.noGear) return { ok: false, detail: "no #vg-gear on this build -- standalone only" };
  if (r.noButton) {
    return { ok: false, detail: "gear opened but #vg-opt-compactAxis was not found -- the " +
      "rendered row id and the $() lookup setCompactAxis uses have drifted apart again" };
  }
  const flipped = r.afterState !== r.beforeState && r.afterPressed !== r.beforePressed;
  // github#151
  await storeBack(p, storedWas);
  return {
    ok: flipped,
    detail: `clicking the row: state ${r.beforeState}->${r.afterState}, aria-pressed ` +
      `${r.beforePressed}->${r.afterPressed}`,
  };
});

// github#3
check("colour unlinked by folder: the settings-panel toggle actually flips the live state", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var gear = document.querySelector("#vg-gear");
    if (!gear || gear.hidden) return { noGear: true };
    gear.click();
    var before = document.querySelector("#vg-opt-unlinkedByFolder");
    if (!before) return { noButton: true };
    var beforePressed = before.getAttribute("aria-pressed"), beforeState = __vg.unlinkedByFolder;
    before.click();
    var after = document.querySelector("#vg-opt-unlinkedByFolder");
    var afterPressed = after && after.getAttribute("aria-pressed"), afterState = __vg.unlinkedByFolder;
    if (after && afterState !== beforeState) after.click();
    gear.click();
    return { beforePressed: beforePressed, beforeState: beforeState,
             afterPressed: afterPressed, afterState: afterState };
  })()`);
  if (r.noGear) return { ok: false, detail: "no #vg-gear on this build -- standalone only" };
  if (r.noButton) {
    return { ok: false, detail: "gear opened but #vg-opt-unlinkedByFolder was not found -- the " +
      "rendered row id and the $() lookup setUnlinkedByFolder uses have drifted apart" };
  }
  // github#112
  await settle(p);
  const flipped = r.afterState !== r.beforeState && r.afterPressed !== r.beforePressed;
  // github#151
  await storeBack(p, storedWas);
  return {
    ok: flipped,
    detail: `clicking the row: state ${r.beforeState}->${r.afterState}, aria-pressed ` +
      `${r.beforePressed}->${r.afterPressed}`,
  };
});

// github#3
check("colour unlinked notes by folder: the settings-panel toggle actually flips the live state", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var gear = document.querySelector("#vg-gear");
    if (!gear || gear.hidden) return { noGear: true };
    gear.click();
    var before = document.querySelector("#vg-opt-unlinkedTintByFolder");
    if (!before) return { noButton: true };
    var beforePressed = before.getAttribute("aria-pressed"), beforeState = __vg.unlinkedTintByFolder;
    before.click();
    var after = document.querySelector("#vg-opt-unlinkedTintByFolder");
    var afterPressed = after && after.getAttribute("aria-pressed"), afterState = __vg.unlinkedTintByFolder;
    if (after && afterState !== beforeState) after.click();
    gear.click();
    return { beforePressed: beforePressed, beforeState: beforeState,
             afterPressed: afterPressed, afterState: afterState };
  })()`);
  if (r.noGear) return { ok: false, detail: "no #vg-gear on this build -- standalone only" };
  if (r.noButton) {
    return { ok: false, detail: "gear opened but #vg-opt-unlinkedTintByFolder was not found -- the " +
      "rendered row id and the $() lookup setUnlinkedTintByFolder uses have drifted apart" };
  }
  const flipped = r.afterState !== r.beforeState && r.afterPressed !== r.beforePressed;
  // github#151
  await storeBack(p, storedWas);
  return {
    ok: flipped,
    detail: `clicking the row: state ${r.beforeState}->${r.afterState}, aria-pressed ` +
      `${r.beforePressed}->${r.afterPressed}`,
  };
});

check("compact axis: the view-level icon actually flips the live state, and persists", async (p) => {
  // github#151 -- first writer of store.settings; snapshot and restore
  const storedWas = await storeSnap(p);
  // github#23
  const r = await p.j(`(function(){
    var btn = document.querySelector("#vg-compact");
    if (!btn) return { noButton: true };
    var beforePressed = btn.getAttribute("aria-pressed"), beforeState = __vg.compactAxis;
    var persisted = null;
    btn.click();
    var afterPressed = btn.getAttribute("aria-pressed"), afterState = __vg.compactAxis;
    // Restore, so the check leaves no trace on the page.
    if (afterState !== beforeState) btn.click();
    return { beforePressed: beforePressed, beforeState: beforeState,
             afterPressed: afterPressed, afterState: afterState };
  })()`);
  if (r.noButton) return { ok: false, detail: "no #vg-compact on this build" };
  const flipped = r.afterState !== r.beforeState && r.afterPressed !== r.beforePressed;
  // github#151
  await storeBack(p, storedWas);
  return {
    ok: flipped,
    detail: `clicking the icon: state ${r.beforeState}->${r.afterState}, aria-pressed ` +
      `${r.beforePressed}->${r.afterPressed}`,
  };
});

check("no non-tail split cell holds fewer notes than its band's row depth", async (p) => {
  // github#31
  const r = await p.j(`(function(){
    var cells = __vg.buildWedgePlan(false).cells;
    var tail = __vg.subTailRank;
    var nonTailSplit = cells.filter(function(c){
      // Only cells that actually came from a SPLIT folder carry the \\u0000 separator --
      // an unsplit folder's key is just its own name, and whether THAT is sparse is the
      // folder-level splitFor gate's job, not this one's.
      // The tail rank (the last field) is the pooled tail and is allowed to be sparse --
      // it's the existing, accepted mechanism.
      var parts = c.k.split(String.fromCharCode(0));
      return parts.length >= 2 && +parts.pop() !== tail;
    });
    var sparse = nonTailSplit.filter(function(c){ return c.list.length < c.rows; });
    return { total: cells.length, nonTailSplitCount: nonTailSplit.length,
             sparse: sparse.map(function(c){ return c.k + ":" + c.list.length + "/" + c.rows; }) };
  })()`);
  return {
    ok: r.sparse.length === 0,
    detail: `${r.total} cells at rest, ${r.nonTailSplitCount} non-tail split cells checked; ` +
      `sparse ones: ` + (r.sparse.length ? r.sparse.join(", ") : "none"),
  };
}, { on: "all" });

check("the row-depth gate reads LIVE counts, not the whole-vault tally, under a filter", async (p) => {
  // github#31
  await p.eval(`(function(){
    var lo = __vg.dateSpan.lo, hi = __vg.dateSpan.hi;
    var cut = lo + (hi - lo) * 0.2;
    __vg.setRange(new Date(lo).toISOString().slice(0, 10), new Date(cut).toISOString().slice(0, 10));
  })(); void 0`);
  await settle(p);
  const r = await p.j(`(function(){
    var plan = __vg.buildWedgePlan(true);
    // A two-day window can legitimately leave a fixture with nothing visible at all --
    // buildWedgePlan(true) returns null then (see its own "if (!cells.length) return
    // null" bail-out).
    if (!plan) return { empty: true };
    var tail = __vg.subTailRank;
    var nonTailSplit = plan.cells.filter(function(c){
      var parts = c.k.split(String.fromCharCode(0));
      return parts.length >= 2 && +parts.pop() !== tail;
    });
    var sparse = nonTailSplit.filter(function(c){ return c.list.length < c.rows; });
    return { total: plan.cells.length, nonTailSplitCount: nonTailSplit.length,
             sparse: sparse.map(function(c){ return c.k + ":" + c.list.length + "/" + c.rows; }) };
  })()`);
  await clearRange(p);
  await settle(p);
  if (r.empty) return { ok: true, detail: "nothing visible in the narrowed range on this fixture -- nothing to check" };
  if (!r.nonTailSplitCount) {
    return { ok: true, detail: `${r.total} live cells, none from a split folder under this ` +
      `filter -- vacuous on this fixture, nothing this check could catch here` };
  }
  return {
    ok: r.sparse.length === 0,
    detail: `${r.total} live cells under the narrowed range; sparse non-tail cells: ` +
      (r.sparse.length ? r.sparse.join(", ") : "none"),
  };
}, { on: "all" });

check("undated notes survive every range", async (p) => {
  const r = await p.j(`(function(){
    __vg.setRange("2019-01-01", "2019-01-02");
    var undated = 0, lit = 0;
    __vg.graph.forEachNode(function(id, a){ if (!a.created) undated++; });
    return { undated: undated };
  })()`);
  await settle(p);
  const lit = await p.j(`(function(){ var n = 0;
    __vg.graph.forEachNode(function(id, a){ if (!a.created && (__vg.alpha[id]||0) > 0.004) n++; });
    return n; })()`);
  await clearRange(p);
  return {
    ok: r.undated === 0 || lit === r.undated,
    detail: r.undated === 0
      ? "no undated notes in this vault -- nothing to check"
      : `${lit} of ${r.undated} undated notes lit inside a two-day range`,
  };
});

check("overriding one folder recolours exactly one group", async (p) => {
  const r = await p.j(`(function(){
    var order = __vg.groupOrder();
    var before = {}; order.forEach(function (g) { before[g] = __vg.colorOf(g); });
    // A working folder, not an archive -- archives are deliberately outside the rotation,
    // so they are not the case at risk here.
    var target = null;
    for (var i = 0; i < order.length; i++) {
      if (!__vg.isArchiveGroup(order[i]) && order[i].charAt(0) !== "(") { target = order[i]; break; }
    }
    // Any slot the target is not already on, or the check would assert nothing.
    var slot = __vg.slotOf(target) === "g8" ? "g5" : "g8";
    __vg.setFolderColors({ [target]: slot });
    var after = {}, moved = [];
    order.forEach(function (g) {
      after[g] = __vg.colorOf(g);
      if (before[g] !== after[g]) moved.push(g);
    });
    __vg.setFolderColors({});
    return { target: target, slot: slot, moved: moved, groups: order.length };
  })()`);
  const ok = r.moved.length === 1 && r.moved[0] === r.target;
  return { ok, detail: `${r.target} -> ${r.slot}: ${r.moved.length} of ${r.groups} groups changed` +
                       (ok ? "" : ` (${r.moved.slice(0, 6).join(", ")}${r.moved.length > 6 ? ", ..." : ""})`) };
});

// github#118, design/0004
check("no working group is handed a grey by where it sorts", async (p) => {
  const r = await p.j(`(function(){
    var GREYS = { g11: 1, g12: 1 }, out = [];
    ["folder", "tag"].forEach(function (dim) {
      // github#86 -- groupsOf() runs inDim(), so the off-screen dimension needs no switch
      var rows = __vg.groupsOf(dim);
      var working = rows.filter(function (row) {
        return !__vg.isArchiveGroup(row.name) && row.name.charAt(0) !== "(";
      });
      out.push({ dim: dim, groups: rows.length, working: working.length,
                 greyed: working.filter(function (row) { return GREYS[row.autoSlot]; })
                              .map(function (row) { return row.name; }) });
    });
    return out;
  })()`);
  return {
    ok: r.every((d) => !d.greyed.length),
    detail: r.map((d) => `${d.dim} ${d.working}/${d.groups} working` +
                         (d.greyed.length ? ` -- ${d.greyed.length} greyed by position (` +
                           d.greyed.slice(0, 4).join(", ") + (d.greyed.length > 4 ? ", ..." : "") + ")"
                                          : " -- none greyed")).join("; ")
  };
}, { on: "all" });

// github#50
// github#48
check("a folder keeps its slot across the membership toggle", async (p) => {
  const r = await p.j(`(function(){
    // HOW MANY NOTES THE FLIP MOVES, and the skip test in one number: it is the orphan count
    // either way round, since those are exactly the notes whose group the toggle changes.
    // Reported with the verdict rather than left to be trusted -- a shape where it came back 0
    // would make every comparison below vacuous.
    var orphans = __vg.graph.nodes().filter(function (id) { return __vg.isOrphan(id); }).length;
    if (!orphans) return { skip: true };
    var startOn = __vg.unlinkedByFolder;
    var snap = function () {
      var o = __vg.groupOrder(), s = {};
      o.forEach(function (g) { s[g] = __vg.autoSlotOf(g) + "/" + __vg.slotOf(g); });
      return { order: o, slot: s };
    };
    var a = snap();
    __vg.setUnlinkedByFolder(!startOn); var b = snap();
    __vg.setUnlinkedByFolder(startOn);  var c = snap();

    // Named per direction, because "6 disturbed" without which flip did it sends the reader
    // to the wrong half of the change.
    var diff = function (x, y) {
      return {
        lost: x.order.filter(function (g) { return y.order.indexOf(g) < 0; }),
        moved: x.order.filter(function (g) { return y.slot[g] && y.slot[g] !== x.slot[g]; })
      };
    };
    return { groups: a.order.length, notesMoved: orphans, away: diff(a, b), back: diff(a, c) };
  })()`);
  if (r.skip) return { ok: true, detail: "no unlinked notes on this shape, nothing to move" };
  const names = (d) => [].concat(d.lost.map((g) => "lost " + g),
                                 d.moved.map((g) => "renumbered " + g)).join(", ");
  const bad = r.away.lost.length + r.away.moved.length + r.back.lost.length + r.back.moved.length;
  return { ok: bad === 0,
           detail: `${r.groups} groups, ${r.notesMoved} notes moved by the flip, ` +
                   `${bad} groups disturbed` +
                   (bad ? ` -- on the flip: ${names(r.away) || "none"}; once back: ` +
                          `${names(r.back) || "none"}` : "") };
}, { on: "all" });

// github#34
check("a folder's legend row toggles \"hidden by default\" from its context menu", async (p) => {
  // github#151 -- the menu item persists folderShown; click it back
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var g = __vg.groupOrder().filter(function (x) { return x.charAt(0) !== "("; })[0];
    var hiddenByDefault = function (x) {
      return typeof __vg.folderShown[x] === "boolean" ? !__vg.folderShown[x] : __vg.isArchiveGroup(x);
    };
    var startShown = !hiddenByDefault(g);
    var liveHiddenBefore = !!(__vg.state.hidden.folder || {})[g];   // to restore exactly, below

    var row = document.querySelector('[data-g="' + g.replace(/"/g, '\\\\"') + '"]');
    var rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
    var menu = document.querySelector('[id$="ctxmenu"]');
    var visBtn = menu && !menu.hidden ? menu.querySelector("[data-vis]") : null;
    var openedOk = !!visBtn;
    var pressedBefore = openedOk ? visBtn.getAttribute("aria-pressed") : null;
    if (visBtn) visBtn.click();
    var closedAfter = menu.hidden;

    var defaultFlipped = hiddenByDefault(g) === startShown;   // was hidden -> shown, or back
    var rowAfter = document.querySelector('[data-g="' + g.replace(/"/g, '\\\\"') + '"]');
    var legendFollowed = rowAfter && rowAfter.getAttribute("aria-pressed") === String(!startShown);
    var settingsEye = document.querySelector('.scr [data-vis="' + g.replace(/"/g, '\\\\"') + '"]');
    var settingsAgrees = settingsEye ? settingsEye.getAttribute("aria-pressed") === String(!startShown) : null;

    // github#113
    var restored = false;
    if (visBtn && rowAfter) {
      rowAfter.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
      var again = menu.hidden ? null : menu.querySelector("[data-vis]");
      if (again) { again.click(); restored = hiddenByDefault(g) !== startShown; }
    }
    var h = __vg.state.hidden.folder || (__vg.state.hidden.folder = {});
    var liveRestored = !!h[g] === liveHiddenBefore;

    return { g: g, startShown: startShown, openedOk: openedOk, pressedBefore: pressedBefore,
             closedAfter: closedAfter, defaultFlipped: defaultFlipped,
             legendFollowed: legendFollowed, settingsAgrees: settingsAgrees,
             restored: restored, liveRestored: liveRestored };
  })()`);
  // github#113
  await settle(p);
  if (!r.restored || !r.liveRestored) {
    return { ok: false, detail: `"${r.g}": the second click did not put the default ` +
      `(${r.restored}) and the live filter (${r.liveRestored}) back where they were` };
  }
  const ok = r.openedOk && r.pressedBefore === String(r.startShown) && r.closedAfter &&
             r.defaultFlipped && r.legendFollowed && r.settingsAgrees !== false;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `"${r.g}" started ${r.startShown ? "shown" : "hidden"} by default; ` +
    `menu opened with the toggle ${r.openedOk ? "present" : "MISSING"} ` +
    `(pressed=${r.pressedBefore}); after click: menu closed=${r.closedAfter}, ` +
    `default flipped=${r.defaultFlipped}, legend followed=${r.legendFollowed}, ` +
    `settings panel agrees=${r.settingsAgrees}` };
}, { on: "all" });

/* ------------------------------------------------------------------------ the hub */

function topByDegree(p, n) {
  return p.j(`(function(){
    var o = []; __vg.graph.forEachNode(function(id){ o.push([id, __vg.graph.degree(id)]); });
    o.sort(function(a,b){ return b[1]-a[1]; });
    return o.slice(0, ${n}).map(function(x){ return x[0]; }); })()`);
}

async function pinN(p, n) {
  await p.eval(`__vg.clearPins(); void 0`);
  const ids = await topByDegree(p, n);
  for (const id of ids) await p.eval(`__vg.pin(${JSON.stringify(id)}); void 0`);
  await settle(p);
  return ids;
}

check("a pinned note leaves no gap in the ring it came from", async (p) => {
  // github#151 -- pinning writes the store; clearPins() leaves the key
  const storedWas = await storeSnap(p);
  const gapOf = () => p.j(`(function(){
    // The busiest group, since a wedge with more notes in it has a tighter spacing and so
    // a missing one shows up more clearly against it.
    var byG = {};
    __vg.graph.forEachNode(function(id, a){
      if ((__vg.alpha[id]||0) < 0.5) return;
      var g = __vg.groupOf(id); (byG[g] || (byG[g] = [])).push([Math.atan2(a.y, a.x), Math.hypot(a.x,a.y)]);
    });
    var best = null;
    Object.keys(byG).forEach(function(g){ if (!best || byG[g].length > byG[best].length) best = g; });
    // One RING of that wedge at a time -- notes on different rows are not neighbours, and
    // mixing them would report the row pitch as an angular gap.
    var rows = {};
    byG[best].forEach(function(pr){ var k = Math.round(pr[1] / 40); (rows[k] || (rows[k] = [])).push(pr[0]); });
    var worst = 0, count = 0;
    Object.keys(rows).forEach(function(k){
      var a = rows[k].slice().sort(function(x,y){ return x-y; });
      if (a.length < 6) return;                 // too few to have a meaningful spacing
      count += a.length;
      var med = [];
      for (var i = 1; i < a.length; i++) med.push(a[i] - a[i-1]);
      med.sort(function(x,y){ return x-y; });
      var m = med[Math.floor(med.length/2)], top = med[med.length-1];
      if (m > 0 && top / m > worst) worst = top / m;
    });
    return { group: best, worst: Math.round(worst*100)/100, notes: count };
  })()`);

  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  const before = await gapOf();
  await pinN(p, 6);
  const after = await gapOf();
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  const ok = after.worst <= before.worst * 1.35 + 0.05;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `worst neighbour gap in ${before.group} (${before.notes} notes): ` +
                       `${before.worst}x median at rest -> ${after.worst}x with 6 pinned` };
}, { on: "all" });

check("the hub's dots shrink as it fills", async (p) => {
  // github#151 -- pinning writes the store; clearPins() leaves the key
  const storedWas = await storeSnap(p);
  const sizeAt = async (n) => {
    const ids = await pinN(p, n);
    return p.j(`(function(){
      var d = __vg.renderer.getNodeDisplayData(${JSON.stringify(ids[0])});
      return Math.round(d.size * 100) / 100; })()`);
  };
  const s1 = await sizeAt(1), s3 = await sizeAt(3), s6 = await sizeAt(6), s13 = await sizeAt(13);
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  const ok = s1 > s3 && s3 > s6 && s6 > s13;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `1 -> ${s1}px, 3 -> ${s3}, 6 -> ${s6}, 13 -> ${s13}` +
                       (ok ? " (monotonic)" : "  NOT MONOTONIC") };
}, { on: "all" });

// github#35
check("a soloed hub-adjacent note stays inside the hub's own radius", async (p) => {
  const r = await p.j(`(function(){
    var order = __vg.groupOrder().slice();
    var counts = {};
    __vg.graph.forEachNode(function(id, a){ counts[a.folder] = (counts[a.folder] || 0) + 1; });
    var a0 = __vg.renderer.graphToViewport({ x: 0, y: 0 });
    var b0 = __vg.renderer.graphToViewport({ x: 160, y: 0 });
    var perPx = 160 / Math.hypot(b0.x - a0.x, b0.y - a0.y);

    var tried = [], hits = [];
    for (var i = 0; i < order.length; i++) {
      var g = order[i];
      var h = {};
      order.forEach(function (n) { h[n] = (n !== g); });
      __vg.state.hidden.folder = h; __vg.syncAlpha(); __vg.applyLayout(false);
      var dd = __vg.debugDump();
      var nIn = dd.bands.inner ? dd.bands.inner.notes : 0;
      tried.push(g + ":" + nIn);
      if (nIn !== 1) continue;
      var best = null;
      __vg.graph.forEachNode(function(id, a){
        if ((__vg.alpha[id] || 0) < 0.999) return;
        var rr = Math.hypot(a.x, a.y);
        if (!best || rr < best.r) best = { id: id, r: rr };
      });
      var d = __vg.renderer.getNodeDisplayData(best.id);
      var dotR = __vg.renderer.scaleSize(d.size) * perPx;
      hits.push({ g: g, notes: counts[g], hubR: best.r, dotR: dotR, frac: dotR / best.r });
    }

    __vg.state.hidden.folder = {}; __vg.syncAlpha(); __vg.applyLayout(false);
    if (!hits.length) return { hit: false, tried: tried };
    hits.sort(function (x, y) { return y.frac - x.frac; });
    var w = hits[0];
    return { hit: true, folder: w.g, notes: w.notes, hubR: Math.round(w.hubR),
             dotR: Math.round(w.dotR * 100) / 100, frac: w.frac, nHits: hits.length };
  })()`);
  await settle(p);
  if (!r.hit) {
    return { ok: true, detail: `NOT ASSERTED: no folder on this vault solos down to a single ` +
                                `inner-band note -- tried ${r.tried.join(", ")}` };
  }
  const ok = r.frac <= 0.15;
  return { ok, detail: `worst of ${r.nHits} folder(s) that solo to 1 note alone in the inner ` +
                       `band: "${r.folder}" (${r.notes} notes) at radius ${r.hubR} -- dot ` +
                       `radius ${r.dotR}, ${(r.frac * 100).toFixed(1)}% of the hub's own radius ` +
                       `(must be <=15%)` };
}, { on: "all" });

check("the mark yields to the hub and comes back", async (p) => {
  // github#151 -- pinning writes the store; clearPins() leaves the key
  const storedWas = await storeSnap(p);
  const markOn = () => p.j(`(function(){
    var el = document.querySelector("#vg-logo");
    return { hidden: !!el.hidden, opacity: getComputedStyle(el).opacity }; })()`);
  const FADE = 500;
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  await sleep(FADE);
  const rest = await markOn();
  await pinN(p, 3);
  await sleep(FADE);
  const held = await markOn();
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  await sleep(500);
  const back = await markOn();
  const ok = Number(rest.opacity) > 0.5 && Number(held.opacity) < 0.05 &&
             Number(back.opacity) > 0.5 && !held.hidden;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `opacity ${rest.opacity} at rest -> ${held.opacity} with 3 pinned ` +
                       `(hidden=${held.hidden}, must be false) -> ${back.opacity} cleared` };
}, { clock: "real" });

check("a pin hidden by a filter is skipped, not released", async (p) => {
  // github#151 -- pinning writes the store; clearPins() leaves the key
  const storedWas = await storeSnap(p);
  await pinN(p, 3);
  const before = await p.j(`__vg.pinned().length`);
  const drawnNow = () => p.j(`(function(){ var n = 0;
    __vg.pinned().forEach(function(id){ if ((__vg.alpha[id]||0) > 0.5) n++; }); return n; })()`);
  const drawnRest = await drawnNow();
  await p.eval(`__vg.setRange("2019-01-01", "2019-01-02"); void 0`);
  await settle(p);
  const whileHidden = await p.j(`__vg.pinned().length`);
  const drawnHidden = await drawnNow();
  await clearRange(p);
  const after = await p.j(`__vg.pinned().length`);
  const drawnBack = await drawnNow();
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  const ok = whileHidden === before && after === before &&
             drawnHidden < drawnRest && drawnBack === drawnRest;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `${before} pinned: ${drawnRest} drawn at rest -> ${drawnHidden} while ` +
                       `filtered out (still ${whileHidden} held) -> ${drawnBack} back, ` +
                       `${after} held` };
}, { on: "all" });

// github#209
const PIN_LINKS_JS = `
  window.__pl = {
    ui: function () { var b = document.getElementById("vg-pinlinks");
      return b ? { pressed: b.getAttribute("aria-pressed"), disabled: b.disabled } : null; },
    click: function () { var b = document.getElementById("vg-pinlinks"); if (b) b.click(); },
    drawn: function () { var out = [];
      __vg.graph.forEachNode(function (id) { if ((__vg.alpha[id] || 0) > 0.999) out.push(id); });
      return out.sort(); },
    want: function (all) { var on = {}, set = {}, idOf = {}, near = {}, d = __vg.data();
      all.forEach(function (id) { on[id] = 1; });
      __vg.graph.forEachNode(function (id, a) { idOf[a.path] = id; });
      d.edges.forEach(function (e) {
        var a = idOf[d.nodes[e.s].id], b = idOf[d.nodes[e.t].id];
        (near[a] || (near[a] = [])).push(b); (near[b] || (near[b] = [])).push(a);
      });
      __vg.pinned().forEach(function (p) {
        if (on[p]) set[p] = 1;
        (near[p] || []).forEach(function (o) { if (on[o]) set[o] = 1; });
      });
      return Object.keys(set).sort(); },
    same: function (a, b) { return a.length === b.length && a.every(function (v, i) { return v === b[i]; }); },
    pinPx: function () { return __vg.pinned().map(function (id) {
      return __vg.renderer.scaleSize(__vg.renderer.getNodeDisplayData(id).size); }); },
    floor: function () { return __vg.dotWhy(__vg.graph.nodes()[0]).countFloorPx; }
  };`;

check("linked to pins keeps the pins and their direct links, inside the locked rings", async (p) => {
  const storedWas = await storeSnap(p);
  await p.eval(PIN_LINKS_JS);
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  const idle = await p.j(`__pl.ui()`);
  await p.eval(`__pl.click(); void 0`);
  await settle(p);
  const r0 = await p.j(`(function(){ return { all: __pl.drawn(), lock: JSON.stringify(__vg.geomLock),
    live: __vg.pinLinksLive(), filtered: __vg.filterOn() }; })()`);
  const ids = await pinN(p, 2);
  const armed = await p.j(`__pl.ui()`);
  const pinRest = await p.j(`__pl.pinPx()`);
  await p.eval(`__pl.click(); void 0`);
  await settle(p);
  const pinOn = await p.j(`__pl.pinPx()`);
  const pinGrow = Math.max(...pinOn.map((v, i) => Math.abs(v - pinRest[i])));
  const all = JSON.stringify(r0.all);
  const two = await p.j(`(function(){ var d = __pl.drawn(), w = __pl.want(${all});
    var floor = __pl.floor(), want = Math.min(7.5, 1.5 + 0.7 * Math.log2(${r0.all.length} / Math.max(1, d.length)));
    return { ui: __pl.ui(), n: d.length, wantN: w.length, same: __pl.same(d, w), live: __vg.pinLinksLive(),
             filtered: __vg.filterOn(), lock: JSON.stringify(__vg.geomLock) === ${JSON.stringify(r0.lock)},
             floor: +floor.toFixed(4), floorWant: +want.toFixed(4), floorOff: Math.abs(floor - want) }; })()`);
  // github#209 -- the cascade landed where a fresh relayout puts it
  await p.eval(LIVE_JS);
  const parity = await p.j(`(function(){ var a = window.__live.snap();
    __vg.syncAlpha(); __vg.applyLayout(false); __vg.applyLayout(false); __vg.renderer.refresh();
    return window.__live.drift(a, window.__live.snap()); })()`);
  await p.eval(`__vg.pin(${JSON.stringify(ids[1])}); void 0`);
  await settle(p);
  const one = await p.j(`(function(){ var d = __pl.drawn(), w = __pl.want(${all});
    return { n: d.length, wantN: w.length, same: __pl.same(d, w) }; })()`);
  await p.eval(`__pl.click(); void 0`);
  await settle(p);
  const off = await p.j(`(function(){ var d = __pl.drawn();
    return { ui: __pl.ui(), same: __pl.same(d, ${all}), n: d.length, live: __vg.pinLinksLive() }; })()`);
  await p.eval(`__pl.click(); void 0`);
  await settle(p);
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  const cleared = await p.j(`(function(){ var d = __pl.drawn();
    return { ui: __pl.ui(), same: __pl.same(d, ${all}), n: d.length, live: __vg.pinLinksLive() }; })()`);
  await storeBack(p, storedWas);
  const ok = !!idle && idle.disabled && idle.pressed === "false" && !r0.live && !r0.filtered &&
             !!armed && !armed.disabled && armed.pressed === "false" &&
             two.ui.pressed === "true" && two.live && two.filtered && two.same && two.n < r0.all.length &&
             two.lock && two.floorOff < 1e-6 && parity.moved === 0 && parity.worstSize < 0.02 &&
             pinOn.length === 2 && pinGrow < 0.05 &&
             one.same && one.n <= two.n &&
             off.same && !off.live && off.ui.pressed === "false" &&
             cleared.same && !cleared.live && cleared.ui.pressed === "false" && cleared.ui.disabled;
  return { ok, detail: `idle ${JSON.stringify(idle)}, a click with nothing pinned left ${r0.all.length} drawn; ` +
                       `two pins: ${two.n} drawn (want ${two.wantN}${two.same ? "" : ", NOT THE SAME SET"}), ` +
                       `rings ${two.lock ? "locked" : "MOVED"}, floor ${two.floor}px (want ${two.floorWant}), ` +
                       `pins ${pinRest.map((v) => v.toFixed(1)).join("/")}px -> ${pinOn.map((v) => v.toFixed(1)).join("/")}px, ` +
                       `a fresh layout moves ${parity.moved}, resizes by ${parity.worstSize}px at most; ` +
                       `one pin: ${one.n} (want ${one.wantN}); off: ${off.n}; on, then pins cleared: ` +
                       `${cleared.n}, toggle ${JSON.stringify(cleared.ui)}` };
}, { on: "all" });

// github#209
check("linked to pins: no dot outgrows its two resting sizes and no pin grows, walking on and off", async (p) => {
  const storedWas = await storeSnap(p);
  await p.eval(PIN_LINKS_JS);
  await pinN(p, 2);
  await p.eval(`window.__plw = { sizes: function () { var out = {};
      __vg.graph.forEachNode(function (id) { var d = __vg.renderer.getNodeDisplayData(id);
        if (d && !d.hidden && (__vg.alpha[id] || 0) > 0.004) out[id] = __vg.renderer.scaleSize(d.size); });
      return out; },
    walk: function (on) { return new Promise(function (done) {
      var peak = {}, frames = 0, t0 = performance.now();
      __vg.setPinLinks(on);
      (function tick() { var s = window.__plw.sizes(); frames++;
        for (var k in s) if (!(s[k] <= peak[k])) peak[k] = s[k];
        if ((frames > 3 && !__vg.demo.busy()) || performance.now() - t0 > 15000) done({ peak: peak, frames: frames });
        else requestAnimationFrame(tick); })(); }); } }; void 0`);
  await p.eval(`window.__plw.restOff = window.__plw.sizes(); void 0`);
  await p.eval(`window.__plw.walk(true).then(function (r) { window.__plw.on = r; }); void 0`);
  for (let i = 0; i < 80 && !(await p.j(`!!window.__plw.on`)); i++) await sleep(250);
  await settle(p);
  await p.eval(`window.__plw.restOn = window.__plw.sizes(); void 0`);
  await p.eval(`window.__plw.walk(false).then(function (r) { window.__plw.off = r; }); void 0`);
  for (let i = 0; i < 80 && !(await p.j(`!!window.__plw.off`)); i++) await sleep(250);
  await settle(p);
  const r = await p.j(`(function(){ var w = window.__plw, pins = __vg.pinned(), worst = 0, who = "", pinWorst = 0;
    if (!w.on || !w.off) return { stuck: true };
    [w.on, w.off].forEach(function (walk) {
      Object.keys(walk.peak).forEach(function (id) {
        var a = w.restOff[id], b = w.restOn[id], rest = Math.max(a || 0, b || 0);
        if (pins.indexOf(id) >= 0) { pinWorst = Math.max(pinWorst, walk.peak[id] - (a || 0)); return; }
        var over = walk.peak[id] / Math.max(rest, 1e-6);
        if (over > worst) { worst = over; who = id; }
      });
    });
    return { frames: [w.on.frames, w.off.frames], worst: +worst.toFixed(4), who: who, pinWorst: +pinWorst.toFixed(3),
             shown: [Object.keys(w.restOff).length, Object.keys(w.restOn).length] }; })()`);
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  await storeBack(p, storedWas);
  if (r.stuck) return { ok: false, detail: "a walk never finished" };
  const ok = r.worst <= 1.05 && r.pinWorst <= 0.05;
  return { ok, detail: `${r.shown[0]} -> ${r.shown[1]} -> ${r.shown[0]} drawn over ${r.frames.join(" + ")} frames; ` +
                       `worst dot ${r.worst}x the larger of its two rests (bound 1.05), ` +
                       `pins grew by ${r.pinWorst}px at most (bound 0.05)` };
}, { on: WALK, clock: "real" });

// github#209
check("linked to pins survives a live rebuild, and takes in a note that links to a pin", async (p) => {
  const storedWas = await storeSnap(p);
  await settle(p);
  await p.eval(PIN_LINKS_JS);
  await p.eval(LIVE_JS);
  await pinN(p, 1);
  await p.eval(`__vg.setPinLinks(true); void 0`);
  await settle(p);
  const before = await p.j(`__pl.drawn().length`);
  const r = await p.j(`(function(){
    window.__live.orig = window.__live.clone();
    var d = window.__live.withOneMore("__live/Zz Pin Link Probe.md");
    var res = __vg.applyData(d);
    var probe = null;
    __vg.graph.forEachNode(function (i, a) { if (a.path === "__live/Zz Pin Link Probe.md") probe = i; });
    return { res: res, probe: probe };
  })()`);
  await settle(p);
  const lone = await p.j(`(function(){ var probe = ${JSON.stringify(r.probe)};
    return { live: __vg.pinLinksLive(), ui: __pl.ui(), n: __pl.drawn().length,
             probeShown: probe !== null && (__vg.alpha[probe] || 0) > 0.004 }; })()`);
  const r2 = await p.j(`(function(){
    var d = JSON.parse(JSON.stringify(window.__live.orig));
    var host = d.nodes[Math.floor(d.nodes.length / 2)];
    d.nodes.push({ id: "__live/Zz Pin Link Probe.md", label: "Zz Pin Link Probe", folder: host.folder,
                   dirs: (host.dirs || []).slice(), sub: host.sub || "", type: "note",
                   tags: [], created: host.created, touched: host.touched, words: 0, deg: 0 });
    var pinPath = __vg.graph.getNodeAttribute(__vg.pinned()[0], "path"), at = -1;
    d.nodes.forEach(function (n, i) { if (n.id === pinPath) at = i; });
    d.nodes[d.nodes.length - 1].deg = 1;
    d.edges.push({ s: d.nodes.length - 1, t: at, w: 1 });
    var res = __vg.applyData(d);
    return { res: res, at: at };
  })()`);
  await settle(p);
  const linked = await p.j(`(function(){ var probe = null;
    __vg.graph.forEachNode(function (i, a) { if (a.path === "__live/Zz Pin Link Probe.md") probe = i; });
    return { live: __vg.pinLinksLive(), n: __pl.drawn().length,
             probeShown: probe !== null && (__vg.alpha[probe] || 0) > 0.999 }; })()`);
  // github#209 -- pins first: a rebuild retakes the ring lock
  await p.eval(`__vg.clearPins(); void 0`);
  await settle(p);
  const after = await p.j(`__vg.pinLinksLive()`);
  await p.j(`__vg.applyData(window.__live.orig)`);
  await settle(p);
  await storeBack(p, storedWas);
  const ok = r.res.applied && lone.live && lone.ui.pressed === "true" && !lone.probeShown &&
             lone.n === before && r2.res.applied && r2.at >= 0 && linked.live && linked.probeShown &&
             linked.n === before + 1 && !after;
  return { ok, detail: `${before} drawn with one pin; an unlinked arrival: ${r.res.applied ? "applied" : "REFUSED " + r.res.reason}, ` +
                       `filter ${lone.live ? "kept" : "LOST"}, ${lone.n} drawn, arrival ${lone.probeShown ? "SHOWN" : "hidden"}; ` +
                       `linked to the pin: ${linked.n} drawn, arrival ${linked.probeShown ? "shown" : "HIDDEN"}; ` +
                       `cleared: filter ${after ? "STILL ON" : "off"}` };
}, { on: "all", leaves: ["vg.shown", "press.vg-legend"] });

// github#12 -- PIN_MAX in src/page.js; a change there changes this
const PIN_MAX = 13;

// github#143
let pinBuilds = null;
function pinIdentityBuilds() {
  if (pinBuilds) return pinBuilds;
  pinBuilds = (async () => {
    const root = mkdtempSync(join(tmpdir(), "vg-smoke-pins-"));
    process.on("exit", () => { try { rmSync(root, { recursive: true, force: true }); } catch {} });
    const B = "# B\n\nA link to [[Missing]] and to [[C]].\n";
    const C = "# C\n\nBack to [[B]].\n";
    const build = (label, notes) => {
      // github#143 -- one vault NAME, so both builds read the same settings key
      const dir = join(root, label, "pin-vault");
      mkdirSync(join(dir, ".obsidian"), { recursive: true });
      for (const [name, body] of notes) writeFileSync(join(dir, name), body);
      const out = join(root, label + ".html");
      const b = spawnSync(process.execPath,
                          [join(HERE, "..", "src", "build-graph.mjs"),
                           "--vault", dir, "--out", out, "--ghosts"],
                          { encoding: "utf8" });
      if (b.status !== 0) throw new Error("build-graph.mjs failed on " + label + ":\n" + (b.stderr || ""));
      return pathToFileURL(out).href + "?rest";
    };
    return {
      // github#143 -- the ticket's own reproduction: B.md is id "0" here
      before: build("before", [["B.md", B], ["C.md", C]]),
      // github#143 -- A.md inserted ahead of it, and enough notes to pass PIN_MAX
      after: build("after", [["A.md", "# A\n\nTo [[B]].\n"], ["B.md", B], ["C.md", C]].concat(
        Array.from({ length: 16 }, (_, i) => [`N${String(i).padStart(2, "0")}.md`, `# N${i}\n\nTo [[B]].\n`]))),
    };
  })();
  return pinBuilds;
}

// github#143
// github#151 -- leaves cam.ratio: a re-mount derives its own FIT_RATIO
check("a pin is stored by the note's path, not by its position", async (p, ctx) => {
  // github#151 -- first writer of store.settings; snapshot and restore
  const storedWas = await storeSnap(p);
  const home = await p.eval("location.href");
  const READY = "!!(window.__vg && __vg.heat && __vg.state.until === null)";
  const goto = async (url, budget) => {
    await p.send("Page.navigate", { url });
    for (const until = Date.now() + budget; ;) {
      const ok = await p.eval(`location.href === ${JSON.stringify(url)} && ${READY}`).catch(() => false);
      if (ok) return true;
      if (Date.now() > until) return false;
      await sleep(200);
    }
  };
  const PATHS = `(function(){ var m = {};
    __vg.graph.forEachNode(function (id, a) { m[id] = a.path; }); return m; })()`;
  const v = await pinIdentityBuilds();
  const mark = ctx.errors.length;
  let one = null, two = null, live = null, back = false, why = "";
  try {
    if (!(await goto(v.before, 20000))) why = "the two-note build never came up";
    if (!why) {
      one = await p.j(`(function(){
        var pathOf = ${PATHS}, byPath = {};
        for (var k in pathOf) byPath[pathOf[k]] = k;
        __vg.clearPins();
        __vg.pin(byPath["B.md"]);
        __vg.pin(byPath["ghost:Missing"]);
        var live = false;
        try { window.localStorage.setItem("vg-probe", "1");
              live = window.localStorage.getItem("vg-probe") === "1";
              window.localStorage.removeItem("vg-probe"); } catch (e) { live = false; }
        return { bId: byPath["B.md"], live: live,
                 paths: __vg.pinned().map(function (i) { return pathOf[i]; }),
                 stored: __vg.pinsStored() };
      })()`);
      if (!(await goto(v.after, 25000))) why = "the rebuild never came up";
    }
    if (!why) {
      two = await p.j(`(function(){
        var pathOf = ${PATHS}, byPath = {};
        for (var k in pathOf) byPath[pathOf[k]] = k;
        var all = Object.keys(byPath), marker = __vg.pinsStored()[0];
        var name = function (ids) { return ids.map(function (i) { return pathOf[i]; }); };
        return {
          seeded: name(__vg.pinned()),
          carried: name(__vg.pinsFrom(${JSON.stringify(one.stored)})),
          bId: byPath["B.md"], ordinalNames: pathOf[${JSON.stringify(one.bId)}],
          legacy: __vg.pinsFrom([${JSON.stringify(one.bId)}]).length,
          unknown: __vg.pinsFrom([marker, "Nope.md"]).length,
          deduped: name(__vg.pinsFrom([marker, "B.md", "B.md", "C.md"])),
          capped: __vg.pinsFrom([marker].concat(all)).length,
          nodes: all.length
        };
      })()`);
      // github#143 -- the other boundary: a live rebuild that drops a pinned note
      await p.eval(LIVE_JS);
      live = await p.j(`(function(){
        var byPath = {};
        __vg.graph.forEachNode(function (id, a) { byPath[a.path] = id; });
        __vg.clearPins(); __vg.pin(byPath["B.md"]); __vg.pin(byPath["C.md"]);
        var nodes = __vg.data().nodes, at = -1;
        for (var i = 0; i < nodes.length; i++) if (nodes[i].id === "B.md") at = i;
        var res = __vg.applyData(window.__live.without(at));
        return { applied: !!res.applied, host: (function(){
          try { return JSON.parse(window.localStorage.getItem("vault-graph:settings:pin-vault") || "{}").pinned || []; }
          catch (e) { return null; }
        })() };
      })()`);
    }
  } finally {
    ctx.errors.splice(mark);
    // github#105 -- home is ?rest: a full re-mount, the size of the fixture
    back = await goto(home, 30000);
    // github#143 -- leave the fixture's own store as this check found it
    // github#151 -- and its camera: clearing the pins re-fits the disc
    if (back) { await p.eval(`__vg.clearPins(); void 0`); await settle(p); await camReset(p); }
    // github#151 -- restores the FIXTURE page's store, after coming home
    await storeBack(p, storedWas);
  }
  if (why) return { ok: false, detail: why };
  const want = ["B.md", "ghost:Missing"];
  const same = (a) => a.join("|") === want.join("|");
  // github#143 -- pruning a dropped pin must write the FORMAT, not the raw ids
  const pruned = !one.live || !live.host ||
                 (live.applied && live.host.length === 2 && live.host[0] === one.stored[0] &&
                  live.host[1] === "C.md");
  const ok = pruned && same(one.paths) && same(two.carried) && (!one.live || same(two.seeded)) &&
             one.stored.length === 3 && one.stored[1] === "B.md" && one.stored[2] === "ghost:Missing" &&
             two.bId !== one.bId && two.ordinalNames === "A.md" &&
             two.legacy === 0 && two.unknown === 0 &&
             two.deduped.join("|") === "B.md|C.md" && two.capped === PIN_MAX && two.nodes > PIN_MAX &&
             back;
  return { ok, detail:
    `pinned [${one.paths}] in the 2-note build -> stored [${one.stored.slice(1)}]; ` +
    `reopened the rebuild (B.md ${one.bId} -> ${two.bId}, ${one.bId} now names ${two.ordinalNames}) ` +
    `with [${two.carried}] carried` +
    (one.live ? ` and [${two.seeded}] restored through localStorage` : "; localStorage blocked, not asserted") +
    `; a version-1 store restores ${two.legacy}, an unknown path ${two.unknown}, ` +
    `[B,B,C] dedupes to [${two.deduped}], ${two.nodes} paths cap at ${two.capped}; ` +
    (one.live && live.host
      ? `a live rebuild dropping a pinned B.md left the host holding ${JSON.stringify(live.host)}`
      : "the host's store was unreadable, pruning not asserted") +
    (back ? "" : "; DID NOT GET BACK to the fixture") };
}, { leaves: ["cam.ratio"] });

// github#3
// github#3
check("every unlinked note wears the (unlinked) swatch", async (p) => {
  const r = await p.j(`(function(){
    // BOTH toggles forced off: unlinkedByFolder (membership) so notes are actually
    // standing in this group at all, and unlinkedTintByFolder (colour, github#3 re-read
    // again) so the flat-swatch behaviour this check guards is what's actually active
    // rather than each unlinked note wearing its own folder's tint while still in the
    // group. Defensive on the second even though it defaults off -- explicit beats
    // depending on every other check to have cleaned up after itself.
    var startOn = __vg.unlinkedByFolder, startTint = __vg.unlinkedTintByFolder;
    if (startOn) __vg.setUnlinkedByFolder(false);
    if (startTint) __vg.setUnlinkedTintByFolder(false);
    var g = __vg.graph, rd = __vg.renderer, sw = String(__vg.colorOf("(unlinked)")).toLowerCase();
    // THE PAGE'S OWN PREDICATE, not graph.degree: in a budgeted vault the graph carries only
    // the strongest share of the web, so degree-0 there includes thousands of linked notes
    // whose links happen to be trimmed at rest -- measured, 281 of them wearing their folder
    // colour, which is correct behaviour failing a check that asked the wrong question.
    var ids = g.nodes().filter(function (id) { return __vg.isOrphan(id); });
    var cols = ids.map(function (id) { return String(rd.getNodeDisplayData(id).color).toLowerCase(); });
    var result = { swatch: sw, orphans: ids.length,
             match: cols.filter(function (c) { return c === sw; }).length,
             distinct: Object.keys(cols.reduce(function (a, c) { a[c] = 1; return a; }, {})).length };
    if (startTint) __vg.setUnlinkedTintByFolder(true);
    if (startOn) __vg.setUnlinkedByFolder(true);
    return result;
  })()`);
  if (!r.orphans) return { ok: true, detail: "no unlinked notes on this shape, nothing to measure" };
  return { ok: r.match === r.orphans,
           detail: `${r.match} of ${r.orphans} on ${r.swatch}, ${r.distinct} distinct` };
}, { on: "all" });

// github#3
// github#34
check("the (unlinked) row's right-click toggle moves unlinked notes into their folder", async (p) => {
  // github#151 -- the menu item persists unlinkedByFolder; toggle it back
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var g = __vg.graph, rd = __vg.renderer;
    var ids = g.nodes().filter(function (id) { return __vg.isOrphan(id); });
    if (!ids.length) return { skip: true };
    var startOn = __vg.unlinkedByFolder;
    if (startOn) __vg.setUnlinkedByFolder(false);

    var row = document.querySelector('[data-g="(unlinked)"]');
    if (!row) return { skip: true };
    var rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
    var menu = document.querySelector('[id$="ctxmenu"]');
    var byBtn = menu && !menu.hidden ? menu.querySelector("[data-byfolder]") : null;
    var openedOk = !!byBtn;
    var pressedBefore = openedOk ? byBtn.getAttribute("aria-pressed") : null;
    if (byBtn) byBtn.click();
    var closedAfter = menu.hidden;
    var turnedOn = __vg.unlinkedByFolder === true;
    var countAfter = __vg.groupCount("(unlinked)");
    window.__smokeOrphans = { ids: ids, startOn: startOn };
    return { skip: false, ids: ids.length, openedOk: openedOk, pressedBefore: pressedBefore,
             closedAfter: closedAfter, turnedOn: turnedOn, countAfter: countAfter };
  })()`);
  if (r.skip) return { ok: true, detail: "no unlinked notes on this shape, nothing to measure" };
  // github#113, github#86
  await settle(p);
  const paint = await p.j(`(function(){
    var o = window.__smokeOrphans, rd = __vg.renderer;
    // nodeColor(), not a mirrored formula: it is the exact function under test, so this
    // asks "did the paint agree with the function" rather than "did the paint agree with
    // this check's own guess at what the function does."
    var expected = o.ids.map(function (id) { return String(__vg.nodeColor(id)).toLowerCase(); });
    var actual = o.ids.map(function (id) { return String(rd.getNodeDisplayData(id).color).toLowerCase(); });
    var matched = actual.filter(function (c, i) { return c === expected[i]; }).length;
    // Restore exactly, same discipline as the github#34 check above.
    __vg.setUnlinkedByFolder(o.startOn);
    delete window.__smokeOrphans;
    return { matched: matched };
  })()`);
  await settle(p);
  r.matched = paint.matched;
  const ok = r.openedOk && r.pressedBefore === "false" && r.closedAfter &&
             r.turnedOn && r.countAfter === 0 && r.matched === r.ids;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `${r.ids} unlinked notes; menu opened with the toggle ` +
    `${r.openedOk ? "present" : "MISSING"} (pressed=${r.pressedBefore}); after click: ` +
    `menu closed=${r.closedAfter}, toggle turned on=${r.turnedOn}, (unlinked) count after=` +
    `${r.countAfter}, ${r.matched} of ${r.ids} repainted to their folder's tint` };
}, { on: "all" });

// github#3
check("the (unlinked) row's right-click tint toggle recolours notes without moving them", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var g = __vg.graph, rd = __vg.renderer;
    var ids = g.nodes().filter(function (id) { return __vg.isOrphan(id); });
    if (!ids.length) return { skip: true };
    var startOn = __vg.unlinkedByFolder, startTint = __vg.unlinkedTintByFolder;
    if (startOn) __vg.setUnlinkedByFolder(false);      // kept separate, so the button exists
    if (startTint) __vg.setUnlinkedTintByFolder(false); // start from the flat swatch

    var row = document.querySelector('[data-g="(unlinked)"]');
    if (!row) return { skip: true };
    var rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
    var menu = document.querySelector('[id$="ctxmenu"]');
    var tintBtn = menu && !menu.hidden ? menu.querySelector("[data-tint]") : null;
    var openedOk = !!tintBtn;
    var pressedBefore = openedOk ? tintBtn.getAttribute("aria-pressed") : null;
    if (tintBtn) tintBtn.click();
    var closedAfter = menu.hidden;
    var turnedOn = __vg.unlinkedTintByFolder === true;
    // MEMBERSHIP MUST NOT MOVE: the whole point of this being a separate toggle is that
    // colouring in place is not the same as joining -- the count stays exactly what it was.
    var countAfter = __vg.groupCount("(unlinked)");

    var expected = ids.map(function (id) { return String(__vg.nodeColor(id)).toLowerCase(); });
    var actual = ids.map(function (id) { return String(rd.getNodeDisplayData(id).color).toLowerCase(); });
    var matched = actual.filter(function (c, i) { return c === expected[i]; }).length;
    var distinct = Object.keys(actual.reduce(function (a, c) { a[c] = 1; return a; }, {})).length;

    __vg.setUnlinkedTintByFolder(startTint);
    __vg.setUnlinkedByFolder(startOn);

    return { skip: false, ids: ids.length, openedOk: openedOk, pressedBefore: pressedBefore,
             closedAfter: closedAfter, turnedOn: turnedOn, countAfter: countAfter,
             matched: matched, distinct: distinct };
  })()`);
  if (r.skip) return { ok: true, detail: "no unlinked notes on this shape, nothing to measure" };
  const ok = r.openedOk && r.pressedBefore === "false" && r.closedAfter && r.turnedOn &&
             r.countAfter === r.ids && r.matched === r.ids;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `${r.ids} unlinked notes kept separate; menu opened with the toggle ` +
    `${r.openedOk ? "present" : "MISSING"} (pressed=${r.pressedBefore}); after click: ` +
    `menu closed=${r.closedAfter}, toggle turned on=${r.turnedOn}, (unlinked) count still=` +
    `${r.countAfter} (must equal ${r.ids}, not 0 -- membership must not move), ` +
    `${r.matched} of ${r.ids} repainted to their folder's tint, ${r.distinct} distinct` };
}, { on: "all" });

// github#50
// github#50
check("the (unlinked) row opens its menu with no notes in it", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    if (!__vg.graph.nodes().some(function (id) { return __vg.isOrphan(id); })) return { skip: true };
    var startOn = __vg.unlinkedByFolder;
    if (!startOn) __vg.setUnlinkedByFolder(true);      // the default: the group is empty
    var emptyNow = __vg.groupCount("(unlinked)");

    var row = document.querySelector('[data-g="(unlinked)"]');
    var rowFound = !!row;
    // The two controls github#50 drops, and the placeholders that hold their space -- asserted
    // here rather than trusted, since the row's alignment depends on the second one.
    var lgr = row ? row.closest(".lgr") : null;
    var noEye = !!lgr && !lgr.querySelector("[data-eye]") && !!lgr.querySelector(".eye.none");
    var noOnly = !!row && !row.querySelector("[data-only]") && !!row.querySelector(".only.none");
    var dimmed = !!lgr && lgr.classList.contains("lgr-empty");

    var openedOk = false, pressedBefore = null, closedAfter = null, turnedOff = null;
    if (row) {
      var rect = row.getBoundingClientRect();
      row.dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
      var menu = document.querySelector('[id$="ctxmenu"]');
      var byBtn = menu && !menu.hidden ? menu.querySelector("[data-byfolder]") : null;
      openedOk = !!byBtn;
      if (byBtn) {
        pressedBefore = byBtn.getAttribute("aria-pressed");
        byBtn.click();
        closedAfter = menu.hidden;
        turnedOff = __vg.unlinkedByFolder === false;
      }
    }
    if (__vg.unlinkedByFolder !== startOn) __vg.setUnlinkedByFolder(startOn);
    return { empty: emptyNow, rowFound: rowFound, noEye: noEye, noOnly: noOnly, dimmed: dimmed,
             openedOk: openedOk, pressedBefore: pressedBefore, closedAfter: closedAfter,
             turnedOff: turnedOff };
  })()`);
  if (r.skip) return { ok: true, detail: "no unlinked notes on this shape, nothing to empty" };
  const ok = r.rowFound && r.empty === 0 && r.noEye && r.noOnly && r.dimmed &&
             r.openedOk && r.closedAfter === true && r.turnedOff === true;
  // github#151
  await storeBack(p, storedWas);
  // github#186
  await settle(p);
  return { ok, detail: `row ${r.rowFound ? "present" : "MISSING"} at count ${r.empty}, ` +
    `dimmed=${r.dimmed}, eye dropped for a placeholder=${r.noEye}, only dropped for a ` +
    `placeholder=${r.noOnly}; menu ${r.openedOk ? "opened" : "DID NOT OPEN"} ` +
    `(pressed=${r.pressedBefore}), closed=${r.closedAfter}, membership turned back off=` +
    `${r.turnedOff}` };
}, { on: "all" });

// github#3
check("the (unlinked) row's count is parenthesised while kept separate, plain once joined", async (p) => {
  const r = await p.j(`(function(){
    var startOn = __vg.unlinkedByFolder;
    if (startOn) __vg.setUnlinkedByFolder(false);
    var row = document.querySelector('[data-g="(unlinked)"]');
    var ctSeparate = row ? row.closest(".lgr").querySelector(".ct").textContent : null;
    __vg.setUnlinkedByFolder(true);
    var row2 = document.querySelector('[data-g="(unlinked)"]');
    var ctJoined = row2 ? row2.closest(".lgr").querySelector(".ct").textContent : null;
    __vg.setUnlinkedByFolder(startOn);
    return { ctSeparate: ctSeparate, ctJoined: ctJoined };
  })()`);
  const ok = /^\(\d+\)$/.test(r.ctSeparate || "") && /^\d+$/.test(r.ctJoined || "");
  return { ok, detail: `kept separate: "${r.ctSeparate}" (want "(N)"), joined: "${r.ctJoined}" (want "N")` };
}, { on: "all" });

// github#78, design/0006
check("legend count bars scale to the largest visible folder", async (p) => {
  const read = () => p.j(`(function(){
    var order = __vg.graph.order;
    var rows = [].map.call(document.querySelectorAll('#vg-legend .lgr'), function (lgr) {
      var lg = lgr.querySelector('.lg');
      if (!lg) return null;
      var cs = getComputedStyle(lg), g = lg.getAttribute('data-g');
      // github#78 -- no regex: an escape in this template literal never reaches the page
      var declared = cs.getPropertyValue('--vg-share').trim();
      return { g: g, ct: lgr.querySelector('.ct').textContent,
               bar: lg.classList.contains('bar'),
               pct: declared.charAt(declared.length - 1) === '%' ? parseFloat(declared) : null,
               applied: cs.backgroundSize.indexOf('max(') === 0,
               size: cs.backgroundSize, drawn: cs.backgroundImage !== 'none',
               visible: lg.getAttribute('aria-pressed') === 'true',
               title: lgr.querySelector('.ct').getAttribute('title'),
               count: __vg.groupCount(g) };
    }).filter(Boolean);
    return { order: order, rows: rows };
  })()`);

  // github#78, design/0006 -- see changelog-detail
  const settleBars = () => settle(p);

  // github#78
  const basisOf = (rows) => rows
    .filter((r) => r.count > 0 && r.visible && /^\d+$/.test(r.ct))
    .reduce((m, r) => Math.max(m, r.count), 0);

  const base = await read();
  const basis = basisOf(base.rows);
  const wrong = [];
  let barred = 0, full = 0, widest = { g: null, px: 0 }, thinnest = { g: null, px: 1e9 };
  for (const r of base.rows) {
    // github#50, github#3, github#78
    const wantBar = /^\d+$/.test(r.ct) && r.count > 0 && r.visible;
    if (r.bar !== wantBar) {
      wrong.push(`${r.g}: ct "${r.ct}" visible=${r.visible} but bar=${r.bar}`);
      continue;
    }
    if (!wantBar) {
      if (r.drawn || r.size !== "auto") wrong.push(`${r.g}: no-bar row still paints (${r.size})`);
      continue;
    }
    barred++;
    if (r.pct === null || !r.drawn || !r.applied) {
      wrong.push(`${r.g}: barred but size=${r.size} share=${r.pct}`);
      continue;
    }
    const want = Math.min(100, (r.count / basis) * 100);
    if (Math.abs(r.pct - want) > 0.01) {
      wrong.push(`${r.g}: ${r.pct}% declared, ${want.toFixed(3)}% against the largest shown (${basis})`);
    }
    if (Math.abs(r.pct - 100) < 0.01) full++;
    const px = Math.max(1, (r.count / basis) * 217);
    if (px > widest.px) widest = { g: r.g, px };
    if (px < thinnest.px) thinnest = { g: r.g, px };
  }
  if (barred && !full) wrong.push(`no row draws a full bar against a basis of ${basis}`);

  // github#78 -- idempotent: the tree may already be open
  await p.eval(`(function(){ var b = document.querySelectorAll('#vg-legend [data-tw]');
                for (var i = 0; i < b.length; i++) {
                  if (b[i].getAttribute('aria-expanded') !== 'true') b[i].click();
                } })(); void 0`);
  await sleep(300);
  const subs = await p.j(`(function(){
    var img = [].map.call(document.querySelectorAll('#vg-legend .lgs'),
      function (e) { return getComputedStyle(e).backgroundImage; });
    return { n: img.length, drawn: img.filter(function (v) { return v !== 'none'; }).length };
  })()`);
  if (subs.drawn) wrong.push(`${subs.drawn} of ${subs.n} subfolder rows draw a bar`);

  // github#78, design/0006
  const spec = await p.j(`(function(){
    for (var i = 0; i < document.styleSheets.length; i++) {
      var rules;
      try { rules = document.styleSheets[i].cssRules; } catch (e) { continue; }
      for (var j = 0; j < rules.length; j++) {
        var sel = rules[j].selectorText;
        if (sel && sel.indexOf('.lg.bar') >= 0) return sel;
      }
    }
    return null;
  })()`);
  if (!spec) wrong.push("no .lg.bar rule found in any stylesheet");
  else if (spec.indexOf("#") < 0) {
    wrong.push(`the bar rule is "${spec}" -- no id, so a host's background shorthand ` +
               `on .lg:hover ties and wins on order`);
  }

  // github#78
  const biggest = base.rows.filter((r) => r.bar).sort((a, b) => b.count - a.count)[0];
  const sel1 = (attr, g) => `[${attr}="${g.replace(/"/g, '\\"')}"]`;

  let hov = null;
  if (biggest) {
    const box = await p.j(`(function(){
      var el = document.querySelector('${sel1("data-g", biggest.g)}');
      var b = el.getBoundingClientRect();
      return { x: Math.round(b.left + 30), y: Math.round(b.top + b.height / 2) };
    })()`);
    await p.send("Input.dispatchMouseEvent",
                 { type: "mouseMoved", x: box.x, y: box.y, button: "none", clickCount: 0 });
    await sleep(250);
    const h = await p.j(`(function(){
      var el = document.querySelector('${sel1("data-g", biggest.g)}');
      var cs = getComputedStyle(el);
      return { size: cs.backgroundSize, drawn: cs.backgroundImage !== 'none',
               hovered: el.matches(':hover') };
    })()`);
    hov = h.hovered ? (h.drawn && h.size === biggest.size) : null;
    if (h.hovered && !hov) wrong.push(`hovering ${biggest.g} wiped the bar (${h.size})`);
    await p.send("Input.dispatchMouseEvent",
                 { type: "mouseMoved", x: 5, y: 5, button: "none", clickCount: 0 });
    await sleep(150);
  }

  // github#78
  let sel = null, rescaled = null;
  if (biggest) {
    const click = async (attr, g) =>
      p.eval(`document.querySelector('${sel1(attr, g)}').click(); void 0`);
    await click("data-g", biggest.g);
    await settleBars();
    const after = await read();
    const row = after.rows.find((r) => r.g === biggest.g);
    sel = row && row.bar && Math.abs(row.pct - biggest.pct) < 0.001;
    if (!sel) wrong.push(`selecting ${biggest.g} changed its bar (${row && row.size})`);
    await click("data-g", biggest.g);
    await settleBars();

    // github#78, design/0006
    const runnerUp = base.rows.filter((r) => r.bar && r.g !== biggest.g)
      .sort((a, b) => b.count - a.count)[0];
    if (runnerUp) {
      await click("data-eye", biggest.g);
      await settleBars();
      const h2 = await read();
      const basis2 = basisOf(h2.rows);
      const promoted = h2.rows.find((r) => r.g === runnerUp.g);
      const hiddenRow = h2.rows.find((r) => r.g === biggest.g);
      if (hiddenRow && hiddenRow.bar) {
        wrong.push(`hidden ${biggest.g} still draws a bar (${hiddenRow.size})`);
      }
      rescaled = basis2 === runnerUp.count &&
                 promoted && Math.abs(promoted.pct - 100) < 0.01 &&
                 !!hiddenRow && !hiddenRow.bar;
      if (basis2 !== runnerUp.count) {
        wrong.push(`hiding ${biggest.g} left the basis at ${basis2}, wanted ${runnerUp.count}`);
      } else if (!promoted || Math.abs(promoted.pct - 100) > 0.01) {
        wrong.push(`hiding ${biggest.g} did not promote ${runnerUp.g} to a full bar ` +
                   `(${promoted && promoted.pct}%)`);
      }
      await click("data-eye", biggest.g);
      await settleBars();
      const restored = await read();
      if (basisOf(restored.rows) !== basis) {
        wrong.push(`showing ${biggest.g} again left the basis at ${basisOf(restored.rows)}`);
      }
    }
  }

  // github#78
  let onlyState = null;
  if (biggest) {
    const before = await read();
    await p.eval(`(function(){
      var lg = document.querySelector('${sel1("data-g", biggest.g)}');
      var chip = lg && lg.querySelector('[data-only]');
      if (chip) chip.click();
    })(); void 0`);
    await settleBars();
    const only = await read();
    const barred = only.rows.filter((r) => r.bar);
    const full = barred.filter((r) => Math.abs(r.pct - 100) < 0.01);
    onlyState = `${barred.length} barred, ${full.length} at 100%`;
    if (barred.length !== 1 || full.length !== 1 || barred[0].g !== biggest.g) {
      wrong.push(`only ${biggest.g}: ${barred.length} barred row(s) ` +
                 `(${barred.map((r) => r.g).join(", ")}), ${full.length} at 100%`);
    }
    await p.eval(`(function(){
      var all = document.getElementById('vg-allon');
      if (all) all.click();
    })(); void 0`);
    await settleBars();
    const back = await read();
    if (back.rows.filter((r) => r.bar).length !== before.rows.filter((r) => r.bar).length) {
      wrong.push(`showing all again left ${back.rows.filter((r) => r.bar).length} barred, ` +
                 `was ${before.rows.filter((r) => r.bar).length}`);
    }
  }

  // github#50, github#3
  const startOn = await p.eval(`__vg.unlinkedByFolder`);
  await p.eval(`__vg.setUnlinkedByFolder(false); void 0`);
  await settleBars();
  const sep = await read();
  const sepBasis = basisOf(sep.rows);
  let paren = 0;
  for (const r of sep.rows) {
    const wantBar = /^\d+$/.test(r.ct) && r.count > 0 && r.visible;
    if (!wantBar && !r.bar && /^\(\d+\)$/.test(r.ct)) paren++;
    if (r.bar !== wantBar) {
      wrong.push(`kept separate, ${r.g}: ct "${r.ct}" but bar=${r.bar}`);
      continue;
    }
    if (!wantBar) continue;
    const want = Math.min(100, (r.count / sepBasis) * 100);
    if (r.pct === null || !r.applied || Math.abs(r.pct - want) > 0.01) {
      wrong.push(`kept separate, ${r.g}: ${r.pct}% declared, ${want.toFixed(3)}% wanted`);
    }
  }
  await p.eval(`__vg.setUnlinkedByFolder(${startOn}); void 0`);
  await settleBars();

  const titled = base.rows.find((r) => r.g === (biggest && biggest.g));
  return {
    ok: wrong.length === 0 && barred > 0 && paren > 0 && full > 0,
    detail: `${barred} of ${base.rows.length} rows barred, basis ${basis} notes ` +
            `(${JSON.stringify(widest.g)}), ${full} row(s) at a full bar; ` +
            `widest ${widest.px.toFixed(1)}px, thinnest ${thinnest.g} ` +
            `${thinnest.px.toFixed(1)}px (1px floor); ` +
            `${paren} parenthesised row(s) bare while kept separate; ${subs.n} sub rows bare; ` +
            `selection kept it=${sel}, hover kept it=${hov === null ? "no :hover from the harness" : hov}, ` +
            `hiding the largest rescaled the rest and dropped its own bar=${rescaled}; ` +
            `only-this-folder: ${onlyState}; bar rule "${spec}"; ` +
            `title ${JSON.stringify(titled && titled.title)}` +
            (wrong.length ? `  <- ${wrong.join(" | ")}` : "")
  };
  // github#151 -- leaves state.collapsed: every row means every folder
}, { on: "all", leaves: ["state.collapsed", "press.vg-legend"] });

// github#78, design/0006
check("the thinnest count bar survives a hover in pixels, not just in CSS", async (p) => {
  const row = await p.j(`(function(){
    var rows = [].slice.call(document.querySelectorAll('#vg-legend .lg.bar'));
    if (!rows.length) return null;
    rows.sort(function (a, b) {
      return parseFloat(getComputedStyle(a).getPropertyValue('--vg-share')) -
             parseFloat(getComputedStyle(b).getPropertyValue('--vg-share'));
    });
    var lg = rows[0];
    lg.setAttribute('data-floorprobe', '1');
    // github#78 -- earlier checks open the whole tree, so this row can be below the fold;
    // a clip outside the viewport captures nothing and reads as 0px painted.
    lg.scrollIntoView({ block: 'center' });
    var b = lg.getBoundingClientRect();
    if (b.top < 0 || b.bottom > innerHeight) return { offscreen: true, g: lg.getAttribute('data-g') };
    return { g: lg.getAttribute('data-g'),
             col: getComputedStyle(lg).getPropertyValue('--vg-bar').trim(),
             share: getComputedStyle(lg).getPropertyValue('--vg-share').trim(),
             size: getComputedStyle(lg).backgroundSize,
             x: b.left, y: b.top, w: b.width, h: b.height,
             cx: Math.round(b.left + 40), cy: Math.round(b.top + b.height / 2) };
  })()`);
  if (!row) return { ok: true, detail: "no barred row on this shape -- nothing to floor" };
  if (row.offscreen) {
    return { ok: true, detail: `${row.g} would not scroll into view -- nothing measurable here` };
  }

  const painted = async () => {
    const shot = await p.send("Page.captureScreenshot", {
      format: "png", captureBeyondViewport: false,
      clip: { x: row.x, y: row.y, width: row.w, height: row.h, scale: 1 }
    });
    return p.eval(`(async function(){
      var img = new Image();
      await new Promise(function (res, rej) { img.onload = res; img.onerror = rej;
        img.src = "data:image/png;base64," + ${JSON.stringify(shot.data)}; });
      var cv = document.createElement('canvas');
      cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      var cx = cv.getContext('2d'); cx.drawImage(img, 0, 0);
      var hex = ${JSON.stringify(row.col)}.replace('#','');
      var tr = parseInt(hex.slice(0,2),16), tg = parseInt(hex.slice(2,4),16), tb = parseInt(hex.slice(4,6),16);
      var best = 0;
      for (var y = cv.height - 1; y >= Math.max(0, cv.height - 8); y--) {
        var d = cx.getImageData(0, y, cv.width, 1).data, run = 0, rb = 0;
        for (var x = 0; x < cv.width; x++) {
          var s = Math.abs(d[x*4]-tr) + Math.abs(d[x*4+1]-tg) + Math.abs(d[x*4+2]-tb);
          if (s < 90) { run++; if (run > rb) rb = run; } else { run = 0; }
        }
        if (rb > best) best = rb;
      }
      var el = document.querySelector(${JSON.stringify(`[data-g=${JSON.stringify(row.g)}]`)});
      var at = document.elementFromPoint(${row.cx}, ${row.cy});
      var all = document.querySelectorAll(${JSON.stringify(`[data-g=${JSON.stringify(row.g)}]`)});
      return { px: best, hovered: !!el && el.matches(':hover'),
               at: at ? at.tagName.toLowerCase() + (at.id ? "#" + at.id : "") + "." + String(at.className).split(" ").join(".") : "none",
               twins: all.length, first: el ? el.tagName.toLowerCase() + "." + String(el.className).split(" ").join(".") : "none" };
    })()`);
  };

  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, button: "none", clickCount: 0 });
  await sleep(250);
  const rest = await painted();
  await p.send("Input.dispatchMouseEvent",
               { type: "mouseMoved", x: row.cx, y: row.cy, button: "none", clickCount: 0 });
  await sleep(350);
  const over = await painted();
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5, button: "none", clickCount: 0 });
  await sleep(150);

  // github#78 -- the state the bug was actually reported in
  const sel = `[data-g=${JSON.stringify(row.g)}]`;
  await p.eval(`document.querySelector(${JSON.stringify(sel)}).click(); void 0`);
  await sleep(450);
  const lit = await painted();
  const wasLit = await p.j(`document.querySelector(${JSON.stringify(sel)}).getAttribute('data-hl')`);
  await p.eval(`document.querySelector(${JSON.stringify(sel)}).click(); void 0`);
  await sleep(400);
  await p.eval(`(function(){ var e = document.querySelector('[data-floorprobe]');
                if (e) e.removeAttribute('data-floorprobe'); })(); void 0`);

  // github#78
  const nearAccent = await p.j(`(function(){
    var root = document.querySelector('.vault-graph');
    var norm = function (x) {
      var d = document.createElement('span');
      d.style.color = String(x).trim(); root.appendChild(d);
      var out = getComputedStyle(d).color; d.parentNode.removeChild(d);
      return out.replace('rgba(', '').replace('rgb(', '').replace(')', '')
                .split(',').map(function (v) { return parseInt(v, 10); });
    };
    var a = norm(getComputedStyle(root).getPropertyValue('--accent'));
    var b = norm(${JSON.stringify(row.col)});
    if (a.length < 3 || b.length < 3) return false;
    return Math.abs(a[0]-b[0]) + Math.abs(a[1]-b[1]) + Math.abs(a[2]-b[2]) < 120;
  })()`);

  // github#78, design/0006
  const FLOOR_MIN = 3;
  const states = [["rest", rest.px], ["hover", over.px]];
  if (!nearAccent) states.push(["highlighted", lit.px]);
  const weakest = Math.min(...states.map((s) => s[1]));
  const ok = over.hovered === true && wasLit === "on" && weakest >= FLOOR_MIN;
  return {
    ok,
    detail: `${row.g} at ${row.share} of the basis, size ${row.size}: ` +
            `${rest.px}px at rest, ${over.px}px hovering (hovered=${over.hovered}), ` +
            `${lit.px}px highlighted (data-hl=${wasLit}); weakest asserted ${weakest}px of ` +
            states.map((s) => s[0]).join("/") +
            (nearAccent ? "  (highlighted NOT asserted: this bar's hue is the accent's)" : "") +
            (over.hovered ? "" : `  <- NO :hover from the harness (under the pointer: ${over.at}; ` +
              `${over.twins} element(s) carry this data-g, the first is ${over.first})`) +
            (weakest < FLOOR_MIN ? `  <- a state paints under ${FLOOR_MIN}px` : "")
  };
});

// github#78, design/0006
check("the count bars walk on the cascade's clock and land on the resting layout", async (p) => {
  const shareOf = (g) => p.j(`(function(){
    var lg = document.querySelector('[data-g=' + JSON.stringify(${JSON.stringify(g)}) + ']');
    return lg ? getComputedStyle(lg).getPropertyValue('--vg-share').trim() : null;
  })()`);
  const pct = (v) => (v && v.slice(-1) === "%" ? parseFloat(v) : NaN);

  const order = await p.j(`(function(){
    return __vg.groupOrder().filter(function (g) { return __vg.groupCount(g) > 0; })
      .map(function (g) { return { g: g, n: __vg.groupCount(g) }; })
      .sort(function (a, b) { return b.n - a.n; });
  })()`);
  if (order.length < 2) return { ok: true, detail: `only ${order.length} non-empty group -- nothing to rescale` };
  const biggest = order[0], runnerUp = order[1];

  const before = pct(await shareOf(runnerUp.g));
  // github#78
  await p.eval(`document.querySelector('[data-eye=' + JSON.stringify(${JSON.stringify(biggest.g)}) + ']').click(); void 0`);

  const seen = [];
  for (let i = 0; i < 24; i++) {
    const v = pct(await shareOf(runnerUp.g));
    if (!Number.isNaN(v) && (seen.length === 0 || seen[seen.length - 1] !== v)) seen.push(v);
    if (v >= 99.99) break;
    await sleep(60);
  }
  let last = null, landed = null;
  for (let i = 0; i < 60; i++) {
    const v = await shareOf(runnerUp.g);
    if (v === last) { landed = v; break; }
    last = v;
    await sleep(150);
  }
  const target = pct(landed);
  const mid = seen.filter((v) => v > before + 0.01 && v < 99.99);

  await p.eval(`document.querySelector('[data-eye=' + JSON.stringify(${JSON.stringify(biggest.g)}) + ']').click(); void 0`);
  let back = null, prev = null;
  for (let i = 0; i < 60; i++) {
    const v = await shareOf(runnerUp.g);
    if (v === prev) { back = v; break; }
    prev = v;
    await sleep(150);
  }

  const ok = mid.length >= 2 && Math.abs(target - 100) < 0.01 &&
             Math.abs(pct(back) - before) < 0.01;
  return {
    ok,
    detail: `${runnerUp.g} grew ${before.toFixed(3)}% -> ${target.toFixed(3)}% when ` +
            `${JSON.stringify(biggest.g)} was hidden, through ${mid.length} intermediate ` +
            `value(s) [${mid.slice(0, 4).map((v) => v.toFixed(1)).join(", ")}...]; ` +
            `restored to ${pct(back).toFixed(3)}%` +
            (mid.length < 2 ? "  <- it SNAPPED, no walk" : "") +
            (Math.abs(target - 100) >= 0.01 ? "  <- did not land on the resting 100%" : "")
  };
}, { on: WALK, clock: "real" });

// github#78, design/0006
check("a bar that loses its folder shrinks over the cascade instead of blinking out", async (p) => {
  const settle = async () => {
    let last = null;
    for (let i = 0; i < 60; i++) {
      const now = await p.j(`(function(){
        return [].map.call(document.querySelectorAll('#vg-legend .lg[data-g]'), function (lg) {
          return lg.className + ':' + getComputedStyle(lg).getPropertyValue('--vg-share').trim();
        }).join(",");
      })()`);
      if (now === last) return;
      last = now;
      await sleep(150);
    }
  };
  const one = (g) => p.j(`(function(){
    var lg = document.querySelector('#vg-legend .lg[data-g=' + JSON.stringify(${JSON.stringify(g)}) + ']');
    if (!lg) return null;
    return { bar: lg.classList.contains('bar'), out: lg.classList.contains('bar-out'),
             share: getComputedStyle(lg).getPropertyValue('--vg-share').trim() || null };
  })()`);
  const pct = (v) => (v && v.bar && v.share ? parseFloat(v.share) : -1);

  const barred = await p.j(`(function(){
    var out = [];
    [].forEach.call(document.querySelectorAll('#vg-legend .lg[data-g].bar'), function (lg) {
      out.push({ g: lg.getAttribute('data-g'),
                 share: parseFloat(getComputedStyle(lg).getPropertyValue('--vg-share')) });
    });
    return out.sort(function (a, b) { return b.share - a.share; });
  })()`);
  if (barred.length < 3) return { ok: true, detail: `only ${barred.length} barred row(s) -- nothing to shrink` };
  const target = barred[1], wide = barred[0], thin = barred[barred.length - 1];

  await p.eval(`(function(){
    var lg = document.querySelector('#vg-legend .lg[data-g=' + JSON.stringify(${JSON.stringify(target.g)}) + ']');
    var chip = lg && lg.querySelector('[data-only]');
    if (!chip) throw new Error('no only chip');
    chip.click();
  })(); void 0`);

  // github#78, design/0006
  const inkOn = async (g, share) => {
    const box = await p.j(`(function(){
      var lg = document.querySelector('#vg-legend .lg[data-g=' + JSON.stringify(${JSON.stringify(g)}) + ']');
      if (!lg) return null;
      var b = lg.getBoundingClientRect();
      if (b.top < 0 || b.bottom > innerHeight) return null;
      return { x: b.left, y: b.top, w: b.width, h: b.height };
    })()`);
    if (!box) return -1;
    const shot = await p.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false,
      clip: { x: box.x, y: box.y, width: box.w, height: box.h, scale: 1 } });
    return p.eval(`(async function(){
      var img = new Image();
      await new Promise(function (res, rej) { img.onload = res; img.onerror = rej;
        img.src = "data:image/png;base64," + ${JSON.stringify(shot.data)}; });
      var cv = document.createElement('canvas');
      cv.width = img.naturalWidth; cv.height = img.naturalHeight;
      var cx = cv.getContext('2d'); cx.drawImage(img, 0, 0);
      var end = Math.round(cv.width * ${share});
      var inA = 4, inB = Math.max(6, Math.round(end * 0.6));
      var outA = Math.min(cv.width - 6, end + 8), outB = cv.width - 3;
      if (inB - inA < 4 || outB - outA < 4) return -1;
      var best = 0;
      for (var y = cv.height - 1; y >= Math.max(0, cv.height - 3); y--) {
        var d = cx.getImageData(0, y, cv.width, 1).data;
        var mean = function (a, b) {
          var r = 0, g2 = 0, bl = 0, n = 0;
          for (var x = a; x < b; x++) { r += d[x*4]; g2 += d[x*4+1]; bl += d[x*4+2]; n++; }
          return [r / n, g2 / n, bl / n];
        };
        var i = mean(inA, inB), o = mean(outA, outB);
        var dl = Math.abs(i[0]-o[0]) + Math.abs(i[1]-o[1]) + Math.abs(i[2]-o[2]);
        if (dl > best) best = dl;
      }
      return Math.round(best);
    })()`);
  };


  const seenW = [], seenT = [];
  let inkMid = -1;
  for (let i = 0; i < 26; i++) {
    const a = pct(await one(wide.g)), b = pct(await one(thin.g));
    if (a >= 0 && seenW[seenW.length - 1] !== a) seenW.push(a);
    if (b >= 0 && seenT[seenT.length - 1] !== b) seenT.push(b);
    if (inkMid < 0 && a > 25 && a < 85) inkMid = await inkOn(wide.g, a / 100);
    if (a < 0 && b < 0) break;
    await sleep(70);
  }
  await settle();
  const after = await p.j(`document.querySelectorAll('#vg-legend .lg[data-g].bar').length`);
  const gone = pct(await one(wide.g)) < 0 && pct(await one(thin.g)) < 0;
  const fell = seenW.length >= 4 && seenW.every((v, i) => i === 0 || v < seenW[i - 1]);

  await p.eval(`(function(){ var a = document.getElementById('vg-allon'); if (a) a.click(); })(); void 0`);
  await settle();
  const restored = await p.j(`document.querySelectorAll('#vg-legend .lg[data-g].bar').length`);

  // github#78, design/0006
  const inked = inkMid < 0 || inkMid >= 30;
  const ok = fell && seenT.length >= 3 && gone && after === 1 &&
             restored === barred.length && inked;
  return {
    ok,
    detail: `only ${JSON.stringify(target.g)}: ${JSON.stringify(wide.g)} fell through ` +
            `${seenW.length} width(s) [${seenW.slice(0, 5).map((v) => v.toFixed(1) + "%").join(" ")} ...] ` +
            `and ${JSON.stringify(thin.g)} through ${seenT.length} ` +
            `[${seenT.slice(0, 3).map((v) => v.toFixed(3) + "%").join(" ")} ...]; ` +
            `ink inside vs beyond the bar mid-shrink: ${inkMid < 0 ? "not sampled" : inkMid}; ` +
            `${after} bar left, ${restored} back on All (was ${barred.length})` +
            (!fell ? `  <- it did NOT descend smoothly (${seenW.length} width(s))` : "") +
            (!gone ? "  <- a bar survived its hidden folder" : "") +
            (!inked ? `  <- the shrinking bar was DECLARED but not painted (ink ${inkMid})` : "")
  };
}, { on: WALK, clock: "real" });

// github#84, github#78, design/0004
check("the legend's swatch and count bar follow the token across a theme flip, with the picker", async (p) => {
  const read = () => p.j(`(function(){
    var root = document.querySelector('.vault-graph'), cs = getComputedStyle(root);
    // github#84 -- resolve INSIDE .vault-graph: --gN is scoped to it, so a var() probed
    // from document.body comes back black and reads as a broken colour, not a live one.
    var norm = function (x) {
      if (!x) return "";
      var d = document.createElement('span');
      d.style.color = String(x).trim();
      root.appendChild(d);
      var out = getComputedStyle(d).color;
      d.parentNode.removeChild(d);
      return out;
    };
    var g = __vg.groupOrder().filter(function (n) { return __vg.groupCount(n) > 0; })
      .sort(function (a, b) { return __vg.groupCount(b) - __vg.groupCount(a); })[0];
    var slot = g ? __vg.slotOf(g) : "";
    var lg = g ? document.querySelector('[data-g="' + g + '"]') : null;
    var sw = lg ? lg.querySelector('.sw') : null;
    var pick = slot ? document.querySelector('.swatch.vg-' + slot) : null;
    return { group: g, slot: slot,
             token: norm(cs.getPropertyValue('--' + slot)),
             colorOf: g ? norm(__vg.colorOf(g)) : null,
             swatch: sw ? norm(sw.style.background) : null,
             barred: !!(lg && lg.classList.contains('bar')),
             bar: lg ? norm(lg.style.getPropertyValue('--vg-bar')) : null,
             picker: pick ? getComputedStyle(pick).backgroundColor : null };
  })()`);

  const started = await p.j(`(function(){
    var root = document.querySelector('.vault-graph');
    var was = root.getAttribute('data-theme');
    root.setAttribute('data-theme', 'dark');
    var g = document.getElementById('vg-gear');
    if (g) { g.removeAttribute('hidden'); if (g.getAttribute('aria-expanded') !== 'true') g.click(); }
    return { was: was, gear: !!g };
  })()`);
  await sleep(500);
  const before = await read();
  if (!before.group || !before.swatch) {
    return { ok: false, detail: `no legend row with notes on this shape -- nothing to flip` };
  }

  await p.eval(`(function(){
    document.querySelector('.vault-graph').setAttribute('data-theme', 'light');
    __vg.readTheme();
    if (__vg.renderer) __vg.renderer.refresh();
  })(); void 0`);
  await sleep(700);
  const after = await read();

  await p.eval(`(function(){
    var root = document.querySelector('.vault-graph');
    if (${JSON.stringify(started.was)} === null) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', ${JSON.stringify(started.was)});
    __vg.readTheme();
    if (__vg.renderer) __vg.renderer.refresh();
  })(); void 0`);
  await sleep(400);
  const restored = await read();
  // github#151 -- the gear was un-hidden and the panel opened; close it
  await p.eval(`(function(){
    var g = document.getElementById('vg-gear');
    if (g && g.getAttribute('aria-expanded') === 'true') g.click();
  })(); void 0`).catch(() => {});
  await sleep(200);

  const tokenMoved = before.token !== after.token;
  const swatchMoved = before.swatch !== after.swatch;
  const barMoved = before.bar !== after.bar;
  const pickerMoved = before.picker !== null && before.picker !== after.picker;
  // github#84
  const colorOfFollows = after.colorOf === after.token && restored.colorOf === before.colorOf;
  const swatchFollows = swatchMoved && after.swatch === after.token;
  const barFollows = !before.barred || (barMoved && after.bar === after.token);
  const pickerFollows = before.picker === null || (pickerMoved && after.picker === after.token);
  const coherent = !before.barred || (barMoved === swatchMoved && after.bar === after.swatch);
  const restoredBack = restored.swatch === before.swatch &&
                       (!before.barred || restored.bar === before.bar);

  const bits = [`slot ${after.slot} on ${JSON.stringify(before.group)}`,
    `token ${before.token} -> ${after.token}${tokenMoved ? " (moved)" : " (SAME -- flip did nothing)"}`,
    `colorOf ${before.colorOf} -> ${after.colorOf}${colorOfFollows ? " (follows)" : " (STALE)"}`,
    `swatch ${before.swatch} -> ${after.swatch}${swatchFollows ? " (follows)" : swatchMoved ? " (moved, OFF the token)" : " (STALE)"}`,
    before.barred ? `bar ${before.bar} -> ${after.bar}${barFollows ? " (follows)" : barMoved ? " (moved, OFF the token)" : " (STALE)"}`
                  : "no count bar on this row",
    before.picker === null ? "no picker swatch rendered"
                           : `picker ${before.picker} -> ${after.picker}${pickerFollows ? " (follows)" : " (STALE)"}`,
    `bar agrees with its swatch=${coherent}`,
    `restored swatch ${restored.swatch}${restoredBack ? " (back)" : " (STUCK)"}`];
  if (tokenMoved && !swatchMoved) bits.push("<- github#84: the legend keeps the old theme while the picker repaints");
  if (!coherent) bits.push("<- the bar and its swatch disagree, which no row may do");
  return { ok: tokenMoved && colorOfFollows && swatchFollows && barFollows && pickerFollows && coherent && restoredBack,
           detail: bits.join("; ") };
});

// github#78, design/0006
check("count bars are on by default, and the settings toggle removes every bar", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var gear = document.querySelector("#vg-gear");
    if (!gear || gear.hidden) return { noGear: true };
    gear.click();
    var btn = document.querySelector("#vg-opt-countBars");
    if (!btn) return { noButton: true };

    var bars = function () { return document.querySelectorAll("#vg-legend .lg.bar").length; };
    var rows = function () { return document.querySelectorAll("#vg-legend .lg[data-g]").length; };
    var out = { defaultPressed: btn.getAttribute("aria-pressed"),
                defaultState: __vg.countBars,
                barsOn: bars(), rows: rows() };

    btn.click();
    var off = document.querySelector("#vg-opt-countBars");
    out.offPressed = off && off.getAttribute("aria-pressed");
    out.offState = __vg.countBars;
    out.barsOff = bars();
    out.rowsOff = rows();
    out.sizeOff = (function () {
      var lg = document.querySelector("#vg-legend .lg[data-g]");
      return lg ? getComputedStyle(lg).backgroundSize : null;
    })();

    var back = document.querySelector("#vg-opt-countBars");
    if (back) back.click();
    out.backPressed = (document.querySelector("#vg-opt-countBars") || {}).getAttribute
      ? document.querySelector("#vg-opt-countBars").getAttribute("aria-pressed") : null;
    out.backState = __vg.countBars;
    out.barsBack = bars();
    gear.click();
    return out;
  })()`);
  if (r.noGear) return { ok: false, detail: "no #vg-gear on this build -- standalone only" };
  if (r.noButton) {
    return { ok: false, detail: "gear opened but #vg-opt-countBars was not found -- the rendered " +
      "row id and the $() lookup setCountBars uses have drifted apart" };
  }
  const ok = r.defaultPressed === "true" && r.defaultState === true && r.barsOn > 0 &&
             r.offPressed === "false" && r.offState === false && r.barsOff === 0 &&
             r.sizeOff === "auto" && r.rowsOff === r.rows &&
             r.backPressed === "true" && r.backState === true && r.barsBack === r.barsOn;
  // github#151
  await storeBack(p, storedWas);
  return {
    ok,
    detail: `default pressed=${r.defaultPressed} state=${r.defaultState} with ` +
      `${r.barsOn} of ${r.rows} rows barred; off -> pressed=${r.offPressed} state=${r.offState}, ` +
      `${r.barsOff} barred, first row background-size=${r.sizeOff}, rows still ${r.rowsOff}; ` +
      `on again -> pressed=${r.backPressed} state=${r.backState}, ${r.barsBack} barred`
  };
});

// github#77
const PALETTE = await import("./palette-check.mjs");

check("the picker's contrast numbers are the harness's", async (p) => {
  const want = PALETTE.measurePalette(readFileSync(join(ROOT, "src", "page.css"), "utf8"));
  const got = await p.j(`(function(){
    var out = {};
    __vg.palette().forEach(function (s) {
      var c = __vg.slotContrast(s.key);
      out[s.key] = [Math.round(c.light * 100) / 100, Math.round(c.dark * 100) / 100];
    });
    var row = document.querySelector('.lg[data-g]');
    var rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
    var menu = document.querySelector('[id$="ctxmenu"]');
    var titles = {};
    Array.prototype.forEach.call(menu.querySelectorAll(".swatch[data-key]"), function (b) {
      titles[b.getAttribute("data-key")] = b.getAttribute("title") || "";
    });
    menu.hidden = true;
    return { contrast: out, titles: titles };
  })()`);

  const bad = [];
  for (const s of want.light.slots) {
    const w = [+want.light.slots.find((x) => x.key === s.key).contrast.toFixed(2),
               +want.dark.slots.find((x) => x.key === s.key).contrast.toFixed(2)];
    const g = got.contrast[s.key];
    if (!g || Math.abs(g[0] - w[0]) > 0.005 || Math.abs(g[1] - w[1]) > 0.005) {
      bad.push(`${s.key} page ${g ? g.join("/") : "?"} vs harness ${w.join("/")}`);
    }
    const t = got.titles[s.key] || "";
    if (!t.includes(w[0].toFixed(2)) || !t.includes(w[1].toFixed(2))) {
      bad.push(`${s.key} title "${t}" names neither ${w[0].toFixed(2)} nor ${w[1].toFixed(2)}`);
    }
    const saysLight = /light [\d.]+ \(under 3:1\)/.test(t);
    const saysDark = /dark [\d.]+ \(under 3:1\)/.test(t);
    if (saysLight !== want.light.under3.includes(s.key)) bad.push(`${s.key} light flag wrong`);
    if (saysDark !== want.dark.under3.includes(s.key)) bad.push(`${s.key} dark flag wrong`);
  }
  return { ok: bad.length === 0 && want.strays.length === 0,
           detail: bad.length
             ? bad.slice(0, 4).join("; ")
             : `12 slots x 2 themes agree with palette-check.mjs to 2dp; under 3:1 light ` +
               `${want.light.under3.join(",") || "none"}, dark ${want.dark.under3.join(",") || "none"}` };
});

check("the picker repaints itself on a theme change, with no rebuild", async (p) => {
  const r = await p.j(`(function(){
    var root = document.getElementById("vg-app");
    var was = root.getAttribute("data-theme");

    var row = document.querySelector('.lg[data-g]');
    var rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
    var menu = document.querySelector('[id$="ctxmenu"]');
    var sw = menu.querySelector('.swatch[data-key="g4"]');
    var markup = sw.innerHTML;

    var f = function (sel) {
      var el = sw.querySelector(sel);
      return el ? getComputedStyle(el).fill : null;
    };
    var read = function () {
      return { gnd: f(".gnd"), base: f(".d"), t1: f(".t1"), t3: f(".t3"),
               grounds: sw.querySelectorAll(".gnd").length };
    };

    var seen = {};
    ["dark", "light"].forEach(function (t) {
      root.setAttribute("data-theme", t);
      seen[t] = read();
    });
    // the SAME nodes must have repainted -- nothing re-rendered them
    var sameMarkup = sw.innerHTML === markup;
    menu.hidden = true;
    if (was) root.setAttribute("data-theme", was); else root.removeAttribute("data-theme");
    __vg.readTheme();
    return { dark: seen.dark, light: seen.light, sameMarkup: sameMarkup };
  })()`);
  const rgb = (h) => {
    const n = h.replace("#", "");
    return `rgb(${parseInt(n.slice(0, 2), 16)}, ${parseInt(n.slice(2, 4), 16)}, ${parseInt(n.slice(4, 6), 16)})`;
  };
  const want = {
    light: { gnd: rgb("#fcfcfb"), base: rgb("#eda100") },
    dark: { gnd: rgb("#1a1a19"), base: rgb("#c98500") },
  };
  const bad = [];
  for (const t of ["light", "dark"]) {
    const s = r[t];
    if (s.grounds !== 1) bad.push(`${t}: ${s.grounds} grounds drawn, want exactly 1`);
    if (s.gnd !== want[t].gnd) bad.push(`${t}: ground ${s.gnd} not ${want[t].gnd}`);
    if (s.base !== want[t].base) bad.push(`${t}: g4 base dot ${s.base} not ${want[t].base}`);
    if (!s.t1 || s.t1 === s.base) bad.push(`${t}: tint row 1 did not differ from the base`);
    if (!s.t3 || s.t3 === s.t1) bad.push(`${t}: tint row 3 matched row 1`);
  }
  if (r.light.gnd === r.dark.gnd) bad.push("the ground did not change with the theme");
  if (r.light.t1 === r.dark.t1) bad.push("the tint ladder did not change with the theme");
  if (!r.sameMarkup) bad.push("the markup changed -- the swatch was rebuilt, not repainted");
  return { ok: bad.length === 0,
           detail: bad.length ? bad.slice(0, 3).join("; ")
             : `one ground, following the theme: ${r.light.gnd} -> ${r.dark.gnd}, g4 ` +
               `${r.light.base} -> ${r.dark.base}, first tint ${r.light.t1} -> ${r.dark.t1}; ` +
               `identical markup throughout, so nothing rebuilt it` };
});

check("the picker draws the disc's own dot sizes", async (p) => {
  await settle(p);
  await camSettle(p);
  const r = await p.j(`(function(){
    var row = document.querySelector('.lg[data-g]');
    var rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, clientX: rect.left + 5, clientY: rect.top + 5 }));
    var menu = document.querySelector('[id$="ctxmenu"]');
    var sw = menu.querySelector('.swatch[data-key="g4"]');
    var svg = sw.querySelector("svg.prev");
    var box = svg.getBoundingClientRect();
    var vb = (svg.getAttribute("viewBox") || "").split(/\\s+/).map(Number);
    var radii = Array.prototype.map.call(svg.querySelectorAll("circle"), function (c) {
      return +c.getAttribute("r");
    });
    var uniq = radii.filter(function (v, i, a) { return a.indexOf(v) === i; })
                    .sort(function (a, b) { return a - b; });
    menu.hidden = true;

    var live = [];
    __vg.graph.forEachNode(function (id) {
      if ((__vg.alpha[id] || 0) < 0.999) return;
      var d = __vg.renderer.getNodeDisplayData(id);
      if (!d || d.hidden) return;
      live.push(__vg.renderer.scaleSize(d.size));
    });
    live.sort(function (a, b) { return a - b; });
    return { want: __vg.previewSizes(), uniq: uniq, n: radii.length,
             boxW: Math.round(box.width * 100) / 100, boxH: Math.round(box.height * 100) / 100,
             vbW: vb[2], vbH: vb[3],
             liveMin: live.length ? Math.round(live[0] * 100) / 100 : null,
             liveMed: live.length ? Math.round(live[Math.floor(live.length / 2)] * 100) / 100 : null,
             liveMax: live.length ? Math.round(live[live.length - 1] * 100) / 100 : null,
             liveN: live.length };
  })()`);
  const same = r.uniq.length === r.want.length &&
               r.uniq.every((v, i) => Math.abs(v - r.want[i]) < 1e-9);
  // github#77
  const oneToOne = Math.abs(r.boxW - r.vbW) < 0.01 && Math.abs(r.boxH - r.vbH) < 0.01;
  // github#77 -- two criteria, see invariants.md
  const lo = r.want[0], hi = r.want[r.want.length - 1];
  const covers = r.liveMin === null || r.liveMin >= lo - 0.005;
  const brackets = r.liveMed === null || (r.liveMed >= lo - 0.005 && r.liveMed <= hi + 0.005);
  return { ok: same && oneToOne && covers && brackets,
           detail: `preview radii ${r.uniq.join("/")} (want ${r.want.join("/")}), ` +
                   `${r.n} circles, svg ${r.boxW}x${r.boxH} for viewBox ${r.vbW}x${r.vbH} ` +
                   `(1 unit = 1px ${oneToOne ? "ok" : "NO"}); disc draws ` +
                   `${r.liveMin}/${r.liveMed}/${r.liveMax}px over ${r.liveN} dots — smallest ` +
                   `${covers ? "covered by" : "SMALLER THAN"} the ${lo}px sample, median ` +
                   `${brackets ? "inside" : "OUTSIDE"} ${lo}-${hi}` };
});

check("the picker's ladder is the ladder the disc draws", async (p) => {
  const r = await p.j(`(function(){
    var cs = getComputedStyle(document.getElementById("vg-app"));
    var now = cs.getPropertyValue("--surface-1").trim().toLowerCase();
    var suffix = now === cs.getPropertyValue("--surface-1-d").trim().toLowerCase() ? "d" : "l";
    var pins = __vg.subfolderColors;
    var picked = null;
    __vg.groupOrder().forEach(function (g) {
      if (picked || g.charAt(0) === "(") return;
      var subs = __vg.subOrderOf(g);
      if (!subs || subs.length < 2) return;
      var pinned = subs.some(function (sb) { return !!pins[g + "/" + sb]; });
      if (pinned) return;
      picked = { g: g, subs: subs };
    });
    if (!picked) return { skip: true };
    var lower = function (a) { return a.map(function (h) { return String(h).toLowerCase(); }); };
    var read = function () {
      var slot = __vg.slotOf(picked.g);
      var disc = [];
      for (var k = 1; k < picked.subs.length && k < 4; k++) {
        disc.push(String(__vg.subColorOf(picked.g, picked.subs[k])).toLowerCase());
      }
      return { slot: slot, ladder: lower(__vg.previewLadder(slot, suffix)), disc: disc };
    };
    var rest = read();

    // github#77 -- the preview is memoised per slot, so a pick must invalidate it
    var was = __vg.folderColors;
    var other = rest.slot === "g7" ? "g1" : "g7";
    var next = Object.assign({}, was); next[picked.g] = other;
    __vg.setFolderColors(next);
    var moved = read();
    __vg.setFolderColors(was);
    var back = read();

    // github#77
    var unheld = null;
    var slots = __vg.palette().map(function (p) { return p.key; });
    for (var si = 0; si < slots.length; si++) {
      var target = slots[si];
      if (target === rest.slot) continue;
      var prev = lower(__vg.previewLadder(target, suffix, picked.g));
      var nx = Object.assign({}, was); nx[picked.g] = target;
      __vg.setFolderColors(nx);
      var dsc = [];
      for (var kk = 1; kk < picked.subs.length && kk < 4; kk++) {
        dsc.push(String(__vg.subColorOf(picked.g, picked.subs[kk])).toLowerCase());
      }
      __vg.setFolderColors(was);
      var same = dsc.length > 0 && dsc.every(function (h, i) { return h === prev[i]; });
      if (!unheld || !same) {
        unheld = { to: target, ok: same, disc: dsc, prev: prev.slice(0, dsc.length) };
      }
      if (!same) break;
    }

    return { skip: false, group: picked.g, suffix: suffix, other: other,
             rest: rest, moved: moved, back: back, unheld: unheld };
  })()`);
  if (r.skip) return { ok: true, detail: "no unpinned folder with two or more subfolders on this shape" };
  const agrees = (s) => s.disc.length > 0 && s.disc.every((h, i) => h === s.ladder[i]);
  const atRest = agrees(r.rest), afterPick = agrees(r.moved), restored = agrees(r.back);
  const invalidated = r.moved.ladder[0] !== r.rest.ladder[0];
  const cameBack = r.back.ladder.join() === r.rest.ladder.join() &&
                   r.back.slot === r.rest.slot;
  const n = r.rest.disc.length;
  // github#77
  const unheldOk = !r.unheld || r.unheld.ok;
  return { ok: atRest && afterPick && restored && invalidated && cameBack && unheldOk,
           detail: `${r.group} on ${r.rest.slot}: preview ${r.rest.ladder.slice(0, n).join(",")} ` +
                   `vs the disc's ${r.rest.disc.join(",")} (${atRest ? "same" : "DIFFERENT"}); ` +
                   `pinned to ${r.other} the preview ${invalidated ? "followed" : "DID NOT FOLLOW"} ` +
                   `and still ${afterPick ? "agrees" : "DISAGREES"}; ` +
                   `restored ${cameBack && restored ? "exactly" : "WRONG"}; ` +
                   (r.unheld
                     ? `unheld ${r.unheld.to} ${r.unheld.ok ? "agrees" : "DISAGREES"} ` +
                       `(preview ${r.unheld.prev.join(",")} vs disc ${r.unheld.disc.join(",")})`
                     : "no unheld slot to try") };
});

// github#77
check("the picker's settings surface holds every slot without scrolling sideways", async (p) => {
  const r = await p.j(`(function(){
    var t = document.querySelector('[aria-controls="vg-settings"]');
    var wasOpen = !document.getElementById("vg-settings").hidden;
    if (!wasOpen && t) t.click();
    var body = document.getElementById("vg-setbody");

    var look = function () {
      var rows = body.querySelectorAll(".scr");
      var row = rows[0];
      var sws = row ? row.querySelectorAll(".swatch") : [];
      var br = body.getBoundingClientRect();
      var worst = 0, offscreen = 0, previews = 0;
      Array.prototype.forEach.call(sws, function (s) {
        var q = s.getBoundingClientRect();
        if (q.right > br.right + 0.5) { offscreen++; worst = Math.max(worst, q.right - br.right); }
        if (s.querySelector("svg.prev")) previews++;
      });
      return { rows: rows.length, sws: sws.length, previews: previews,
               offscreen: offscreen, worstPx: Math.round(worst * 10) / 10,
               overflowX: body.scrollWidth - body.clientWidth,
               clientW: body.clientWidth,
               rowH: row ? Math.round(row.getBoundingClientRect().height) : 0 };
    };

    var atRest = look();

    // a pick rebuilds the whole panel -- the state the overflow actually shipped in
    var g = __vg.groupOrder().filter(function (x) { return x.charAt(0) !== "("; })[0];
    var was = __vg.folderColors;
    var next = Object.assign({}, was);
    next[g] = __vg.slotOf(g) === "g7" ? "g1" : "g7";
    __vg.setFolderColors(next);
    var afterPick = look();
    __vg.setFolderColors(was);

    // and a theme flip with the panel open
    var root = document.getElementById("vg-app");
    var wasTheme = root.getAttribute("data-theme");
    root.setAttribute("data-theme", wasTheme === "dark" ? "light" : "dark");
    __vg.readTheme();
    __vg.setFolderColors(was);
    var afterTheme = look();
    if (wasTheme) root.setAttribute("data-theme", wasTheme); else root.removeAttribute("data-theme");
    __vg.readTheme();
    __vg.setFolderColors(was);

    if (!wasOpen && t) t.click();
    return { atRest: atRest, afterPick: afterPick, afterTheme: afterTheme };
  })()`);

  const bad = [];
  for (const [when, s] of [["at rest", r.atRest], ["after a pick", r.afterPick],
                           ["after a theme flip", r.afterTheme]]) {
    if (s.sws !== 12) bad.push(`${when}: ${s.sws} swatches, want 12`);
    if (s.previews !== 12) bad.push(`${when}: ${s.previews} of 12 carry a preview`);
    if (s.offscreen) bad.push(`${when}: ${s.offscreen} swatch(es) past the right edge by ${s.worstPx}px`);
    if (s.overflowX > 0) bad.push(`${when}: ${s.overflowX}px of horizontal overflow`);
  }
  return { ok: bad.length === 0,
           detail: bad.length ? bad.slice(0, 3).join("; ")
             : `${r.atRest.rows} folder rows, 12 swatches each all previewed and inside a ` +
               `${r.atRest.clientW}px box, 0 overflow at rest, after a pick and after a theme ` +
               `flip; row ${r.atRest.rowH}px` };
});

check("the picker stays inside the mount", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var root = document.getElementById("vg-app");
    var rows = document.querySelectorAll('.lg[data-g]');
    var row = rows[rows.length - 1];
    var rect = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, clientX: rect.left + 5, clientY: rect.bottom - 2 }));
    var menu = document.querySelector('[id$="ctxmenu"]');
    var m = menu.getBoundingClientRect(), rr = root.getBoundingClientRect();
    var out = { w: Math.round(m.width), h: Math.round(m.height),
                rootW: Math.round(rr.width), rootH: Math.round(rr.height),
                inside: m.left >= rr.left - 0.5 && m.top >= rr.top - 0.5 &&
                        m.right <= rr.right + 0.5 && m.bottom <= rr.bottom + 0.5,
                sws: menu.querySelectorAll(".swatch").length };
    menu.hidden = true;
    return out;
  })()`);
  // github#151
  await storeBack(p, storedWas);
  return { ok: r.inside && r.sws === 12,
           detail: `menu ${r.w}x${r.h} in a ${r.rootW}x${r.rootH} mount, ${r.sws} swatches, ` +
                   `${r.inside ? "inside" : "OUTSIDE the mount"}` };
});

/* ------------------------------------------------------------------ github#165 */
const DEV_EMPTY_POINT = `(function(){
  var o = document.getElementById("vg-graph").getBoundingClientRect();
  // A corner inset, not the centre: the hub hole in the middle of the disc holds the
  // unlinked notes on the fixtures that have any, so the centre is not reliably empty.
  // The event goes to the MOUSE CANVAS, not to #vg-graph: that canvas is where the
  // renderer's captor listens, and an event dispatched at the host would bubble past it
  // without ever reaching a listener on a descendant.
  return { host: __vg.renderer.getCanvases().mouse,
           x: Math.round(o.left + 18), y: Math.round(o.top + 18) };
})()`;
const DEV_RIGHT_CLICK = `(function(){
  var at = ${DEV_EMPTY_POINT};
  var ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true,
                                           clientX: at.x, clientY: at.y });
  at.host.dispatchEvent(ev);
  return { menu: document.querySelector('[id$="ctxmenu"]'), prevented: ev.defaultPrevented };
})()`;

check("the disc's right-click does nothing until Developer debug is on", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var menu = document.querySelector('[id$="ctxmenu"]');
    // Whatever the host handed this page, assert from a known state.
    __vg.setDevTools(false);
    var off = ${DEV_RIGHT_CLICK};
    var hiddenOff = menu.hidden;

    __vg.setDevTools(true);
    var on = ${DEV_RIGHT_CLICK};
    var openOn = !menu.hidden;
    var grid = menu.querySelector("[data-grid]");
    var speeds = [].map.call(menu.querySelectorAll("[data-speed]"), function (b) {
      return b.getAttribute("data-speed"); });
    var swatches = menu.querySelectorAll(".swatch").length;

    // Turning the setting off must shut a menu it opened, not leave one behind it.
    __vg.setDevTools(false);
    return { preventedOff: off.prevented, hiddenOff: hiddenOff, preventedOn: on.prevented,
             openOn: openOn, hasGrid: !!grid, speeds: speeds, swatches: swatches,
             shutByToggle: menu.hidden };
  })()`);
  const ok = !r.preventedOff && r.hiddenOff && r.preventedOn && r.openOn && r.hasGrid &&
             r.speeds.join(",") === "1,2,4,8" && r.swatches === 0 && r.shutByToggle;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `off: preventDefault=${r.preventedOff} (must be false so the host keeps ` +
    `its own menu), stayed hidden=${r.hiddenOff}; on: preventDefault=${r.preventedOn}, ` +
    `opened=${r.openOn}, grid item=${r.hasGrid}, speed multipliers=[${r.speeds.join(", ")}], ` +
    `${r.swatches} colour swatches (must be 0 -- this is not the legend's menu); ` +
    `setting off again shut it=${r.shutByToggle}` };
});

// github#165
check("a right-click on a note still pins it, and opens no developer menu", async (p) => {
  // github#151 -- pinning writes the store; clearPins() leaves the key
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var menu = document.querySelector('[id$="ctxmenu"]');
    var o = document.getElementById("vg-graph").getBoundingClientRect();
    var host = __vg.renderer.getCanvases().mouse;   // where the captor listens
    // The biggest visible note, so the hit test lands on it rather than near it.
    var best = null, bs = -1;
    __vg.graph.forEachNode(function (id) {
      if (!__vg.visible(id) || (__vg.alpha[id] || 0) < 0.9) return;
      var dd = __vg.renderer.getNodeDisplayData(id);
      if (!dd || dd.hidden) return;
      var sz = __vg.renderer.scaleSize(dd.size);
      if (sz > bs) { bs = sz; best = id; }
    });
    if (!best) return { skip: true };
    var a = __vg.graph.getNodeAttributes(best);
    var v = __vg.renderer.graphToViewport({ x: a.x, y: a.y });

    __vg.setDevTools(true);
    var was = __vg.isPinned(best);
    host.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true,
      clientX: Math.round(v.x + o.left), clientY: Math.round(v.y + o.top) }));
    var pinned = __vg.isPinned(best);
    var stayedShut = menu.hidden;
    if (__vg.isPinned(best) !== was) __vg.togglePin(best);   // leave the page as found
    __vg.setDevTools(false);
    return { skip: false, size: Math.round(bs * 10) / 10, was: was,
             pinned: pinned, stayedShut: stayedShut, restored: __vg.isPinned(best) === was };
  })()`);
  if (r.skip) return { ok: true, detail: "no visible note to aim at on this shape" };
  const ok = r.pinned !== r.was && r.stayedShut && r.restored;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `aimed at a ${r.size}px note with Developer debug ON: pinned ` +
    `${r.was} -> ${r.pinned} (rightClickNode still owns it), developer menu stayed ` +
    `shut=${r.stayedShut}, pin restored=${r.restored}` };
});

// github#165
check("the developer menu's grid item draws the wedge overlay", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  // github#165 -- settles between halves; the draw hook paints, not the click
  const before = await p.j(`(function(){
    var cv = document.querySelector(".vg-wedge-debug");
    __vg.setDevTools(true);
    var b = ${DEV_RIGHT_CLICK}.menu.querySelector("[data-grid]");
    var pressed = b.getAttribute("aria-pressed");
    b.click();
    return { started: !!cv && !cv.hidden, pressed: pressed,
             closed: document.querySelector('[id$="ctxmenu"]').hidden };
  })()`);
  await settle(p);
  const on = await p.j(`(function(){
    var cv = document.querySelector(".vg-wedge-debug");
    // Read the canvas BEFORE reopening the menu and clicking: the click turns the overlay
    // back off, and a property read after it would be measuring the wrong half.
    var out = { drawn: !!cv && !cv.hidden,
                inHost: !!(cv && cv.parentElement && cv.parentElement.id === "vg-graph"),
                painted: !!(cv && cv.width > 0 && cv.height > 0) };
    var b = ${DEV_RIGHT_CLICK}.menu.querySelector("[data-grid]");
    out.pressed = b.getAttribute("aria-pressed");
    b.click();
    return out;
  })()`);
  await settle(p);
  const off = await p.j(`(function(){
    var cv = document.querySelector(".vg-wedge-debug");
    __vg.setDevTools(false);
    return { gone: !!cv && cv.hidden };
  })()`);
  const ok = !before.started && before.pressed === "false" && before.closed &&
             on.drawn && on.inHost && on.painted && on.pressed === "true" && off.gone;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `overlay at rest=${before.started} (must be false); the item reads ` +
    `pressed=${before.pressed} and closes the menu=${before.closed}; a frame later the ` +
    `lattice is drawn=${on.drawn} on a ${on.painted ? "sized" : "ZERO-SIZED"} canvas, ` +
    `inside #vg-graph=${on.inHost}, and the item now reads ` +
    `pressed=${on.pressed}; clicking again hides it=${off.gone}` };
});

// github#165
check("the grid drawn from the menu is the whole grid, and no dot moves to get it", async (p) => {
  // github#165 -- two assertions: the cells came back, and no note moved
  const before = await p.j(`(function(){
    __vg.setDevTools(true);
    __vg.setWedgeGrid(false);            // start from cells-are-null, the reachable state
    var pos = {};
    __vg.graph.forEachNode(function (id, a) { pos[id] = [a.x, a.y]; });
    window.__smokeGrid = pos;
    return { cells: (__vg.wedgeCells() || []).length, notes: Object.keys(pos).length };
  })()`);
  await settle(p);
  const after = await p.j(`(function(){
    var b = ${DEV_RIGHT_CLICK}.menu.querySelector("[data-grid]");
    b.click();
    var cells = (__vg.wedgeCells() || []).length;
    var was = window.__smokeGrid, moved = 0, worst = 0;
    __vg.graph.forEachNode(function (id, a) {
      var w = was[id];
      if (!w) return;
      var d = Math.hypot(a.x - w[0], a.y - w[1]);
      if (d > 0.5) moved++;
      if (d > worst) worst = d;
    });
    // wedgeTrace() walks the seam geometry the overlay draws between adjacent cells, so a
    // non-empty trace is a second, independent witness that the cells came back.
    var trace = (__vg.wedgeTrace() || []).length;
    delete window.__smokeGrid;
    __vg.setWedgeGrid(false);
    __vg.setDevTools(false);
    return { cells: cells, moved: moved, worst: Math.round(worst * 100) / 100, trace: trace };
  })()`);
  const ok = before.cells === 0 && after.cells > 0 && after.moved === 0 && after.trace > 0;
  return { ok, detail: `wedge cells ${before.cells} -> ${after.cells} on one click of the ` +
    `menu item (0 after would mean the band radii drawn alone); ${after.trace} seam-trace ` +
    `rows; of ${before.notes} notes ${after.moved} moved, worst ${after.worst} units` };
});

// github#165
check("the grid's key sits bottom left, clear of every button over the graph", async (p) => {
  // github#165 -- canvas, so DBG.legendBox is the only thing to measure
  await p.j(`(function(){ __vg.setDevTools(true); return __vg.setWedgeGrid(true); })()`);
  await settle(p);
  const r = await p.j(`(function(){
    var host = document.getElementById("vg-graph");
    var hb = host.getBoundingClientRect();
    var box = __vg.wedgeLegendBox();
    if (!box) return { missing: true };
    // Host coordinates -> viewport, so the sibling control group is comparable.
    var key = { left: hb.left + box.x, top: hb.top + box.y,
                right: hb.left + box.x + box.w, bottom: hb.top + box.y + box.h };
    var hits = [];
    ["vg-cam", "vg-viewbtns", "vg-tools"].forEach(function (id) {
      var el = document.getElementById(id);
      if (!el || el.hidden) return;
      var b = el.getBoundingClientRect();
      if (!b.width || !b.height) return;
      if (key.left < b.right && key.right > b.left &&
          key.top < b.bottom && key.bottom > b.top) hits.push(id);
    });
    // Every button that actually sits over the graph, whatever it is called.
    var overlapAny = [];
    [].forEach.call(host.parentElement.querySelectorAll("button"), function (el) {
      var b = el.getBoundingClientRect();
      if (!b.width || !b.height) return;
      if (key.left < b.right && key.right > b.left &&
          key.top < b.bottom && key.bottom > b.top) overlapAny.push(el.id || el.title || "?");
    });
    var inHost = box.x >= 0 && box.y >= 0 &&
                 box.x + box.w <= host.clientWidth + 0.5 &&
                 box.y + box.h <= host.clientHeight + 0.5;
    // Bottom left: left of the midpoint, below it.
    var bottomLeft = box.x + box.w / 2 < host.clientWidth / 2 &&
                     box.y + box.h / 2 > host.clientHeight / 2;
    __vg.setWedgeGrid(false);
    __vg.setDevTools(false);
    return { missing: false, box: box, host: [host.clientWidth, host.clientHeight],
             hits: hits, overlapAny: overlapAny, inHost: inHost, bottomLeft: bottomLeft };
  })()`);
  if (r.missing) return { ok: false, detail: "the overlay drew no key -- DBG.legendBox is null" };
  const ok = r.hits.length === 0 && r.overlapAny.length === 0 && r.inHost && r.bottomLeft;
  return { ok, detail: `key ${r.box.w}x${r.box.h} at ${r.box.x},${r.box.y} in a ` +
    `${r.host[0]}x${r.host[1]} host: bottom-left=${r.bottomLeft}, inside=${r.inHost}, ` +
    `named control groups overlapped=[${r.hits.join(", ") || "none"}], ` +
    `any button over the graph overlapped=[${r.overlapAny.join(", ") || "none"}]` };
});

// github#165
check("the developer menu's slow motion reaches the animation clock", async (p) => {
  // github#151 -- restores a control the page persists
  const storedWas = await storeSnap(p);
  const r = await p.j(`(function(){
    var menu = document.querySelector('[id$="ctxmenu"]');
    var pick = function (mul) {
      var b = ${DEV_RIGHT_CLICK}.menu.querySelector('[data-speed="' + mul + '"]');
      var checked = b.getAttribute("aria-checked");
      b.click();
      return checked;
    };
    var before = __vg.timeScale;
    __vg.setDevTools(true);
    var checked2Before = pick(2);
    var at2 = __vg.timeScale;
    pick(8);
    var at8 = __vg.timeScale;
    // Reopened at 8x, the 8x entry is the one that reads checked and Normal does not.
    ${DEV_RIGHT_CLICK};
    var marks = [].map.call(menu.querySelectorAll("[data-speed]"), function (b) {
      return b.getAttribute("data-speed") + ":" + b.getAttribute("aria-checked"); });
    menu.querySelector('[data-speed="1"]').click();
    var back = __vg.timeScale;
    __vg.setDevTools(false);
    __vg.timeScale = before;   // the suite's own fast clock, put back
    return { before: before, checked2Before: checked2Before, at2: at2, at8: at8,
             marks: marks, back: back, restored: __vg.timeScale };
  })()`);
  const ok = r.checked2Before === "false" && r.at2 === 2.5 && r.at8 === 10 &&
             r.marks.join(" ") === "1:false 2:false 4:false 8:true" &&
             r.back === 1.25 && r.restored === r.before;
  // github#151
  await storeBack(p, storedWas);
  return { ok, detail: `timeScale ${r.before} -> 2x=${r.at2} -> 8x=${r.at8} -> Normal=${r.back} ` +
    `(x1, x2, x4, x8 of the 1.25 default); reopened at 8x the marks read ` +
    `[${r.marks.join(", ")}]; restored to ${r.restored}` };
});

check("focus web stays above dim notes", async (p) => {
  const r = await p.j(`__vg.checkFocusWeb()`);
  // github#151 -- a report that never arrived is not an empty shape
  if (typeof r.node === "undefined" || typeof r.geomGaps === "undefined") {
    return { ok: false,
             detail: `checkFocusWeb() returned no report (${JSON.stringify(r).slice(0, 80)}) -- ` +
                     `nothing was measured, and this is not a shape with nothing to measure` };
  }
  if (!r.geomGaps) return { ok: true, detail: `${r.node} (degree ${r.degree}): no in-disc samples on this shape, nothing to measure` };
  return { ok: r.webOK,
           detail: `${r.node} (degree ${r.degree}, ${r.edges} edges): ${r.blueAtGaps} blue, ` +
                   `${r.dimAtGaps} dim, ${r.underLabel} under label/disc of ${r.geomGaps} in-disc samples` };
}, { on: "all" });

// github#40, design/0012
const KEYS = { Backspace: 8, ArrowLeft: 37, Escape: 27 };
async function pressKey(p, key, modifiers = 0) {
  const ev = { key, code: key, windowsVirtualKeyCode: KEYS[key] || 0, modifiers };
  await p.send("Input.dispatchKeyEvent", { type: "keyDown", ...ev });
  await p.send("Input.dispatchKeyEvent", { type: "keyUp", ...ev });
  await sleep(150);
}
const TRAIL = `(function(){
  var d = document.querySelector("#vg-detail"), c = d.hidden ? null : d.querySelector(".crumbs");
  return { open: !d.hidden, sel: __vg.state.selected,
           crumbs: c ? [].map.call(c.querySelectorAll("button.crumb"), function (b) { return b.textContent; }) : [],
           dots: !!(c && c.querySelector(".dots")), href: location.href,
           active: document.activeElement ? document.activeElement.tagName + "#" + document.activeElement.id : "" }; })()`;
async function trailState(p) { return p.j(TRAIL); }
async function selectBySearch(p) {
  return p.j(`(function(){
    var best = null, bd = -1;
    __vg.graph.forEachNode(function (id, a) { if (a.deg > bd) { bd = a.deg; best = id; } });
    var q = document.querySelector("#vg-q"); q.value = __vg.graph.getNodeAttribute(best, "label").slice(0, 12);
    q.dispatchEvent(new Event("input"));
    var hit = document.querySelector("#vg-hits [data-hit]"); if (!hit) return null;
    hit.click(); return { id: best, deg: bd }; })()`);
}
async function hop(p, n) {
  for (let i = 0; i < n; i++) {
    const ok = await p.j(`(function(){ var bs = document.querySelectorAll("#vg-detail [data-go]");
      var b = bs[Math.min(1, bs.length - 1)]; if (!b) return false; b.click(); return true; })()`);
    if (!ok) return i;
    await sleep(120);
  }
  return n;
}
// github#151 -- close the card, wait the flight out, then come home
async function closeCard(p) {
  await p.eval(`(function(){ var x = document.querySelector("#vg-detail .x"); if (x) x.click(); })(); void 0`);
  await settle(p);
  await toRest(p);
}
async function stepBack(p) {
  const ok = await p.j(`(function(){ var b = document.querySelector("#vg-detail .crumbs .nvb"); if (!b) return false; b.click(); return true; })()`);
  await sleep(160);
  return ok;
}

// github#134, design/0019
check("walk framing keeps the visible focus web on canvas", async (p) => {
  const rows = [];
  const storedWas = await storeSnap(p);
  const sheetWas = await p.j(`__vg.sheetOpen`);
  const panWas = await p.j(`__vg.panEnabled`);
  let hiddenGroup = null;
  try {
    for (const [width, height] of [[960, 960], [1600, 1000], [420, 900]]) {
      await p.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      await sleep(400);
      await settle(p);
      for (const rank of (width === 960 ? [0, 9, 99, 499, -1, -2, -3] : [0, 9, 99, 499, -1])) {
        if (rank === -2) {
          await p.eval(`__vg.setPanEnabled(false); void 0`);
          await sleep(500);
        }
        if (rank === -3) {
          hiddenGroup = await biggestGroup(p);
          await clickEye(p, hiddenGroup);
          await settle(p);
          await sleep(500);
        }
        const before = await p.j(`__vg.renderer.getCamera().getState()`);
        const picked = await p.j(`(function () {
          var G = __vg.graph, R = __vg.renderer, ids = [];
          G.forEachNode(function (id, a) {
            var d = R.getNodeDisplayData(id);
            if (!a.dupOf && d && !d.hidden) ids.push(id);
          });
          ids.sort(function (a, b) { return G.getNodeAttribute(b, "deg") - G.getNodeAttribute(a, "deg"); });
          var id = ids[${rank} === -1 ? ids.length - 1 : Math.min(Math.max(0, ${rank}), ids.length - 1)];
          if (!id) return null;
          var q = document.querySelector("#vg-q"); q.value = G.getNodeAttribute(id, "label");
          q.dispatchEvent(new Event("input"));
          var hit = Array.from(document.querySelectorAll("#vg-hits [data-hit]")).find(function (el) {
            return el.getAttribute("data-hit") === id;
          });
          if (!hit) return null;
          hit.click(); return id;
        })()`);
        await sleep(650);
        const r = await p.j(`(function () {
          var G = __vg.graph, R = __vg.renderer, id = __vg.state.selected;
          var dim = R.getDimensions(), set = {}, seen = {}, nodes = 0, offDots = 0, samples = 0, offCurve = 0;
          set[id] = true;
          G.forEachEdge(id, function (e, a, s, t) { set[s] = true; set[t] = true; });
          Object.keys(set).forEach(function (n) {
            var d = R.getNodeDisplayData(n);
            if (!d || d.hidden || (__vg.alpha[n] || 0) <= 0.004) { delete set[n]; return; }
            var v = R.graphToViewport(G.getNodeAttributes(n)), radius = R.scaleSize(d.size);
            nodes++;
            if (v.x - radius < -1 || v.x + radius > dim.width + 1 ||
                v.y - radius < -1 || v.y + radius > dim.height + 1) offDots++;
          });
          Object.keys(set).forEach(function (n) {
            G.forEachEdge(n, function (e, a, s, t) {
              if (seen[e] || !set[s] || !set[t]) return;
              seen[e] = true;
              var ed = R.getEdgeDisplayData(e); if (!ed || ed.hidden) return;
              var ps = R.graphToViewport(G.getNodeAttributes(s)), pt = R.graphToViewport(G.getNodeAttributes(t));
              var k = ed.type === "curve" ? ed.curvature || 0 : 0;
              var cx = (ps.x + pt.x) / 2 + (pt.y - ps.y) * k;
              var cy = (ps.y + pt.y) / 2 - (pt.x - ps.x) * k;
              for (var i = 0; i <= 40; i++) {
                var u = i / 40, v = 1 - u;
                var x = v * v * ps.x + 2 * v * u * cx + u * u * pt.x;
                var y = v * v * ps.y + 2 * v * u * cy + u * u * pt.y;
                samples++;
                if (x < 0 || x > dim.width || y < 0 || y > dim.height) offCurve++;
              }
            });
          });
          return { id: id, nodes: nodes, offDots: offDots, samples: samples, offCurve: offCurve,
                   ratio: R.getCamera().getState().ratio, camera: R.getCamera().getState() };
        })()`);
        const lockMoved = rank === -2 && (Math.abs(r.camera.x - before.x) > 1e-6 || Math.abs(r.camera.y - before.y) > 1e-6);
        rows.push({ width, height, rank, picked, lockMoved, ...r });
        if (rank === -2) await p.eval(`__vg.setPanEnabled(${panWas}); void 0`);
        if (hiddenGroup) {
          await clickEye(p, hiddenGroup);
          hiddenGroup = null;
          await settle(p);
        }
      }
    }
  } finally {
    await p.send("Emulation.clearDeviceMetricsOverride");
    await sleep(400);
    await closeCard(p);
    if (hiddenGroup) { await clickEye(p, hiddenGroup); await settle(p); }
    await p.eval(`(function () {
      __vg.setPanEnabled(${panWas});
      if (__vg.sheetOpen !== ${sheetWas}) document.querySelector("#vg-sheet").click();
    })(); void 0`);
    await sleep(500);
    await storeBack(p, storedWas);
  }
  const failed = rows.filter((r) => !r.picked || r.id !== r.picked || !r.nodes || r.offDots || r.offCurve || r.lockMoved || !Number.isFinite(r.ratio));
  return { ok: rows.length === 17 && !failed.length && rows.some((r) => r.samples > 0),
           detail: `${rows.length} landings, ${rows.reduce((n, r) => n + r.nodes, 0)} dots, ` +
             `${rows.reduce((n, r) => n + r.samples, 0)} curve samples; failures ${JSON.stringify(failed)}` };
}, { on: ["demo-vault", "test-vault"] });

check("only a hop lengthens the trail", async (p) => {
  await settle(p);
  const start = await selectBySearch(p);
  if (!start) return { ok: false, detail: "no search hit to select" };
  const s0 = await trailState(p);
  const n = await hop(p, 3);
  const s1 = await trailState(p);
  await selectBySearch(p);
  const s2 = await trailState(p);
  await hop(p, 1);
  const s3 = await trailState(p);
  await p.eval(`__vg.renderer.emit("clickStage", {}); void 0`).catch(() => {});
  await closeCard(p);
  const s4 = await trailState(p);
  const ok = s0.crumbs.length === 0 && n === 3 && s1.crumbs.length === 3 && s2.crumbs.length === 0 && s3.crumbs.length === 1 && !s4.open;
  return { ok, detail: `search hit: ${s0.crumbs.length} crumbs; after ${n} hops: ${s1.crumbs.length}; ` +
                       `a fresh search hit: ${s2.crumbs.length}; one more hop: ${s3.crumbs.length}; closed: card ${s4.open ? "STILL OPEN" : "hidden"}` };
});

check("stepping back never re-collects a hop", async (p) => {
  await settle(p);
  if (!(await selectBySearch(p))) return { ok: false, detail: "no search hit to select" };
  const n = await hop(p, 4);
  const s4 = await trailState(p);
  await stepBack(p);
  const s3 = await trailState(p);
  await stepBack(p);
  const s2 = await trailState(p);
  await closeCard(p);
  const ok = n === 4 && s4.crumbs.length === 3 && s4.dots && s3.crumbs.length === 3 && !s3.dots &&
             s2.crumbs.length === 2 && s2.href === s4.href && s4.sel !== s3.sel && s3.sel !== s2.sel;
  return { ok, detail: `after ${n} hops: ${s4.crumbs.length} crumbs shown${s4.dots ? " + ellipsis" : ""}; ` +
                       `back arrow: ${s3.crumbs.length}${s3.dots ? " + ellipsis" : ""}; again: ${s2.crumbs.length}; ` +
                       `href ${s2.href === s4.href ? "unchanged" : "CHANGED to " + s2.href}` };
});

check("a crumb click truncates the trail at the crumb", async (p) => {
  await settle(p);
  if (!(await selectBySearch(p))) return { ok: false, detail: "no search hit to select" };
  const n = await hop(p, 3);
  const before = await trailState(p);
  const target = await p.j(`(function(){ var b = document.querySelectorAll("#vg-detail .crumbs button.crumb")[1]; if (!b) return null; var t = b.textContent; b.click(); return t; })()`);
  await sleep(120);
  const after = await trailState(p);
  const title = await p.j(`document.querySelector("#vg-detail h2").textContent`);
  await closeCard(p);
  const ok = n === 3 && before.crumbs.length === 3 && after.crumbs.length === 1 && title === target;
  return { ok, detail: `${before.crumbs.length} crumbs, clicked the second (${JSON.stringify(target)}): ` +
                       `${after.crumbs.length} crumb left, card names ${JSON.stringify(title)}` };
});

check("the trail is not layout", async (p) => {
  await settle(p);
  const snap = `(function(){ var xs = []; __vg.graph.forEachNode(function (id, a) { xs.push(a.x, a.y); });
    return { pos: xs, plan: JSON.stringify(__vg.buildWedgePlan(false).cells.map(function (c) { return [c.key || c.g, c.rows, c.n]; })) }; })()`;
  const a = await p.j(snap);
  if (!(await selectBySearch(p))) return { ok: false, detail: "no search hit to select" };
  const n = await hop(p, 5);
  await stepBack(p);
  await stepBack(p);
  await sleep(500);
  const b = await p.j(snap);
  await closeCard(p);
  let moved = 0, worst = 0;
  for (let i = 0; i < a.pos.length; i += 2) {
    const d = Math.abs(a.pos[i] - b.pos[i]) + Math.abs(a.pos[i + 1] - b.pos[i + 1]);
    if (d > 1e-6) moved++;
    if (d > worst) worst = d;
  }
  const ok = n === 5 && moved === 0 && a.plan === b.plan;
  return { ok, detail: `${n} hops and 2 steps back: ${moved} of ${a.pos.length / 2} notes moved (worst ${worst.toFixed(3)} units), ` +
                       `plan ${a.plan === b.plan ? "identical" : "CHANGED"}` };
});

check("the page claims no keyboard shortcut", async (p) => {
  await settle(p);
  if (!(await selectBySearch(p))) return { ok: false, detail: "no search hit to select" };
  const n = await hop(p, 2);
  const before = await trailState(p);
  await pressKey(p, "Backspace");
  await pressKey(p, "ArrowLeft", 1);
  await pressKey(p, "Escape");
  const after = await trailState(p);
  await p.eval(`(function(){ var q = document.querySelector("#vg-q"); q.value = "ab"; q.focus(); })(); void 0`);
  await pressKey(p, "Backspace");
  const typed = await p.j(`document.querySelector("#vg-q").value`);
  await p.eval(`(function(){ var q = document.querySelector("#vg-q"); q.blur(); q.value = ""; q.dispatchEvent(new Event("input")); })(); void 0`);
  await closeCard(p);
  const ok = n === 2 && before.crumbs.length === 2 && after.crumbs.length === 2 && after.open &&
             after.sel === before.sel && after.href === before.href && typed === "a";
  return { ok, detail: `Backspace, Alt+ArrowLeft and Escape with the card open on ${before.crumbs.length} crumbs: ` +
                       `${after.crumbs.length} crumbs, card ${after.open ? "still open" : "CLOSED"}, ` +
                       `selection ${after.sel === before.sel ? "unchanged" : "CHANGED"}, ` +
                       `href ${after.href === before.href ? "unchanged" : "CHANGED to " + after.href}; ` +
                       `the search box still gets its own Backspace ("ab" -> ${JSON.stringify(typed)})` };
});

check("re-selecting the same note keeps the trail, and a filter does not clear it", async (p) => {
  await settle(p);
  if (!(await selectBySearch(p))) return { ok: false, detail: "no search hit to select" };
  const n = await hop(p, 3);
  const s0 = await trailState(p);
  await p.eval(`document.querySelector("#vg-detail .pin").click(); void 0`);
  await settle(p);
  const s1 = await trailState(p);
  await p.eval(`document.querySelector("#vg-detail .pin").click(); void 0`);
  await settle(p);
  const g = await p.j(`(function(){ var b = document.querySelector("#vg-detail .crumbs button.crumb"); var lb = b.textContent, id = null;
    __vg.graph.forEachNode(function (i, a) { if (id === null && a.label === lb) id = i; }); return __vg.graph.getNodeAttribute(id, "folder"); })()`);
  await clickEye(p, g);
  await settle(p);
  const s2 = await trailState(p);
  const off = await p.j(`document.querySelectorAll("#vg-detail .crumbs button.crumb.off").length`);
  await clickEye(p, g);
  await settle(p);
  const s3 = await trailState(p);
  await closeCard(p);
  const ok = n === 3 && s0.crumbs.length === 3 && s1.crumbs.length === 3 && s2.crumbs.length === 3 && s2.open && off >= 1 && s3.crumbs.length === 3;
  return { ok, detail: `${s0.crumbs.length} crumbs; pin toggle: ${s1.crumbs.length}; hiding ${g}: ${s2.crumbs.length} crumbs, ` +
                       `${off} marked hidden, card ${s2.open ? "open" : "CLOSED"}; shown again: ${s3.crumbs.length}` };
});

/* ------------------------------------------------- live rebuild (github#72) */

// github#72, design/0014
const LIVE_JS = `
  window.__live = {
    snap: function () {
      var pos = {}, band = {}, size = {};
      __vg.buildWedgePlan(false).cells.forEach(function (c) { band[c.g] = !!c.inner; });
      __vg.graph.forEachNode(function (id, a) {
        pos[a.path] = [a.x, a.y];
        size[a.path] = __vg.renderer.scaleSize(__vg.renderer.getNodeDisplayData(id).size);
      });
      return { pos: pos, band: band, size: size, n: __vg.graph.order };
    },
    drift: function (a, b) {
      var moved = 0, worst = 0, who = "", bands = 0, sized = 0, worstSize = 0;
      Object.keys(a.pos).forEach(function (k) {
        var p = a.pos[k], q = b.pos[k];
        if (!q) return;
        var d = Math.hypot(p[0] - q[0], p[1] - q[1]);
        if (d > worst) { worst = d; who = k; }
        if (d > 0.0001) moved++;
        var s = Math.abs((a.size[k] || 0) - (b.size[k] || 0));
        if (s > worstSize) worstSize = s;
        if (s > 0.0001) sized++;
      });
      Object.keys(a.band).forEach(function (g) {
        if (b.band[g] !== undefined && b.band[g] !== a.band[g]) bands++;
      });
      return { moved: moved, worst: +worst.toFixed(4), who: who, bands: bands,
               sized: sized, worstSize: +worstSize.toFixed(4) };
    },
    clone: function () { return JSON.parse(JSON.stringify(__vg.data())); },
    // design/0014
    withOneMore: function (path) {
      var d = window.__live.clone();
      var host = d.nodes[Math.floor(d.nodes.length / 2)];
      d.nodes.push({ id: path, label: "Zz Live Probe", folder: host.folder,
                     dirs: (host.dirs || []).slice(), sub: host.sub || "", type: "note",
                     tags: [], created: host.created, touched: host.touched, words: 0, deg: 0 });
      return d;
    },
    // Drop one note, and renumber the edges the way a real build of that vault would.
    without: function (at) {
      var d = window.__live.clone();
      d.nodes.splice(at, 1);
      d.edges = d.edges.filter(function (e) { return e.s !== at && e.t !== at; })
                       .map(function (e) { return { s: e.s > at ? e.s - 1 : e.s,
                                                    t: e.t > at ? e.t - 1 : e.t, w: e.w }; });
      return d;
    }
  }; void 0`;

check("a live rebuild with the same data moves nothing", async (p) => {
  await settle(p);
  await p.eval(LIVE_JS);
  const r = await p.j(`(function(){
    var was = window.__live.snap();
    var res = __vg.applyData(window.__live.clone());
    return { res: res, d: window.__live.drift(was, window.__live.snap()), busy: !!__vg.demo.busy() };
  })()`);
  const ok = r.res.applied && r.res.cascaded === false && r.d.moved === 0 && !r.busy;
  return { ok, detail: (r.res.applied ? `applied "${r.res.reason}"` : `REFUSED (${r.res.reason})`) +
                       `, cascaded ${r.res.cascaded}, ${r.d.moved} note(s) moved, ` +
                       `worst ${r.d.worst}, no cascade started` };
}, { on: "all" });

// github#120
// github#151 -- leaves vg.shown: see the note on "word counts land by path"
check("a rebuild waits for a drag, and a right-click is not a drag", async (p) => {
  await settle(p);
  await p.eval(LIVE_JS);
  const DOWN = (b) => `el.dispatchEvent(new MouseEvent('mousedown', ` +
                      `{ bubbles: true, button: ${b}, clientX: 8, clientY: 8 }));`;
  const UP = `el.dispatchEvent(new MouseEvent('mouseup', ` +
             `{ bubbles: true, button: 0, clientX: 8, clientY: 8 }));`;
  const EL = `var el = document.querySelector('#vg-graph .vg-layer-mouse'); if (!el) return { noCanvas: true };`;

  // github#120 -- refused, and refused FOR THAT REASON
  const held = await p.j(`(function(){ ${EL}
    window.__live.a = window.__live.snap();
    window.__live.orig = window.__live.clone();
    ${DOWN(0)}
    var res = __vg.applyData(window.__live.withOneMore('__live/Zz Drag Probe.md'));
    var order = __vg.graph.order;
    ${UP}
    return { res: res, orderWhileHeld: order, before: window.__live.a.n };
  })()`);

  // github#120 -- the 250 ms grace, the 120 ms drain, then the cascade
  await sleep(600);
  await settle(p);
  const landed = await p.j(`__vg.graph.order`);

  // github#120 -- a context menu is not a drag
  const rclick = await p.j(`(function(){ ${EL}
    ${DOWN(2)}
    var res = __vg.applyData(window.__live.orig);
    ${UP}
    return res;
  })()`);
  await settle(p);

  // github#120 -- put the disc back for the other live checks
  await p.j(`__vg.applyData(window.__live.orig)`);
  await settle(p);

  const ok = held.res && held.res.applied === false && held.res.busy === "drag" &&
             held.res.queued === true && held.orderWhileHeld === held.before &&
             landed === held.before + 1 &&
             rclick && rclick.applied === true;
  return { ok, detail: held.noCanvas ? "no mouse layer to dispatch on" :
    `held: ${held.res.applied ? "APPLIED (should have waited)" : `refused "${held.res.reason}" busy "${held.res.busy}"`}` +
    `, order while held ${held.orderWhileHeld} (was ${held.before}), after release ${landed}` +
    `; right-click: ${rclick.applied ? `applied "${rclick.reason}"` : `REFUSED "${rclick.busy}" -- a context menu deferred the rebuild`}` };
  // github#151 -- leaves press.vg-legend too: a rebuild builds a new legend
}, { on: "all", leaves: ["vg.shown", "press.vg-legend"] });

check("the invalidation registry names every cache a live rebuild stales", async (p) => {
  const names = await p.j("__vg.invalidations()");
  const want = ["timeline", "heatmap tally", "hop trail", "selection, hover and pins", "search hits",
                "tag filing and sub order", "recent lens"];
  const missing = want.filter((w) => !names.includes(w));
  return { ok: missing.length === 0,
           detail: missing.length ? `MISSING: ${missing.join(", ")}` : `${names.length}: ${names.join("; ")}` };
});

check("a live rebuild lands on the layout a fresh relayout gives", async (p) => {
  await settle(p);
  await p.eval(LIVE_JS);
  const start = await p.j(`(function(){ window.__live.a = window.__live.snap();
                                        return { n: window.__live.a.n }; })()`);
  const res = await p.j(`__vg.applyData(window.__live.withOneMore("__live/Zz Live Probe.md"))`);
  await settle(p);
  // decisions/0011-a-live-rebuild-retakes-the-geometry-lock-at-rest, github#21
  const after = await p.j(`(function(){
    var landed = window.__live.snap();
    __vg.relayout();
    return { d: window.__live.drift(landed, window.__live.snap()),
             zero: __vg.checkZeroWeightInvariance(),
             lattice: __vg.buildWedgePlan(false).cells.length,
             exit: __vg.lastCascade().exit };
  })()`);
  const moved = await p.j(`window.__live.drift(window.__live.a, window.__live.snap())`);
  // design/0014
  await p.j(`__vg.applyData(window.__live.clone().nodes.length > ${start.n}
                            ? window.__live.without(window.__live.clone().nodes.length - 1)
                            : window.__live.clone())`);
  await settle(p);
  const back = await p.j(`window.__live.drift(window.__live.a, window.__live.snap())`);
  const ok = res.applied && res.added === 1 && res.cascaded &&
             after.d.moved === 0 && after.d.sized === 0 && after.d.bands === 0 &&
             after.zero.invariantOK !== false && back.moved === 0;
  return { ok, detail: `${start.n} -> ${start.n + 1} notes, cascade ${after.exit}; ` +
                       `settle vs fresh relayout: ${after.d.moved} moved / ${after.d.sized} resized, ` +
                       `${after.d.bands} band flip(s); the add moved ${moved.moved} of ${start.n} ` +
                       `notes, worst ${moved.worst}; restored to ${back.moved} off original` };
}, { on: WALK, clock: "real" });

check("a live rebuild re-arms the chip, so a note that arrives inside its window is lit", async (p) => {
  // github#70, github#72
  await settle(p);
  await p.eval(LIVE_JS);
  const ref = await newestDay(p);
  if (!ref) return { ok: false, detail: "no note in this vault carries the date the band counts" };
  const r = await p.j(`(function(){
    var PATH = "__live/Zz Recent Probe.md";
    __vg.setRecent("today", ${ref.ms});
    var before = 0;
    __vg.graph.forEachNode(function(i){ if (__vg.isHighlighted(i)) before++; });
    var d = window.__live.clone();
    var host = d.nodes[Math.floor(d.nodes.length / 2)];
    d.nodes.push({ id: PATH, label: "Zz Recent Probe", folder: host.folder,
                   dirs: (host.dirs || []).slice(), sub: host.sub || "", type: "note",
                   tags: (host.tags || []).slice(), created: ${JSON.stringify(ref.key)},
                   touched: ${JSON.stringify(ref.key)}, words: 0, deg: 0 });
    var res = __vg.applyData(d);
    var lit = 0, probe = null;
    __vg.graph.forEachNode(function(i, a){
      if (__vg.isHighlighted(i)) lit++;
      if (a.path === PATH) probe = i;
    });
    return { applied: !!res.applied, reason: res.reason, before: before, lit: lit,
             probe: probe, probeLit: probe !== null && __vg.isHighlighted(probe) };
  })()`);
  // github#70
  await p.j(`(function(){
    __vg.setRecent(null);
    var d = window.__live.clone();
    var at = -1;
    d.nodes.forEach(function(n, i){ if (n.id === "__live/Zz Recent Probe.md") at = i; });
    return at >= 0 ? !!__vg.applyData(window.__live.without(at)).applied
                   : !!__vg.applyData(d).applied;
  })()`);
  await settle(p);
  const ok = r.applied && r.probe !== null && r.probeLit && r.lit === r.before + 1;
  return { ok, detail: r.applied
    ? `${ref.key}: ${r.before} lit -> ${r.lit} after one arrival on that day, ` +
      `probe ${r.probe === null ? "NOT IN THE GRAPH" : (r.probeLit ? "lit" : "DARK -- the set went stale")}`
    : `rebuild refused: ${r.reason}` };
}, { on: "all" });

// github#151 -- leaves vg.shown: the new count is the thing under test
check("word counts land by path, which is the only thing a live rebuild keeps", async (p) => {
  await settle(p);
  await p.eval(LIVE_JS);
  const start = await p.j(`window.__live.snap().n`);
  // design/0014
  const r = await p.j(`(function(){
    window.__live.orig = window.__live.clone();
    var res = __vg.applyData(window.__live.without(1));
    var ids = __vg.graph.nodes(), d = __vg.data();
    var diverged = 0, sample = null;
    for (var i = 0; i < d.nodes.length; i++) {
      var byIndex = String(i), byPath = d.nodes[i].id;
      var here = __vg.graph.hasNode(byIndex)
        ? __vg.graph.getNodeAttribute(byIndex, "path") : null;
      if (here !== byPath) diverged++;
      // design/0014
      if (!sample && here !== null && here !== byPath) sample = { i: i, path: byPath, atIndex: here };
    }
    var landed = null, bystander = null;
    if (sample) {
      __vg.setWords(sample.path, 424242);
      __vg.graph.forEachNode(function (id, a) {
        if (a.path === sample.path) landed = a.words;
        if (sample.atIndex && a.path === sample.atIndex) bystander = a.words;
      });
    }
    return { res: res, n: ids.length, diverged: diverged, sample: sample,
             landed: landed, bystander: bystander,
             missing: __vg.setWords("__live/not a note.md", 1) };
  })()`);
  await settle(p);
  await p.j(`__vg.applyData(window.__live.orig)`);
  await settle(p);
  const ok = r.res.applied && r.diverged > 0 && r.landed === 424242 &&
             r.bystander !== null && r.bystander !== 424242 && r.missing === false;
  return { ok, detail: r.sample
    ? `${start} notes, one removed; index and id disagree for ${r.diverged} note(s) ` +
      `(index ${r.sample.i} now holds a different note); setWords by path landed on the right ` +
      `one (${r.landed}), the note at that index kept ${r.bystander}; a deleted path returns false`
    : `index and id never diverged -- this check cannot see the defect it exists for` };
  // github#151 -- leaves press.vg-legend too: a rebuild builds a new legend
}, { on: WALK, clock: "real", leaves: ["vg.shown", "press.vg-legend"] });

// github#142
check("an idle PNG export carries the graph, not just the background and the logo", async (p) => {
  await camReset(p);
  await settle(p);
  // github#142
  await sleep(1200);
  await p.eval(`new Promise(function (r) { requestAnimationFrame(function () { requestAnimationFrame(r); }); })`);
  const r = await p.eval(pngCaptureJs({
    api: "__vg", button: "document.querySelector('#vg-png')",
    logo: "document.querySelector('#vg-logo')", stage: "document.querySelector('#vg-graph')",
  }));
  return { ok: pngCarriesGraph(r), detail: pngCaptureDetail(r) };
});


// github#155, decisions/0016 -- a real window resize, never a metrics override
async function fitViewport(p, want = TUNED_VIEWPORT) {
  // github#155 -- p.eval, not p.j: p.j is installed after the intro wait
  const read = async () => JSON.parse(
    await p.eval("JSON.stringify({ w: innerWidth, h: innerHeight })"));
  let got = await read().catch(() => null);
  if (!got) return null;
  let id = null;
  try { id = (await p.send("Browser.getWindowForTarget", {})).windowId; }
  catch { return got; }
  // github#155 -- a second pass, for a window manager that clamped the first
  for (let i = 0; i < 2 && got; i++) {
    let bounds;
    try { bounds = (await p.send("Browser.getWindowBounds", { windowId: id })).bounds; }
    catch { return got; }
    const next = nextBounds(bounds, got, want);
    if (!next) return got;
    try { await p.send("Browser.setWindowBounds", { windowId: id, bounds: next }); }
    catch { return got; }
    await sleep(250);
    got = await read().catch(() => got);
  }
  return got;
}

async function settle(p, ms = 6000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!(await p.j("!!__vg.demo.busy()").catch(() => false))) return true;
    if (Date.now() > deadline) {
      const who = await p.j("__vg.demo.busyWhy()").catch(() => null);
      console.log("         ! settle gave up after " + ms + "ms, still busy: " +
                  (who ? Object.keys(who).filter(function (k) { return who[k]; }).join(", ") || "nothing?"
                       : "could not ask"));
      return false;
    }
    await sleep(120);
  }
}

/* ---------------------------------------------------------------- the run */

async function runOne(vault, work) {
  const mine = work && work.checks ? work.checks : selected();
  const slot = GRID && work && work.slot !== undefined ? gridSlot(work.slot, work.slots) : null;
  const lines = [];
  const log = (m) => lines.push(m === undefined ? "" : String(m));
  let url = (work && work.url) || arg("url", "");
  let scratch = null;
  if (!url) {
    scratch = join(runDir("vg-smoke-build-"), "vault-graph.html");
    const b = spawnSync(process.execPath,
                        [join(HERE, "..", "src", "build-graph.mjs"), "--out", scratch]
                          .concat(vault ? ["--vault", vault] : []),
                        { encoding: "utf8" });
    log((b.stdout || "").trimEnd());
    if (b.status !== 0) throw new Error("build-graph.mjs failed:\n" + (b.stderr || ""));
    const m = /^wrote (.+) \(/m.exec(b.stdout || "");
    if (!m) throw new Error("could not tell where the build landed; pass --url");
    url = pathToFileURL(m[1].trim()).href;
  }
  log(`checking ${url}\n`);

  const PORT = PINNED_PORT || (work && work.port) || (await freePort());

  try {
    if (!PINNED_PORT) throw new Error("not pinned");
    await json(PORT, "/json/version");
    throw new Error(
      `something is already serving CDP on port ${PORT}.\n` +
      "A previous run leaked its browser, and attaching to it would silently measure the\n" +
      "wrong page -- see killBrowser() at the bottom of this file. Close it and re-run:\n\n" +
      "  taskkill /F /IM chrome.exe /FI \"WINDOWTITLE eq vault-graph*\"\n\n" +
      "or kill whatever is holding the port."
    );
  } catch (e) {
    if (/already serving CDP/.test(e.message)) throw e;
  }

  // github#197
  if (interrupted()) throw new Error("interrupted before this job's browser started");
  const profile = runDir("vg-smoke-");
  // github#129
  // github#155 -- no window ever takes the keyboard, so nothing to hand back
  const focus = HEADLESS ? null : await keepFocus();
  // github#155 -- the flag list lives in smoke-shape.mjs, where it is asserted
  const chrome = spawn(chromeExe(), chromeArgs({
    url, port: PORT, profile, headless: HEADLESS,
    windowPos: slot ? `--window-position=${slot.x},${slot.y}`
             : (HEADED || HEADLESS) ? null : leftWindowPos(),
    windowSize: slot ? `${slot.w},${slot.h}` : "1600,1000",
  }), { stdio: ["ignore", "ignore", "pipe"], detached: false });
  if (focus) void focus.watch(chrome.pid);
  // github#197
  const lane = { chrome, port: PORT, profile };
  LANES.add(lane);

  const chromeSaid = [];
  if (chrome.stderr) {
    chrome.stderr.setEncoding("utf8");
    chrome.stderr.on("data", (d) => {
      for (const line of String(d).split("\n")) {
        const t = line.trim();
        if (t) chromeSaid.push(t);
      }
      while (chromeSaid.length > 40) chromeSaid.shift();
    });
  }
  let chromeGone = null;
  chrome.on("exit", (code, sig) => { chromeGone = "exit " + code + (sig ? " " + sig : ""); });

  let page = null;
  try {
    const want = url.split("/").slice(-2)[0] || url;
    const deadline = Date.now() + 25000;
    for (;;) {
      try { page = await attach(PORT, want); break; }
      catch (e) { if (Date.now() > deadline) throw e; await sleep(400); }
    }
    // github#186, github#192 -- only a window this run placed on the hook's screen
    if (process.platform === "win32" && !slot && !HEADED && !HEADLESS) {
      const { bounds } = await page.send("Browser.getWindowForTarget");
      const screen = harnessScreen();
      if (bounds.left < screen.x || bounds.top < screen.y ||
          bounds.left + bounds.width > screen.x + screen.w || bounds.top + bounds.height > screen.y + screen.h) {
        throw new Error("Chrome is outside the claimed screen: " + JSON.stringify(bounds));
      }
      log("Chrome bounds verified on the claimed screen: " + JSON.stringify(bounds));
    }
    // github#104
    if (!BROWSER) { try { BROWSER = (await json(PORT, "/json/version")).Browser; } catch { void 0; } }
    // github#146 -- the list the checks see, and may edit
    const errorLog = makeErrorLog(page);

    let at = "";
    for (const wait = Date.now() + 8000; ;) {
      at = await page.eval("location.href").catch(() => "");
      if (!at || at === url || Date.now() > wait) break;
      await sleep(250);
    }
    if (at && at !== url) {
      throw new Error(
        `attached to the wrong page.\n  wanted ${url}\n  got    ${at}\n` +
        "That is a leaked browser from an earlier run, not a defect in the page."
      );
    }

    // github#155 -- the frame, before the intro lands in it
    if (HEADLESS) {
      const saw = await fitViewport(page).catch(() => null);
      if (!saw || saw.w !== TUNED_VIEWPORT.w || saw.h !== TUNED_VIEWPORT.h) {
        // github#155 -- said, never silently tolerated
        log(`  ! headless viewport is ${saw ? saw.w + "x" + saw.h : "unreadable"}, not ` +
            `${TUNED_VIEWPORT.w}x${TUNED_VIEWPORT.h} -- frame-relative checks measure a ` +
            `different stage than the thresholds were tuned in`);
      }
    }

    const ready = Date.now() + 30000;
    for (;;) {
      const ok = await page.eval("!!(window.__vg && __vg.heat && __vg.state.until === null)").catch(() => false);
      if (ok) break;
      if (Date.now() > ready) throw new Error("page never finished its intro");
      await sleep(300);
    }

    // github#151 -- await the expression before stringifying it
    page.j = async (expr) =>
      JSON.parse(await page.eval(`(async function () { return JSON.stringify(await (${expr})); })()`));

    // github#7
    // github#63
    const FRAME_PROBE = `new Promise(function(r){
      var n = 0, t0 = performance.now();
      (function tick(){ n++; if (performance.now() - t0 < 600) requestAnimationFrame(tick);
                        else r({frames: n, ms: Math.round(performance.now() - t0)}); })();
    })`;
    let fps = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      fps = await page.eval(FRAME_PROBE).catch(() => ({ frames: 0, ms: 0 }));
      if (fps && fps.frames >= 5) break;
      await sleep(500);
    }
    if (!fps || fps.frames < 5) {
      throw new Error(
        `the page is not animating -- ${fps.frames} frame(s) in ${fps.ms}ms.\n` +
        "Every check here measures something a frame produced, so the run would report six\n" +
        "unrelated-looking failures instead of this one. The usual cause is Chrome\n" +
        "backgrounding the off-screen window; the launch flags above are what prevent it."
      );
    }
    const ctx = { get errors() { return errorLog.errors; } };

    // github#113
    const nativeClock = await page.j("__vg.timeScale").catch(() => 1.25);

    // github#113
    await settle(page, 20000);

    // github#146
    const { failed, ran, timings, audit } = await runChecks({
      checks: mine, page, ctx, log, settle,
      chromeState: () => ({ gone: chromeGone, said: chromeSaid }),
      // github#151
      fastClock: FAST_CLOCK, nativeClock, stateAudit: !!AUDIT, stateBoundary: BOUNDARY
    });

    const total = timings.reduce((a, t) => a + t.ms, 0);
    const slow = timings.slice().sort((a, b) => b.ms - a.ms).slice(0, 5);
    log(`\n${ran - failed}/${ran} passed in ${(total / 1000).toFixed(0)}s`);
    log("slowest: " + slow.map((t) => `${t.name} ${(t.ms / 1000).toFixed(1)}s`).join(", "));
    return { failed, ran, lines, timings, audit };
  } finally {
    try { if (page) await page.send("Browser.close"); } catch { }
    if (page) page.close();

    await killBrowser(chrome, PORT);
    // github#197
    await exited(chrome, 5000);
    removeDir(profile);
    LANES.delete(lane);
    if (scratch) removeDir(dirname(scratch));
  }
}

// github#197
/** @type {Set<{ chrome: import("node:child_process").ChildProcess, port: number, profile: string }>} */
const LANES = new Set();
/** @type {string[]} */
const BUILDS = [];

// github#7
async function killBrowser(child, PORT) {
  const gone = async () => {
    try { await json(PORT, "/json/version"); return false; } catch { return true; }
  };

  try {
    const b = await attach(PORT, "");
    await b.send("Browser.close").catch(() => {});
    b.close();
  } catch {}
  for (let i = 0; i < 20; i++) {
    if (await gone()) return;
    await sleep(100);
  }

  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  }
  try { child.kill(); } catch {}
  for (let i = 0; i < 20; i++) {
    if (await gone()) return;
    await sleep(100);
  }

  if (process.platform === "win32") {
    const out = spawnSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" }).stdout || "";
    const owners = new Set();
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes("127.0.0.1:" + PORT) && !line.includes("[::1]:" + PORT)) continue;
      const pid = line.trim().split(/\s+/).pop();
      if (/^\d+$/.test(pid) && pid !== "0") owners.add(pid);
    }
    for (const pid of owners) spawnSync("taskkill", ["/PID", pid, "/T", "/F"], { stdio: "ignore" });
    for (let i = 0; i < 20; i++) {
      if (await gone()) return;
      await sleep(100);
    }
  }

  console.log(`  !! a browser is still holding port ${PORT} after teardown`);
}

/* ------------------------------------------------------- which vaults, and why
 *
 * THREE SHAPES, BY DEFAULT. Every constant in this project was tuned against one vault --
 * ~450 notes, nine top-level folders, one dominant folder -- and the ones that look most
 * like arbitrary tuning are exactly the ones another shape breaks: twelve colour slots, three
 * named tint slots, a 6-degree minimum wedge, a 52-week heatmap window, and a band
 * balancer that has to satisfy three requirements it cannot always satisfy at once.
 *
 * So the suite checks a small vault AND a large one AND a lopsided one, and it stopped being
 * optional the day a change passed at 450 notes and broke the band split at 10,000.
 *
 *   demo vault   1400 notes over nine years: two dense recent ones (85% of notes) behind a
 *                genuinely sparse tail, 18 of 108 possible months empty
 *                (scripts/make-demo-vault.mjs). The shape a vault in real use has, the one
 *                the date ribbon is worth looking at on, and -- since github#23 -- the one
 *                shape in this trio that actually exercises the compact axis rather than
 *                skipping past it (10k and shape stay evenly populated, no real gaps).
 *   10k vault    synthetic and deliberately awkward: more top-level folders than there are
 *                colour slots, sliver folders beside a dominant one, five levels of
 *                nesting, and ten years of dates (scripts/make-test-vault.mjs).
 *   shape vault  954 notes where ONE GROUP HOLDS 77% and a single unlinked note sits at
 *                the vault root (scripts/make-shape-vault.mjs). Added after a reported
 *                vault failed three checks that both shapes above passed (github#5):
 *                neither has a dominant group, so a spurious row vanishes into the
 *                maximum instead of moving the outer radius, and neither has an unlinked
 *                note sorting ahead of every real folder.
 *
 * ALL THREE LIVE IN ONE SHARED STORE, beside the main repo, and invalidate themselves.
 *
 * They used to be generated into each checkout's own root, and only when the directory was
 * missing -- so every worktree kept whatever it generated whenever, indefinitely. That cost a
 * blocked push and a full HEAD-vs-branch bisect on 2026-08-24: the develop checkout held a
 * 468-note demo vault from the day before the generator was fixed, the feature worktree held
 * the 1,406-note one from after, and two checks failed on fixture content while the code was
 * innocent ("hovering '2021' haloed 0 of its 0 notes" -- a year that vault genuinely did not
 * populate). The verdict of the push gate depended on which directory you pushed from.
 *
 * So a fixture now lives at <main repo>/.fixtures/<name>-<digest8>, where the digest is
 * sha256 over the CONTENTS of all three generator scripts plus this fixture's args -- content,
 * not mtime, because a branch switch rewrites mtimes without changing a byte, and all three
 * sources feed every digest because make-demo-vault delegates to make-test-vault. Every
 * worktree resolves the same store through git's common dir, so the gate sees one fixture set
 * no matter where the push runs. Editing a generator changes the digest and the next run
 * regenerates; nothing needs to remember to delete anything.
 *
 * A fixture also AGES BY DESIGN: --end defaults to today so the 52-week heatmap window stays
 * exercised, which means the newest note recedes from the real clock from the moment it is
 * written. The stamp in each fixture carries its generation day, and anything older than
 * FIXTURE_MAX_AGE_DAYS regenerates -- the first run each week pays the ~10-30s, everyone else
 * reuses. A leftover fixture directory in a checkout root is ignored with a one-line notice;
 * --vault remains the explicit override for pointing the suite at any vault on purpose.
 *
 * EXCEPT THE 10k AND DEMO VAULTS, WHOSE --end IS PINNED. Their goldens are not day-invariant:
 * daily notes are named by date and filed into year-month subfolders, so moving --end renames
 * and refiles them, and the subfolder cells move with them. Measured 2026-09-04: the 10k
 * failed "layout matches its golden snapshot" with 893 notes moved on develop itself. The
 * demo vault delegates to the same generator and was assumed safe; measured 2026-09-29 (github
 * #186), its golden holds for --end 09-20 to 09-22, moves 3 notes at 09-23 and 31 at 09-27.
 * The shape vault has no date-derived folders and still ages, so it carries the live window.
 * So both are generated with --end fixed at a day their goldens hold, and a pinned fixture
 * does not age (there is nothing for a weekly refresh to change). It costs both the live
 * half of the heatmap-window check,
 * which the shape vault still carries.
 *
 * github#106, decisions/0013 -- a stamp is not proof the vault is usable
 *
 * All three are gitignored and generated on demand, and NONE NEEDS A VAULT OF YOURS. The
 * demo vault used to be a mirror of the author's real one, which meant it needed
 * OBSIDIAN_VAULT and was skipped with a notice when there was none -- so on a contributor's
 * machine "the suite passed" meant part of the suite ran. It is a declared structure now, so
 * every shape always runs and the skip branch is gone. The mirror still exists as an opt-in
 * (scripts/make-mirror-vault.mjs) for checking against a real vault on purpose.
 *
 * THE TWO DATE SHAPES ARE THE POINT of having them, as much as the sizes. Two dense years
 * and a decade with a thin tail break different things: the ribbon's bar scale was tuned on
 * one and read as a solid slab on the other, and the heatmap's 52-week window covers most of
 * the first and a tenth of the second.
 */
function resolveVaults() {
  const explicit = argAll("vault");
  if (explicit.length) return explicit.map((v) => ({ path: v, label: v }));
  if (arg("url", "")) return [{ path: "", label: "the page passed with --url" }];

  const out = [];
  // github#86 -- hashes ONLY its own generator; the other three do not move
  const TAG_GENERATORS = ["make-tag-vault.mjs"];
  // github#71 -- delegates to nothing, so it gets its OWN list
  const SPEC_GENERATORS = ["make-spec-vault.mjs"];
  const storeRoot = fixtureStore(ROOT);

  const todayDay = () => new Date().toISOString().slice(0, 10);
  const ageDays = (day) => Math.floor((Date.parse(todayDay()) - Date.parse(day)) / 86400000);

  const gen = (script, args, name, label, gens) => {
    const digest = fixtureDigest(args, gens);
    const dir = join(storeRoot, `${name}-${digest}`);
    const stampPath = join(dir, ".stamp.json");
    let fresh = false;
    if (existsSync(stampPath)) {
      try {
        const st = JSON.parse(readFileSync(stampPath, "utf8"));
        const pinned = args.indexOf("--end") >= 0;
        fresh = st.digest === digest &&
                (pinned || (typeof st.day === "string" && ageDays(st.day) <= FIXTURE_MAX_AGE_DAYS));
      } catch { fresh = false; }
    }
    if (fresh) {
      // github#106 -- a stamp is not proof the vault is usable
      const health = checkFixture(dir);
      if (!health.ok) {
        console.log(`fixture ${name} is corrupt: ${health.why} -- regenerating`);
        fresh = false;
      }
    }
    if (!fresh) {
      console.log(`generating ${label} ...`);
      const building = join(storeRoot, `.building-${name}-${process.pid}`);
      rmSync(building, { recursive: true, force: true });
      mkdirSync(storeRoot, { recursive: true });
      const r = spawnSync(process.execPath, [join(HERE, script), "--out", building, ...args],
                          { encoding: "utf8" });
      if (r.status !== 0) {
        console.log(`  cannot generate ${label}: ${(r.stderr || "").trim().split("\n")[0]}`);
        rmSync(building, { recursive: true, force: true });
        return;
      }
      // github#106 -- counted, then checked before it is published
      stampFixture(building, { digest, script, args, notes: countNotes(building) });
      const built = checkFixture(building);
      if (!built.ok) {
        console.log(`  cannot generate ${label}: ${built.why}`);
        rmSync(building, { recursive: true, force: true });
        return;
      }
      for (const d of readdirSync(storeRoot)) {
        if (d.startsWith(`${name}-`) || (d.startsWith(`.building-${name}-`) && d !== `.building-${name}-${process.pid}`)) {
          rmSync(join(storeRoot, d), { recursive: true, force: true });
        }
      }
      renameSync(building, dir);
    }
    if (existsSync(join(ROOT, name))) {
      console.log(`  note: ${name}/ exists in this checkout and is IGNORED -- the suite uses ` +
                  `the shared store (${dir}); pass --vault to use a specific vault on purpose`);
    }
    const desc = describeFixture(dir);
    out.push({ path: dir, label, fixture: desc ? { name, ...desc } : null });
  };

  // github#199, github#186
  gen("make-demo-vault.mjs", ["--end", "2026-09-22"], "demo-vault", "the demo vault (sparse tail, 2 dense years)");
  gen("make-test-vault.mjs", ["--notes", "10000", "--years", "10", "--end", "2026-08-28"],
      "test-vault", "the 10k synthetic vault (10 years)");
  gen("make-shape-vault.mjs", [], "shape-vault", "the dominant-folder vault");
  // github#86, design/0015 -- the only tag-ORGANISED fixture; --end pinned
  gen("make-tag-vault.mjs", ["--end", "2026-09-09"], "tag-vault",
      "the tag-organised vault (nested tags, 8% untagged)", TAG_GENERATORS);
  // github#71 -- --end PINNED: its dated subfolders would age out weekly
  gen("make-spec-vault.mjs", ["--end", "2026-09-08"], "spec-vault",
      "the sortspec vault (wedges out of name order)", SPEC_GENERATORS);

  if (!out.length) throw new Error("no vault to check, and none could be generated");
  return out;
}

async function buildFor(v) {
  if (arg("url", "")) return "";
  const scratch = join(runDir("vg-smoke-build-"), "vault-graph.html");
  BUILDS.push(dirname(scratch));
  const b = spawnSync(process.execPath,
                      [join(HERE, "..", "src", "build-graph.mjs"), "--out", scratch]
                        .concat(v.path ? ["--vault", v.path] : [])
                        .concat(v.build || []),
                      { encoding: "utf8" });
  // github#106 -- fail here, before any browser is launched
  if (b.status !== 0) {
    const lines = (b.stderr || "").split("\n").map((s) => s.trim()).filter(Boolean);
    const why = lines.find((s) => /^Error:/.test(s)) || lines[0] || `exit ${b.status}`;
    throw new Error(`cannot build ${v.label}: ${why.replace(/^Error:\s*/, "")}`);
  }
  const m = /^wrote (.+) \(/m.exec(b.stdout || "");
  if (!m) throw new Error(`cannot build ${v.label}: build-graph.mjs did not say where the build landed`);
  console.log((b.stdout || "").trimEnd());
  return pathToFileURL(m[1].trim()).href;
}

async function main() {
  const picked = selected();
  // github#155 -- say which filter emptied the set, not just --only
  if ((ONLY.length || LANE !== "all") && !picked.length) {
    const how = [ONLY.length ? `--only ${ONLY.join(", ")}` : "", LANE !== "all" ? `--lane ${LANE}` : ""]
      .filter(Boolean).join(" with ");
    throw new Error(`${how} matched none of the ${all.length} checks`);
  }
  // github#155 -- the lane is part of what this run is
  if (LANE !== "all") {
    const fast = all.filter((c) => c.clock !== "real").length;
    console.log(`--lane ${LANE}: ${LANE === "fast" ? fast : all.length - fast} of ${all.length} ` +
                `checks run on the ${LANE === "fast" ? "fast" : "real"} clock`);
  }
  if (ONLY.length) {
    console.log(`--only: ${picked.length} of ${all.length} checks -- ` +
                picked.map((c) => c.name).join("; "));
  }
  if (ONLY.length || LANE !== "all") console.log("");
  // github#104 -- captured before anything is built from it
  const builtFrom = startRun(ROOT);
  const vaults = resolveVaults();
  console.log(`checking ${vaults.length} vault(s): ${vaults.map((v) => v.label).join(", ")}` +
              // github#155 -- a run that took no screen lock says so
              (HEADLESS ? " -- headless, no window placed and no screen lock taken" : ""));

  const lanePorts = PINNED_PORT ? [] : await freePorts(Math.max(WIDTH, 1));

  // github#113
  const jobs = [];
  for (const v of vaults) {
    const mine = picked.filter((c) => runsOn(c, v.fixture));
    if (!mine.length) { console.log(`  ${v.label}: no selected check runs here`); continue; }
    const url = await buildFor(v);
    const atRest = url ? url + (url.indexOf("?") < 0 ? "?rest" : "&rest") : url;
    const rest = mine.filter((c) => !needsIntro(c) && !needsPristine(c));
    const intro = mine.filter(needsIntro);
    // github#79
    const pristine = mine.filter(needsPristine);
    // github#113, github#101
    const walk = WIDTH > 1 ? rest.filter((c) => c.clock === "real") : [];
    const fast = WIDTH > 1 ? rest.filter((c) => c.clock !== "real") : rest;
    if (walk.length) jobs.push({ vault: v, checks: walk, tag: v.label + " (walk)", url: atRest, walk: true });
    if (fast.length) jobs.push({ vault: v, checks: fast, tag: v.label, url: atRest });
    if (intro.length) jobs.push({ vault: v, checks: intro, tag: v.label + " (intro)", url });
    // github#79
    if (pristine.length) {
      jobs.push({ vault: v, checks: pristine, tag: v.label + " (pristine)", url: atRest });
    }
  }
  // github#113
  const homeless = picked.filter((c) => !jobs.some((jb) => jb.checks.includes(c)));
  if (homeless.length) {
    throw new Error(`${homeless.length} selected check(s) run on no available fixture -- ` +
                    `${homeless.map((c) => `"${c.name}" (${c.on === "all" ? "all" : c.on.join("/")})`).slice(0, 4).join("; ")}` +
                    (homeless.length > 4 ? "; ..." : ""));
  }
  console.log("");

  const failures = new Map();
  const ran = new Map();
  // github#113
  const timingsOut = [];
  // github#151
  const auditsOut = [];
  const bump = (work, r) => {
    const label = work.vault.label;
    failures.set(label, (failures.get(label) || 0) + r.failed);
    ran.set(label, (ran.get(label) || 0) + r.ran);
    const fixture = work.vault.fixture ? work.vault.fixture.name : label;
    for (const t of r.timings || []) timingsOut.push({ fixture, check: t.name, ms: t.ms });
    // github#151
    if (r.audit) auditsOut.push({ job: work.tag, fixture, ...r.audit });
  };
  const report = (work, r) => {
    console.log("=".repeat(72));
    console.log("== " + work.tag);
    console.log("=".repeat(72));
    for (const l of r.lines) console.log(l);
    console.log("");
  };

  // github#198
  const gate = admission("smoke", SCREEN_OWNER, Math.min(WIDTH, jobs.length));

  // github#113, github#101
  const pool = async (list, width) => {
    const walks = list.filter((j) => j.walk), fasts = list.filter((j) => !j.walk);
    const walkWidth = Math.max(1, Math.min(SERIAL_JOBS, width));
    let walkRunning = 0;
    const worker = async (lane) => {
      for (;;) {
        const walkNext = walkRunning < walkWidth && walks.length > 0;
        if (!walkNext && !fasts.length) {
          if (!walks.length) return;
          await sleep(500); continue;
        }
        // github#198 -- asked between jobs only, never inside one
        if (!(await gate.enter(walkNext ? "walk" : "fast"))) continue;
        let w = null;
        if (walkRunning < walkWidth && walks.length) { w = walks.shift(); walkRunning++; }
        else if (fasts.length) w = fasts.shift();
        else { gate.leave(); continue; }
        w = { ...w, slot: lane, slots: Math.min(width, list.length), port: lanePorts[lane] || 0 };
        let r;
        try { r = await runOne(w.vault.path, w); }
        catch (e) {
          r = { failed: w.checks.length, ran: w.checks.length,
                lines: ["  !! this job did not run: " + e.message], timings: [] };
        }
        if (w.walk) walkRunning--;
        gate.leave();
        report(w, r);
        bump(w, r);
      }
    };
    await Promise.all(Array.from({ length: Math.min(width, list.length) }, (_, lane) => worker(lane)));
  };

  if (WIDTH > 1) {
    const walkWidth = Math.max(1, Math.min(SERIAL_JOBS, WIDTH));
    console.log(`${WIDTH} lane(s), serial pool width ${SERIAL_JOBS}: ` +
                `${jobs.filter((j) => j.walk).length} walk job(s) up to ${walkWidth} at once, ` +
                `${jobs.filter((j) => !j.walk).length} other job(s) beside them`);
  }
  const started = Date.now();
  await pool(jobs, WIDTH);
  const wall = Math.round((Date.now() - started) / 1000);
  if (arg("timings", "")) {
    writeFileSync(arg("timings", ""), JSON.stringify({ at: new Date().toISOString(), wallSec: wall,
                                                       checks: timingsOut }, null, 1) + "\n");
    console.log(`wrote ${timingsOut.length} timings to ${arg("timings", "")}`);
  }

  // github#151 -- the audit file is the record; the summary is printed
  if (AUDIT && auditsOut.length) {
    writeFileSync(AUDIT, JSON.stringify({ at: new Date().toISOString(), jobs: auditsOut }, null, 1) + "\n");
    const bar = "=".repeat(72);
    console.log(bar);
    console.log("== state audit -- what each check left behind, and what the next one could read");
    console.log(bar);
    let leakN = 0, coupN = 0, probeMs = 0, probeN = 0;
    for (const jb of auditsOut) {
      const all = leakReport(jb);
      const leaks = all.filter((l) => l.keys.length);
      const declared = all.filter((l) => l.declared.length);
      const coupled = couplingReport(jb);
      leakN += leaks.length; coupN += coupled.length;
      for (const r of jb.rows) { probeMs += r.ms; probeN++; }
      console.log("");
      console.log(`-- ${jb.job}: ${jb.rows.length} checks, ` +
                  `${Object.keys(jb.base).length} state keys, ` +
                  `${leaks.length} check(s) left the page off baseline, ` +
                  `${declared.length} declared, ` +
                  `${coupled.length} inherited-state read(s)`);
      for (const l of leaks) {
        console.log(`   left:  ${l.check}`);
        console.log(`            ${l.keys.join(", ")}`);
      }
      for (const l of declared) {
        console.log(`   says:  ${l.check}`);
        console.log(`            ${l.declared.join(", ")}`);
      }
      /** @type {Map<string, string[]>} */
      const byCheck = new Map();
      for (const c of coupled) {
        if (!byCheck.has(c.check)) byCheck.set(c.check, []);
        (byCheck.get(c.check) || []).push(`${c.key} (left by ${c.leftBy})`);
      }
      for (const [name, list] of byCheck) {
        console.log(`   reads: ${name}`);
        for (const one of list) console.log(`            ${one}`);
      }
    }
    console.log("");
    console.log(`wrote ${auditsOut.length} job audit(s) to ${AUDIT}`);
    console.log(`${leakN} leak(s), ${coupN} inherited read(s); ` +
                `the probe cost ${(probeMs / 1000).toFixed(1)}s over ${probeN} check(s)`);
  }

  let worst = 0;
  for (const v of vaults) worst = Math.max(worst, failures.get(v.label) || 0);

  if (vaults.length > 1 || WIDTH > 1) {
    console.log(`${"=".repeat(72)}`);
    for (const v of vaults) {
      const f = failures.get(v.label) || 0, t = ran.get(v.label) || 0;
      console.log(`  ${f ? "FAIL" : " ok "}  ${t - f}/${t}  ${v.label}`);
    }
    console.log(`  ${wall}s wall over ${jobs.length} Chrome(s)` +
                (gate.heard() ? `, at most ${gate.peak} at once under the harness hook` : ""));
  }

  // github#93, decisions/0013
  // github#104 -- named first: a changed shape invalidates the measurement
  const deltas = shapeDeltas({ jobs: JOBS, serialJobs: SERIAL_JOBS, grid: GRID, headed: HEADED,
                               // github#155
                               headless: HEADLESS, lane: LANE,
                               port: PINNED_PORT, chrome: arg("chrome", "") });
  const notFull = (what) => `${what} is not the full suite`;
  // github#198
  if (gate.narrowest < Math.min(WIDTH, jobs.length)) {
    deltas.push(`the harness hook's width ${gate.narrowest} (planned ${Math.min(WIDTH, jobs.length)})`);
  }
  const partial = deltas.length ? `${deltas.join(", ")} is not the run shape the gates push with`
                : ONLY.length ? notFull("--only")
                : argAll("vault").length ? notFull("--vault")
                : arg("url", "") ? notFull("--url")
                : vaults.some((v) => !v.fixture) ? notFull("an unstamped fixture")
                // github#106
                // github#151
                : AUDIT ? notFull("--audit-state")
                : !BOUNDARY ? notFull("--no-state-boundary")
                : process.env.VG_FIXTURE_STORE ? notFull("VG_FIXTURE_STORE")
                // github#103
                : FIXTURE_NAMES.some((n) => !vaults.some((v) => v.fixture.name === n))
                  ? notFull("a fixture that could not be generated")
                : "";
  if (!worst && !partial) {
    let checks = 0;
    for (const t of ran.values()) checks += t;
    const r = recordPass({ fixtures: vaults.map((v) => v.fixture), checks, started: builtFrom, chrome: BROWSER });
    console.log(r.wrote ? `stamped tree ${r.tree.slice(0, 7)} as passed: ${r.wrote}`
                        : `not stamping this run: ${r.why}`);
  } else if (!worst) {
    console.log(`not stamping this run: ${partial}`);
  }
  if (worst) {
    console.log("");
    console.log("Not covered here, check by hand: per-frame animation steps");
    console.log("(__vg.probe/probeReport), and anything about how it looks.");
  }
  return worst ? 1 : 0;
}

// github#87, github#192
const SCREEN_OWNER = (() => {
  let branch = "?";
  try {
    const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"],
      { cwd: ROOT, encoding: "utf8" });
    branch = (r.stdout || "").trim() || "?";
  } catch { void 0; }
  return "smoke.mjs " + branch + " [" + process.pid + "]";
})();

function takeScreen() {
  // github#155 -- a headless run is on no screen
  if (HEADLESS) return null;
  const s = claimScreen(SCREEN_OWNER);
  if (!s.ok) { noFreeScreen(); process.exit(1); }
  return s.lock;
}

/** @param {string | null} held */
function dropScreen(held) { release(held, SCREEN_OWNER); }

const heldScreen = takeScreen();
// github#197
const tidy = () => { for (const b of BUILDS.splice(0)) removeDir(b); };
onInterrupt(() => { dropScreen(heldScreen); tidy(); }, { code: 1 });
onInterrupt(async () => {
  const lanes = [...LANES];
  await Promise.all(lanes.map(async (l) => {
    await killBrowser(l.chrome, l.port);
    await exited(l.chrome, 1500);
    removeDir(l.profile);
  }));
});
{
  const r = reapStale({ budgetMs: 1000 });
  if (r.killed || r.removed) {
    console.log(`reaped ${r.killed} browser(s) and ${r.removed} temp dir(s) left by runs that are gone` +
                (r.left ? `, ${r.left} more next run` : ""));
  }
}
main().then((code) => { dropScreen(heldScreen); tidy(); process.exit(code); }).catch((e) => {
  dropScreen(heldScreen);
  tidy();
  console.error("smoke failed to run:", e.message);
  process.exit(1);
});
