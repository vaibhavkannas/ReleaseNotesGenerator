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
// Run: node tests/multi-guest.js   (REAL Firebase; 1 owner + 5 guests in separate browser sessions; the test room is deleted at the end)
const server = http.createServer((q, s) => {
  const u = decodeURIComponent(q.url).split("?")[0], f = path.join(APP, u === "/" ? "index.html" : u);
  if (!f.startsWith(APP)) { s.writeHead(403); return s.end(); }
  fs.readFile(f, (e, d) => { if (e) { s.writeHead(404); return s.end(); } s.writeHead(200, { "Content-Type": { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[path.extname(f)] || "application/octet-stream", "Cache-Control": "no-store" }); s.end(d); });
});
let pass = 0, fail = 0;
function check(name, cond, extra) { if (cond) { pass++; console.log("ok   " + name + (extra ? "  (" + extra + ")" : "")); } else { fail++; console.log("FAIL " + name + (extra ? "  (" + extra + ")" : "")); } }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const BAS = ["Priya Nair", "John Smith", "Ana Lopez", "Wei Chen", "Sam Brown"], PER = 10, N = BAS.length * PER;
const SNAP = () => { const o = {}; document.querySelectorAll("#pasteGridBody tr").forEach(t => { const g = c => (t.querySelector('td[data-col="' + c + '"]') || {}).textContent || ""; const k = g("key").trim(); if (k) o[k] = [g("numTestCases"), g("testCasesPassed"), g("comments"), g("priority")].join("|"); }); return o; };
(async () => {
  const pw = findPlaywright(); let roomId = null;
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await (process.env.BROWSER && process.env.BROWSER !== "chromium" ? pw[process.env.BROWSER].launch({ headless: true }) : pw.chromium.launch({ headless: true, executablePath: findChromium() }));
  const errors = [];
  const mk = async (label, w) => { const c = await browser.newContext({ viewport: { width: 1300, height: 800 } }); const pg = await c.newPage(); pg.on("pageerror", e => errors.push(label + ": " + e)); pg.on("dialog", d => d.accept()); return pg; };
  try {
    const owner = await mk("owner");
    for (let k = 0; k < 3; k++) { try { await owner.goto(base); break; } catch (e) { if (k === 2) throw e; await sleep(1000); } } // first navigation of a fresh browser is sometimes aborted by the browser itself
    await owner.evaluate(({ bas, PER }) => {
      const rows = []; let i = 0;
      for (const b of bas) for (let j = 0; j < PER; j++) { i++; const r = GRID_COLUMNS.map(() => ""); const set = (c, v) => { r[GRID_COLUMNS.indexOf(c)] = v; };
        set("issueType", "Requirements"); set("key", "TIC03-" + (2000 + i)); set("summary", "Ticket " + i); set("priority", "Medium"); set("sites", "Core"); set("baSpoc", b); rows.push(r); }
      setGridRowsData(rows); document.getElementById("pasteGridBody").dispatchEvent(new Event("input", { bubbles: true }));
    }, { bas: BAS, PER });
    await owner.click("#parseBtn"); await owner.waitForTimeout(1500);
    await owner.click("#shareLiveBtn");
    await owner.getByRole("button", { name: /Start sharing and copy link/ }).click();
    await owner.waitForFunction(() => window.frngRoomActive === true, null, { timeout: 60000 });
    const hash = await owner.evaluate(() => location.hash); roomId = (hash.match(/room=([A-Za-z0-9]+)/) || [])[1]; console.log("test room: " + roomId);
    await sleep(3000);
    // join 5 guests
    const guests = await Promise.all(BAS.map(async (name) => { const g = await mk(name); await g.goto(base + hash + "&as=guest"); await g.waitForFunction(() => document.querySelectorAll("#guestWho .gw-name").length >= 5, null, { timeout: 90000 }).catch(() => {}); await g.locator("#guestWho .gw-btn", { hasText: name }).click(); return g; }));
    await Promise.all(guests.map(g => g.waitForFunction(N => [...document.querySelectorAll("#pasteGridBody tr")].filter(t => t.querySelector('td[data-col="key"]').textContent.trim()).length >= N, N, { timeout: 90000 }).catch(() => {})));
    const counts = await Promise.all(guests.map(g => g.evaluate(() => Object.keys((window.__s = 1, (() => { const o = {}; document.querySelectorAll("#pasteGridBody tr").forEach(t => { const k = (t.querySelector('td[data-col="key"]') || {}).textContent; if (k && k.trim()) o[k.trim()] = 1; }); return o; })())).length)));
    check("all 5 guests joined and see all " + N + " tickets", counts.every(c => c === N), counts.join(","));
    // concurrent edits: each guest fills its own 10 tickets; all five also write the same cell; owner changes priority of 5 rows meanwhile
    const t0 = Date.now();
    const editOwn = (g, name, idx) => g.evaluate(async ({ name, idx, PER }) => {
      const w = ms => new Promise(r => setTimeout(r, ms));
      const rows = [...document.querySelectorAll("#pasteGridBody tr")].filter(t => (t.querySelector('td[data-col="baSpoc"]') || {}).textContent.trim() === name);
      let n = 0;
      for (const tr of rows) { for (const [c, v] of [["numTestCases", String(idx + 2)], ["testCasesPassed", String(idx + 1)]]) { const td = tr.querySelector('td[data-col="' + c + '"]'); td.textContent = v; td.dispatchEvent(new Event("input", { bubbles: true })); } n++; await w(40 + (idx * 13) % 50); }
      const first = [...document.querySelectorAll("#pasteGridBody tr")].find(t => t.querySelector('td[data-col="key"]').textContent.trim() === "TIC03-2001");
      const cm = first.querySelector('td[data-col="comments"]'); cm.textContent = "contested by " + name; cm.dispatchEvent(new Event("input", { bubbles: true }));
      return n;
    }, { name, idx, PER });
    const ownerEdit = owner.evaluate(async () => { const rows = [...document.querySelectorAll("#pasteGridBody tr")].slice(0, 5); for (const tr of rows) { const td = tr.querySelector('td[data-col="priority"]'); td.textContent = "High"; td.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(r => setTimeout(r, 60)); } });
    const edited = await Promise.all([...guests.map((g, i) => editOwn(g, BAS[i], i)), ownerEdit]);
    check("each guest edited its own " + PER + " tickets", edited.slice(0, 5).every(n => n === PER), edited.slice(0, 5).join(","));
    // wait until all 6 clients agree
    const pages = [owner, ...guests]; let snaps = [], agree = false;
    for (let i = 0; i < 40 && !agree; i++) { await sleep(1500); snaps = await Promise.all(pages.map(p => p.evaluate(SNAP))); const s0 = JSON.stringify(snaps[0]); agree = snaps.every(s => JSON.stringify(s) === s0); }
    check("all 6 clients converge to identical data", agree, (Date.now() - t0) + " ms");
    const S = snaps[0] || {};
    let lost = [];
    BAS.forEach((b, bi) => { for (let j = 1; j <= PER; j++) { const k = "TIC03-" + (2000 + bi * PER + j), v = (S[k] || "").split("|"); if (v[0] !== String(bi + 2) || v[1] !== String(bi + 1)) lost.push(k); } });
    check("no guest edit was lost (" + N + " tickets x 2 fields)", lost.length === 0, lost.slice(0, 6).map(k => k + "=" + (S[k] || "?")).join(","));
    check("owner priority edits (5 rows) reached every guest", [1, 2, 3, 4, 5].every(i => snaps.every(s => (s["TIC03-" + (2000 + i)] || "").split("|")[3] === "High")), [1, 2, 3, 4, 5].map(i => "TIC03-" + (2000 + i) + "=" + (S["TIC03-" + (2000 + i)] || "?").split("|")[3]).join(","));
    const contested = (S["TIC03-2001"] || "").split("|")[2];
    check("contested cell: one of the 5 values won, same everywhere", /^contested by /.test(contested) && BAS.some(b => contested === "contested by " + b), contested);
    // done marks
    await Promise.all(guests.map(g => g.getByRole("button", { name: /I am done/ }).click().catch(() => {})));
    let txt = ""; for (let i = 0; i < 20; i++) { await sleep(1000); await owner.getByRole("button", { name: /Show BA list/ }).click().catch(() => {}); txt = await owner.locator("#roomBAs").innerText().catch(() => ""); if (/5 of 5 done/.test(txt)) break; }
    check("owner sees 5 of 5 BAs done", /5 of 5 done/.test(txt), txt.split("\n")[0]);
    check("no page errors in any of the 6 sessions", errors.length === 0, errors.slice(0, 3).join(" | "));
  } catch (e) { fail++; console.log("FAIL test crashed: " + String(e).split("\n").slice(0, 2).join(" ")); }
  await browser.close(); server.close();
  if (roomId) { try { const r = await fetch(DB + "/rooms/" + roomId + ".json", { method: "DELETE" }); console.log("test room deleted: HTTP " + r.status); } catch (e) { console.log("room delete failed: " + e); } }
  console.log("\n" + pass + " passed, " + fail + " failed"); process.exit(fail ? 1 : 0);
})();
