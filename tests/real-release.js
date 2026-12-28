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
// Real-release check: 10 real tickets (PI7.41.1) -> generate both Word files -> inspect their contents.
// Run: node tests/real-release.js   (uses the fake Firebase, nothing is sent anywhere)
const os = require("os");
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "frng-rr-"));
const T = [
 ["TIC04-345","Split AP Payment Transaction by Payee for OFAC Review","Medium"],
 ["TIC04-384","FB-006 - Enforce model selection validation before submit","High"],
 ["TIC04-390","FB-019 - Guarantors & Co-Applicants: make SSN / Tax ID editable without address","Medium"],
 ["TIC04-393","FB-030 - Move Inactivate button left of Cancel","Low"],
 ["TIC04-396","FB-033 - Default location field display to Address","Low"],
 ["TIC04-402","FI-027 - Default checkbox to true for 10-150 days past due","Medium"],
 ["TIC04-411","FI-050 - Show Asset ID on Receipt Applications","Medium"],
 ["TIC04-413","FI-053 - Automate Distribute step","Low"],
 ["TIC04-423","FI-005 - Add past-due check (or block) at Takedown and Funding","Medium"],
 ["TIC04-432","FI-007 - ACH Default Parameter update","Medium"]];
(async () => {
  const pw = findPlaywright();
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await pw.chromium.launch({ headless: true, executablePath: findChromium() });
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  const p = await ctx.newPage(); const errs = []; p.on("pageerror", e => errs.push(String(e))); p.on("dialog", d => d.accept());
  await p.goto(base);
  await p.evaluate(T => {
    const rows = T.map(t => { const r = GRID_COLUMNS.map(() => ""); const set = (c, v) => { r[GRID_COLUMNS.indexOf(c)] = v; };
      set("issueType", "Requirements"); set("key", t[0]); set("summary", t[1]); set("priority", t[2]); set("sites", "Core"); set("numTestCases", "3"); set("testCasesPassed", "3"); return r; });
    setGridRowsData(rows); document.getElementById("pasteGridBody").dispatchEvent(new Event("input", { bubbles: true }));
  }, T);
  await p.click("#parseBtn"); await p.waitForTimeout(1500);
  await p.evaluate(() => { const c = document.querySelector('[data-site-card][data-site="Core"]'); const put = (f, v) => { const e = c.querySelector('[data-field="' + f + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event("input", { bubbles: true })); e.dispatchEvent(new Event("change", { bubbles: true })); } };
    put("cdVersion", "118.7.41.1"); put("productVersion", "7.41.1"); put("fxVersion", "4.24.12"); put("releaseDate", "2026-12-22"); });
  await p.click("#generateBtn");
  await p.waitForFunction(() => (document.getElementById("generatedFilesPanel").textContent || "").trim().length > 0, null, { timeout: 60000 }).catch(() => {});
  const n = await p.locator("#generatedFilesPanel .generated-file-row").count();
  check("two Word files generated", n === 2, n + " files");
  const files = [];
  for (let i = 0; i < n; i++) { const [d] = await Promise.all([p.waitForEvent("download"), p.locator("#generatedFilesPanel .generated-file-row button").nth(i).click()]); const f = path.join(OUT, d.suggestedFilename()); await d.saveAs(f); files.push(f); }
  check("no page errors", errs.length === 0, errs.join(" | "));
  const text = x => x.replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, "");
  const notes = files.find(f => /Release Notes/.test(f)), tsr = files.find(f => /Test_Summary/.test(f));
  const rd = (f, inner, entry) => p.evaluate(async ([b64, inner, entry]) => { const z = await JSZip.loadAsync(b64, { base64: true }); if (!inner) { const e = z.file(entry); return e ? await e.async("string") : ""; } const name = Object.keys(z.files).find(n => new RegExp(inner).test(n)); const x = await JSZip.loadAsync(await z.file(name).async("uint8array")); const e = x.file(entry); return e ? await e.async("string") : ""; }, [fs.readFileSync(f).toString("base64"), inner, entry]);
  const nt = text(await rd(notes, null, "word/document.xml"));
  check("release notes list all 10 tickets", T.every(t => nt.includes(t[0])), "");
  check("release notes have no leftover {{ }} placeholders", !/\{\{[A-Z0-9_]+\}\}/.test(nt), "");
  check("release notes show version 7.41.1 and date", /7\.41\.1/.test(nt) && /December 22, 2026/.test(nt), "");
  const tt = text(await rd(tsr, null, "word/document.xml"));
  check("summary report shows 30 / 30 passed / 0 failed", /# of TC's passed\s*30/.test(tt) && /# of TC's failed\s*0/.test(tt), "");
  const sheet = await rd(tsr, "embeddings/.*\\.xlsx$", "xl/worksheets/sheet1.xml");
  check("embedded workbook has header + 10 ticket rows", (sheet.match(/<row /g) || []).length === 11, "");
  const sst = await rd(tsr, "embeddings/.*\\.xlsx$", "xl/sharedStrings.xml");
  check("embedded workbook holds no old-release strings", !/TIC04-36|TIC04-172|Wholesale Intelligence/.test(sst + sheet), "");
  check("embedded workbook header row intact", /Issue Type/.test(sheet) && /Test Cases Passed/.test(sheet), "");
  await browser.close(); server.close();
  console.log(fail ? "\n" + pass + " passed, " + fail + " failed" : "\n" + pass + " passed, 0 failed"); process.exit(fail ? 1 : 0);
})();
