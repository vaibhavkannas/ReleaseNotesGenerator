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
// Three-site check: real tickets routed to Core, Partner Portal and Customer Portal; checks each Word file.
// Run: node tests/real-release-sites.js   (uses the fake Firebase, nothing is sent anywhere)
const os = require("os");
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "frng-rr-"));
// [issueType, key, summary, priority, sites, subType]  (site routing is test input, tickets are real)
const T = [
 ["Requirements","TIC04-384","FB-006 - Enforce model selection validation before submit","High","Core",""],
 ["Requirements","TIC04-345","Split AP Payment Transaction by Payee for OFAC Review","Medium","Core",""],
 ["Requirements","TIC04-390","FB-019 - Guarantors & Co-Applicants: make SSN / Tax ID editable without address","Medium","Core, Partner Portal",""],
 ["Requirements","TIC04-396","FB-033 - Default location field display to Address","Low","Partner Portal",""],
 ["Requirements","TIC04-393","FB-030 - Move Inactivate button left of Cancel","Low","Partner Portal",""],
 ["Requirements","TIC04-411","FI-050 - Show Asset ID on Receipt Applications","Medium","Customer Portal",""],
 ["Bug","TIC03-2607","WORLD DISTRIBUTION SERVICES LLC- Payoffs","Medium","Core",""],
 ["Bug","TIC03-2567","Odessa – Unable to Withdraw Legacy Credit Applications","Medium","Partner Portal",""],
 ["Bug","TIC03-1731","BOOKING ISSUE - 12168-15 UNABLE TO STRUCTURE ACCORDING TO APPLICATION","Low","Customer Portal",""],
 ["Task","TIC04-439","Configuration For TIC04-345","Medium","Core",""],
 ["Task","TIC04-447","TIC04-402 | EBC Configuration","Medium","Core","EBC"]];
