const http = require("http"), fs = require("fs"), path = require("path"), cp = require("child_process");
function findPlaywright() {
  const tries = ["playwright-core"];
  try { const root = cp.execSync("npm root -g", { encoding: "utf8" }).trim(); tries.push(path.join(root, "playwright-core"), path.join(root, "@playwright", "cli", "node_modules", "playwright-core")); } catch (e) {}
  for (const t of tries) { try { return require(t); } catch (e) {} }
  return null;
}
function findChromium() {
  const base = path.join(process.env.LOCALAPPDATA || "", "ms-playwright");
  try { for (const d of fs.readdirSync(base).filter(d => /^chromium-\d+$/.test(d)).sort().reverse()) { const p = path.join(base, d, "chrome-win64", "chrome.exe"); if (fs.existsSync(p)) return p; } } catch (e) {}
  return undefined;
}
const APP = path.join(__dirname, "..");
const DB = "https://odessa-releasenotesgenerator-default-rtdb.asia-southeast1.firebasedatabase.app";
// Run: node tests/multi-guest-typing.js   (REAL Firebase; 1 owner + 3 guests, REAL keystrokes, all typing at once; the test room is deleted at the end)
const server = http.createServer((q, s) => {
  const u = decodeURIComponent(q.url).split("?")[0], f = path.join(APP, u === "/" ? "index.html" : u);
  if (!f.startsWith(APP)) { s.writeHead(403); return s.end(); }
  fs.readFile(f, (e, d) => { if (e) { s.writeHead(404); return s.end(); } s.writeHead(200, { "Content-Type": { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[path.extname(f)] || "application/octet-stream", "Cache-Control": "no-store" }); s.end(d); });
});
let pass = 0, fail = 0;
function check(name, cond, extra) { if (cond) { pass++; console.log("ok   " + name + (extra ? "  (" + extra + ")" : "")); } else { fail++; console.log("FAIL " + name + (extra ? "  (" + extra + ")" : "")); } }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const BAS = ["Priya Nair", "John Smith", "Ana Lopez"], PER = 8, N = BAS.length * PER;
const SNAP = () => { const o = {}; document.querySelectorAll("#pasteGridBody tr").forEach(t => { const g = c => (t.querySelector('td[data-col="' + c + '"]') || {}).textContent || ""; const k = g("key").trim(); if (k) o[k] = [g("numTestCases"), g("testCasesPassed"), g("comments")].join("|"); }); return o; };
const cellOf = (p, key, col) => p.locator('#pasteGridBody tr:has(td[data-col="key"]:text-is("' + key + '")) td[data-col="' + col + '"]');
async function typeInto(p, key, col, text, delay) { const c = cellOf(p, key, col); await c.scrollIntoViewIfNeeded(); await c.click(); await p.keyboard.type(text, { delay }); await p.keyboard.press("Tab"); }
(async () => {
  const pw = findPlaywright(); let roomId = null;
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await (process.env.BROWSER && process.env.BROWSER !== "chromium" ? pw[process.env.BROWSER].launch({ headless: true }) : pw.chromium.launch({ headless: true, executablePath: findChromium() }));
  const errors = [];
  const mk = async (label) => { const c = await browser.newContext({ viewport: { width: 1300, height: 800 } }); const pg = await c.newPage(); pg.on("pageerror", e => errors.push(label + ": " + e)); pg.on("dialog", d => d.accept()); return pg; };
  try {
    const owner = await mk("owner");
    for (let k = 0; k < 3; k++) { try { await owner.goto(base); break; } catch (e) { if (k === 2) throw e; await sleep(1000); } }
    await owner.evaluate(({ bas, PER }) => {
      const rows = []; let i = 0;
      for (const b of bas) for (let j = 0; j < PER; j++) { i++; const r = GRID_COLUMNS.map(() => ""); const set = (c, v) => { r[GRID_COLUMNS.indexOf(c)] = v; };
        set("issueType", "Requirements"); set("key", "TIC03-" + (3000 + i)); set("summary", "Ticket " + i); set("priority", "Medium"); set("sites", "Core"); set("baSpoc", b); rows.push(r); }
      setGridRowsData(rows); document.getElementById("pasteGridBody").dispatchEvent(new Event("input", { bubbles: true }));
    }, { bas: BAS, PER });
    await owner.click("#parseBtn"); await owner.waitForTimeout(1500);
    await owner.click("#shareLiveBtn");
    await owner.getByRole("button", { name: /Start sharing and copy link/ }).click();
    await owner.waitForFunction(() => window.frngRoomActive === true, null, { timeout: 60000 });
    const hash = await owner.evaluate(() => location.hash); roomId = (hash.match(/room=([A-Za-z0-9]+)/) || [])[1]; console.log("test room: " + roomId);
    await sleep(3000);
    const guests = await Promise.all(BAS.map(async (name) => { const g = await mk(name); await g.goto(base + hash + "&as=guest"); await g.waitForFunction(() => document.querySelectorAll("#guestWho .gw-name").length >= 3, null, { timeout: 90000 }).catch(() => {}); await g.locator("#guestWho .gw-btn", { hasText: name }).click(); return g; }));
    await Promise.all(guests.map(g => g.waitForFunction(N => [...document.querySelectorAll("#pasteGridBody tr")].filter(t => t.querySelector('td[data-col="key"]').textContent.trim()).length >= N, N, { timeout: 90000 }).catch(() => {})));
    const t0 = Date.now();
    // every guest types test counts into its own tickets with real keystrokes (slow enough that a teammate's change lands mid-typing);
    // at the same time the owner types a comment into every one of those same tickets
    const guestJob = (g, bi) => (async () => { for (let j = 1; j <= PER; j++) { const key = "TIC03-" + (3000 + bi * PER + j); await typeInto(g, key, "numTestCases", "1" + bi, 90); await g.keyboard.type("1" + (bi + 0), { delay: 90 }); await g.keyboard.press("Tab"); } })();
    const ownerJob = (async () => { for (let i = 1; i <= N; i++) { await typeInto(owner, "TIC03-" + (3000 + i), "comments", "note " + i, 40); } })();
    await Promise.all([...guests.map((g, i) => guestJob(g, i)), ownerJob]);
    const pages = [owner, ...guests]; let snaps = [], agree = false;
    for (let i = 0; i < 40 && !agree; i++) { await sleep(1500); snaps = await Promise.all(pages.map(p => p.evaluate(SNAP))); const s0 = JSON.stringify(snaps[0]); agree = snaps.every(s => JSON.stringify(s) === s0); }
    check("all 4 clients converge to identical data", agree, (Date.now() - t0) + " ms");
    const S = snaps[0] || {}; const badT = [], badC = [];
    for (let bi = 0; bi < BAS.length; bi++) for (let j = 1; j <= PER; j++) { const i = bi * PER + j, k = "TIC03-" + (3000 + i), v = (S[k] || "").split("|"); if (v[0] !== "1" + bi || v[1] !== "1" + bi) badT.push(k + "=" + v.join("/")); if (v[2] !== "note " + i) badC.push(k + "=" + v[2]); }
    check("every guest-typed test count arrived (" + N + " tickets x 2 cells)", badT.length === 0, badT.slice(0, 5).join(", "));
    check("every owner-typed comment arrived (" + N + " tickets)", badC.length === 0, badC.slice(0, 5).join(", "));
    check("no page errors in any of the 4 sessions", errors.length === 0, errors.slice(0, 3).join(" | "));
  } catch (e) { fail++; console.log("FAIL test crashed: " + String(e).split("\n").slice(0, 3).join(" ")); }
  await browser.close(); server.close();
  if (roomId) { try { const r = await fetch(DB + "/rooms/" + roomId + ".json", { method: "DELETE" }); console.log("test room deleted: HTTP " + r.status); } catch (e) { console.log("room delete failed: " + e); } }
  console.log("\n" + pass + " passed, " + fail + " failed"); process.exit(fail ? 1 : 0);
})();
