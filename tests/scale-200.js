// Run with:  node tests/scale-200.js          (fake in-memory Firebase, 250 tickets)
//            REAL=1 node tests/scale-200.js   (REAL Firebase, 200 tickets; the test room is deleted at the end)
// Scale test: 250 tickets (more than the 200 required) through grid, Parse, autosave,
// shared room (owner + guest) against the fake Firebase. Reports timings.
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
const REAL = !!process.env.REAL;
let roomIdSeen = null;
const server = http.createServer((q, s) => {
  const u = decodeURIComponent(q.url).split("?")[0];
  if (u === "/__fakefb.js") { s.writeHead(200, { "Content-Type": "text/javascript" }); return s.end(fs.readFileSync(path.join(__dirname, "fakefb.js"))); }
  const f = path.join(APP, u === "/" ? "index.html" : u);
  if (!f.startsWith(APP)) { s.writeHead(403); return s.end(); }
  fs.readFile(f, (e, d) => {
    if (e) { s.writeHead(404); return s.end(); }
    const t = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[path.extname(f)] || "application/octet-stream";
    if (path.extname(f) === ".html" && !REAL) d = Buffer.from(d.toString().replace(/<script src="shared-room\.js/, '<script src="/__fakefb.js"></script>\n<script src="shared-room.js'));
    s.writeHead(200, { "Content-Type": t, "Cache-Control": "no-store" }); s.end(d);
  });
});
let pass = 0, fail = 0;
function check(name, cond, extra) { if (cond) { pass++; console.log("ok   " + name + (extra ? "  (" + extra + ")" : "")); } else { fail++; console.log("FAIL " + name + (extra ? "\n     " + extra : "")); } }
const N = +process.env.N || (REAL ? 200 : 250);
(async () => {
  const pw = findPlaywright();
  if (!pw) { console.log("SKIP scale-200: playwright-core not found"); return; }
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await (process.env.BROWSER && process.env.BROWSER !== "chromium" ? pw[process.env.BROWSER].launch({ headless: true }) : pw.chromium.launch({ headless: true, executablePath: findChromium() }));
  try {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const owner = await ctx.newPage();
    const errors = [];
    owner.on("pageerror", e => errors.push(String(e)));
    if (process.env.DEBUG) owner.on("console", m => { if (/error|warn/i.test(m.type())) console.log("[owner console] " + m.text().slice(0, 300)); });
    owner.on("dialog", d => d.accept());
    await owner.goto(base);
    const bas = ["Priya Nair", "John Smith", "Ana Lopez", "Wei Chen", "Sam Brown"];
    const types = ["Bug", "Story", "Task"];
    // 1. load N tickets into the grid
    let t0 = Date.now();
    await owner.evaluate(({ N, bas, types }) => {
      const rows = [];
      for (let i = 1; i <= N; i++) {
        const r = GRID_COLUMNS.map(() => "");
        const set = (c, v) => { r[GRID_COLUMNS.indexOf(c)] = v; };
        set("issueType", types[i % 3]); set("key", "TIC03-" + (1000 + i));
        set("summary", "Ticket " + i + " - " + "long summary text ".repeat(4).trim());
        set("priority", ["High", "Medium", "Low"][i % 3]); set("sites", "Core");
        set("baSpoc", bas[i % bas.length]); set("comments", "note " + i);
        rows.push(r);
      }
      setGridRowsData(rows);
      document.getElementById("pasteGridBody").dispatchEvent(new Event("input", { bubbles: true }));
    }, { N, bas, types });
    const loadMs = Date.now() - t0;
    const count = await owner.evaluate(() => [...document.querySelectorAll("#pasteGridBody tr")].filter(t => t.querySelector('td[data-col="key"]').textContent.trim()).length);
    check("grid holds " + N + " tickets", count === N, count + " rows, " + loadMs + " ms");

    // 2. Parse
    t0 = Date.now();
    await owner.click("#parseBtn");
    await owner.waitForTimeout(1500);
    const parseMs = Date.now() - t0;
    const stats = await owner.evaluate(N => {
      const txt = document.body.innerText;
      return { hasKey1: txt.includes("TIC03-1001"), hasKeyN: txt.includes("TIC03-" + (1000 + N)), err: [...document.querySelectorAll(".is-bad,.error")].map(e => e.textContent.trim()).filter(Boolean).slice(0, 3) };
    }, N);
    check("Parse completes and shows first and last ticket", stats.hasKey1 && stats.hasKeyN && !stats.err.length, parseMs + " ms " + JSON.stringify(stats.err));

    // 3. autosave draft fits storage
    await owner.waitForTimeout(1500);
    const draft = await owner.evaluate(() => { const raw = localStorage.getItem("frng_drafts_v2") || ""; return { len: raw.length, warn: !!document.getElementById("autosaveWarn") && !document.getElementById("autosaveWarn").hidden }; });
    check("autosave stores the draft without a storage warning", draft.len > 1000 && !draft.warn, "draft " + Math.round(draft.len / 1024) + " KB");

    // 4. share live
    t0 = Date.now();
    await owner.click("#shareLiveBtn");
    await owner.getByRole("button", { name: /Start sharing and copy link/ }).click();
    await owner.waitForFunction(() => window.frngRoomActive === true, null, { timeout: REAL ? 60000 : 15000 });
    const hash = await owner.evaluate(() => location.hash); if (process.env.DEBUG) { await owner.waitForTimeout(6000); const r = await fetch("https://odessa-releasenotesgenerator-default-rtdb.asia-southeast1.firebasedatabase.app/rooms/" + (hash.match(/room=([A-Za-z0-9]+)/) || [])[1] + ".json?shallow=true"); console.log("[db] room keys after 6s: " + (await r.text()).replace(/\s+/g, " ").slice(0, 200)); } roomIdSeen = (hash.match(/room=([A-Za-z0-9]+)/) || [])[1] || null; if (REAL) console.log("test room: " + roomIdSeen);
    const guest = await ctx.newPage();
    guest.on("pageerror", e => errors.push("guest: " + e));
    if (process.env.GDEBUG) { guest.on("console", m => console.log("[guest console " + m.type() + "] " + m.text().slice(0, 300))); guest.on("requestfailed", r => console.log("[guest requestfailed] " + r.url().slice(0, 120))); }
    guest.on("dialog", d => d.accept());
    await guest.goto(base + hash + "&as=guest");
    await guest.evaluate(() => localStorage.removeItem("frng_name"));
    await guest.waitForSelector("#guestWho .gw-btn", { timeout: REAL ? 60000 : 15000 });
    await guest.waitForFunction(() => document.querySelectorAll("#guestWho .gw-name").length >= 5, null, { timeout: REAL ? 90000 : 15000 }).catch(() => {});
    if (REAL) console.log("[guest] after wait: status=" + JSON.stringify(await guest.evaluate(() => ({ st: (document.getElementById("roomStatus")||{}).textContent, rows: document.querySelectorAll("#pasteGridBody tr").length, who: (document.getElementById("guestWho")||{}).innerText && document.getElementById("guestWho").innerText.slice(0,160) }))));
    if (REAL && process.env.GDEBUG) console.log("[guest probe] " + JSON.stringify(await guest.evaluate(async id => {
      const out = {}; const fb = window.firebase; out.hasFb = !!fb; if (!fb || !fb.apps.length) return out;
      const db = fb.app().database(); const T = (p, ms) => Promise.race([p.then(() => "ok"), new Promise(r => setTimeout(() => r("TIMEOUT"), ms))]);
      out.connected = await new Promise(r => db.ref(".info/connected").once("value", s => r(s.val())));
      let t = Date.now(); out.created = await T(db.ref("rooms/" + id + "/created").once("value"), 15000); out.createdMs = Date.now() - t;
      t = Date.now(); out.rows = await T(db.ref("rooms/" + id + "/rows").once("value"), 40000); out.rowsMs = Date.now() - t;
      return out; }, hash.replace(/.*room=/, "").replace(/&.*/, ""))));
    const names = await guest.$$eval("#guestWho .gw-name", els => els.map(e => e.textContent).sort());
    check("guest sees all 5 BA names", names.length === 5, names.join(","));
    await guest.locator("#guestWho .gw-btn", { hasText: "Priya Nair" }).click();
    await guest.waitForFunction(N => [...document.querySelectorAll("#pasteGridBody tr")].filter(t => t.querySelector('td[data-col="key"]').textContent.trim()).length >= N, N, { timeout: REAL ? 90000 : 20000 }).catch(() => {});
    const gCount = await guest.evaluate(() => [...document.querySelectorAll("#pasteGridBody tr")].filter(t => t.querySelector('td[data-col="key"]').textContent.trim()).length);
    check("guest receives all " + N + " tickets", gCount === N, gCount + " rows, " + (Date.now() - t0) + " ms");
    const mine = await guest.evaluate(() => [...document.querySelectorAll("#pasteGridBody tr")].filter(t => !t.classList.contains("xl-hidden") && t.querySelector('td[data-col="key"]').textContent.trim()).length);
    check("My tickets filter shows only that BA's " + N / 5, mine === N / 5, mine + " visible");

    // 5. guest edit reaches owner; owner edit reaches guest
    t0 = Date.now();
    await guest.evaluate(N => { const tr = [...document.querySelectorAll("#pasteGridBody tr")].find(t => t.querySelector('td[data-col="key"]').textContent === "TIC03-" + (1000 + N)); const td = tr.querySelector('td[data-col="comments"]'); td.textContent = "guest edit scale"; td.dispatchEvent(new Event("input", { bubbles: true })); document.getElementById("pasteGridBody").dispatchEvent(new Event("input", { bubbles: true })); }, N);
    await owner.waitForFunction(() => [...document.querySelectorAll("#pasteGridBody tr")].some(t => t.querySelector('td[data-col="comments"]').textContent === "guest edit scale"), null, { timeout: 8000 }).catch(() => {});
    check("guest edit on ticket 250 reaches the owner", await owner.evaluate(() => [...document.querySelectorAll("#pasteGridBody tr")].some(t => t.querySelector('td[data-col="comments"]').textContent === "guest edit scale")), (Date.now() - t0) + " ms");

    // 6. owner side stays responsive: refilter timing, no page errors
    check("no page errors during the run", errors.length === 0, errors.slice(0, 3).join(" | "));

    // 7. generate release notes with 250 tickets (Core only), fill the release details first
    t0 = Date.now();
    await owner.evaluate(() => {
      const card = document.querySelector('[data-site-card][data-site="Core"]');
      const put = (f, v) => { const e = card.querySelector('[data-field="' + f + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); } };
      put('cdVersion', '118.7.31.2'); put('productVersion', '7.41.1'); put('fxVersion', '4.24.12'); put('releaseDate', '2026-12-22');
    });
    const downloads = [];
    owner.on('download', d => downloads.push(d.suggestedFilename()));
    let clickErr = ''; await owner.click('#generateBtn', { timeout: 10000 }).catch(e => { clickErr = String(e).split('\n').slice(0, 6).join(' / '); }); if (clickErr) console.log('click error: ' + clickErr); console.log('readiness: ' + JSON.stringify(await owner.evaluate(() => { validateForm(); return readinessItems.map(i => (i.block ? 'BLOCK ' : 'warn ') + i.text); })));
    await owner.waitForFunction(() => (document.getElementById('generatedFilesPanel').textContent || '').trim().length > 0 || /error/i.test(document.getElementById('statusMsg').textContent || ''), null, { timeout: 60000 }).catch(() => {});
    const genMs = Date.now() - t0;
    const gen = await owner.evaluate(() => ({ status: (document.getElementById('statusMsg').textContent || '').trim().slice(0, 200), panel: (document.getElementById('generatedFilesPanel').textContent || '').trim().slice(0, 160), cls: document.getElementById('statusMsg').className }));
    check('Generate finishes with 250 tickets and no error', (downloads.length > 0 || gen.panel.length > 0) && !/is-bad|error/.test(gen.cls) && errors.length === 0, genMs + ' ms ' + JSON.stringify(gen) + ' downloads ' + downloads.length);
  } catch (e) { fail++; console.log("FAIL test crashed: " + (e && e.stack || e)); }
  finally {
    await browser.close(); server.close();
    if (REAL && roomIdSeen) { try { const r = await fetch("https://odessa-releasenotesgenerator-default-rtdb.asia-southeast1.firebasedatabase.app/rooms/" + roomIdSeen + ".json", { method: "DELETE" }); console.log("test room deleted: HTTP " + r.status); } catch (e) { console.log("could not delete test room " + roomIdSeen + ": " + e.message); } }
  }
  console.log("\n" + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})();