const VER = { "Core": ["118.7.41.1", "7.41.1", "4.24.12"], "Partner Portal": ["119.7.41.2", "7.41.2", "4.24.13"], "Customer Portal": ["120.7.41.3", "7.41.3", "4.24.14"] };
(async () => {
  const pw = findPlaywright();
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await (process.env.BROWSER && process.env.BROWSER !== "chromium" ? pw[process.env.BROWSER].launch({ headless: true }) : pw.chromium.launch({ headless: true, executablePath: findChromium() }));
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  const p = await ctx.newPage(); const errs = []; p.on("pageerror", e => errs.push(String(e))); p.on("dialog", d => d.accept());
  await p.goto(base);
  await p.locator('#siteChips input[value="Partner Portal"]').check();
  await p.locator('#siteChips input[value="Customer Portal"]').check();
  await p.evaluate(T => {
    const rows = T.map(t => { const r = GRID_COLUMNS.map(() => ""); const set = (c, v) => { r[GRID_COLUMNS.indexOf(c)] = v; };
      set("issueType", t[0]); set("key", t[1]); set("summary", t[2]); set("priority", t[3]); set("sites", t[4]); set("subType", t[5]); set("numTestCases", "2"); set("testCasesPassed", "2"); return r; });
    setGridRowsData(rows); document.getElementById("pasteGridBody").dispatchEvent(new Event("input", { bubbles: true }));
  }, T);
  await p.click("#parseBtn"); await p.waitForTimeout(2000);
  await p.evaluate(VER => { for (const site of Object.keys(VER)) { const c = document.querySelector('[data-site-card][data-site="' + site + '"]'); const put = (f, v) => { const e = c.querySelector('[data-field="' + f + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); } };
    put("cdVersion", VER[site][0]); put("productVersion", VER[site][1]); put("fxVersion", VER[site][2]); put("releaseDate", "2026-12-22"); put("crossSite", "Both"); } }, VER);
  await p.click("#generateBtn");
  await p.waitForFunction(() => (document.getElementById("generatedFilesPanel").textContent || "").trim().length > 0, null, { timeout: 90000 }).catch(() => {});
  console.log("status: " + (await p.evaluate(() => document.getElementById("statusMsg").textContent.trim())).slice(0, 300));
  const n = await p.locator("#generatedFilesPanel .generated-file-row").count();
  const files = [];
  for (let i = 0; i < n; i++) { const [d] = await Promise.all([p.waitForEvent("download"), p.locator("#generatedFilesPanel .generated-file-row button").nth(i).click()]); const f = path.join(OUT, d.suggestedFilename()); await d.saveAs(f); files.push(f); }
  console.log("files: " + files.map(f => path.basename(f)).join(" ; "));
  check("4 files: 3 release notes + 1 summary report", n === 4, n + " files");
  check("no page errors", errs.length === 0, errs.join(" | "));
  const text = x => x.replace(/<\/w:p>/g, "\n").replace(/<\/w:tc>/g, " | ").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");
  const rd = (f, inner, entry) => p.evaluate(async ([b64, inner, entry]) => { const z = await JSZip.loadAsync(b64, { base64: true }); if (!inner) { const e = z.file(entry); return e ? await e.async("string") : ""; } const name = Object.keys(z.files).find(n => new RegExp(inner).test(n)); const x = await JSZip.loadAsync(await z.file(name).async("uint8array")); const e = x.file(entry); return e ? await e.async("string") : ""; }, [fs.readFileSync(f).toString("base64"), inner, entry]);
  const keysFor = site => T.filter(t => t[4].includes(site)).map(t => t[1]), allKeys = T.map(t => t[1]);
  for (const site of ["Core", "Partner Portal", "Customer Portal"]) {
    const f = files.find(x => new RegExp("Release Notes " + site, "i").test(x));
    if (!f) { check(site + " release notes file exists", false, ""); continue; }
    const t = text(await rd(f, null, "word/document.xml")), own = keysFor(site), other = allKeys.filter(k => !own.includes(k));
    check(site + ": has its own tickets", own.every(k => t.includes(k)), own.join(","));
    check(site + ": has no other site's tickets", other.every(k => !t.includes(k)), other.filter(k => t.includes(k)).join(","));
    check(site + ": shows its own versions", t.includes(VER[site][1]) && t.includes(VER[site][2]), VER[site].join(" / "));
    { const dx = await rd(f, null, "word/document.xml"); const refs = [...dx.matchAll(/PAGEREF\s+(_Toc\w+)/g)].map(m => m[1]), marks = new Set([...dx.matchAll(/<w:bookmarkStart[^>]*w:name="([^"]+)"/g)].map(m => m[1])); const miss = refs.filter(r => !marks.has(r));
      check(site + ": every contents-page entry points to a real heading (no 'Error! Bookmark not defined')", refs.length > 0 && miss.length === 0, miss.join(",")); }
    check(site + ": no leftover {{ }} placeholders", !/\{\{[A-Z0-9_]+\}\}/.test(t), (t.match(/\{\{[A-Z0-9_]+\}\}/g) || []).join(","));
    check(site + ": Cross-Site row " + (site === "Partner Portal" ? "present" : "absent"), /Cross-Site/i.test(t) === (site === "Partner Portal"), "");
    const secOf = (k) => { const i = t.indexOf(k); return i < 0 ? -1 : i; };
    for (const [k, sec] of [["TIC03-2607", "Code Drop Defects"], ["TIC03-2567", "Code Drop Defects"], ["TIC03-1731", "Code Drop Defects"], ["TIC04-439", "Tasks Completed"], ["TIC04-447", "Business Configuration"]]) {
      if (!own.includes(k)) continue;
      const body = t.slice(t.lastIndexOf(sec)); // last heading occurrence = the section body, not the table of contents
      check(site + ": " + k + " sits under " + sec, body.includes(k) && t.lastIndexOf(sec) < secOf(k) + 1, "");
    }
  }
  const tsr = files.find(f => /Test_Summary/.test(f));
  if (tsr) {
    const tt = text(await rd(tsr, null, "word/document.xml"));
    const tsrKeys = allKeys.filter(k => k !== "TIC04-447"); // Business Configuration tickets are not part of the summary report
    const per = tsrKeys.length * 2;
    check("summary report totals = 10 tickets x 2 = " + per + " (all passed)", new RegExp("# of TC's passed\\s*\\|?\\s*" + per).test(tt) && /# of TC's failed\s*\|?\s*0/.test(tt), (tt.match(/# of TC's passed[^#]{0,12}/) || [""])[0].replace(/\s+/g, " "));
    const sheet = await rd(tsr, "embeddings/.*\\.xlsx$", "xl/worksheets/sheet1.xml");
    check("summary workbook has header + 10 rows", (sheet.match(/<row /g) || []).length === 11, "");
    check("summary workbook lists each non-config ticket once (TIC04-390 only once)", tsrKeys.every(k => (sheet.match(new RegExp(">" + k + "<", "g")) || []).length === 1) && !sheet.includes(">TIC04-447<"), "");
  } else check("summary report exists", false, "");
  await browser.close(); server.close();
  console.log("\n" + pass + " passed, " + fail + " failed"); console.log("files kept in " + OUT); process.exit(fail ? 1 : 0);
})();
