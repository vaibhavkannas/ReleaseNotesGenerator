// Run with:  node tests/room-e2e.js
// Browser test of the shared room (owner + guest) against a fake in-memory Firebase.
// Needs playwright-core and a Chromium (found automatically); skips with a message when missing.
const http = require("http"), fs = require("fs"), path = require("path"), cp = require("child_process");

function findPlaywright() {
  const tries = ["playwright-core"];
  try {
    const root = cp.execSync("npm root -g", { encoding: "utf8" }).trim();
    tries.push(path.join(root, "playwright-core"), path.join(root, "@playwright", "cli", "node_modules", "playwright-core"), path.join(root, "playwright", "node_modules", "playwright-core"));
  } catch (e) {}
  for (const t of tries) { try { return require(t); } catch (e) {} }
  return null;
}
function findChromium() {
  const base = path.join(process.env.LOCALAPPDATA || "", "ms-playwright");
  try {
    const dirs = fs.readdirSync(base).filter(d => /^chromium-\d+$/.test(d)).sort().reverse();
    for (const d of dirs) { const p = path.join(base, d, "chrome-win64", "chrome.exe"); if (fs.existsSync(p)) return p; }
  } catch (e) {}
  return undefined;
}

const APP = path.join(__dirname, "..");
let bump = false; // when true, the page fetched for the version check claims a newer version
const server = http.createServer((q, s) => {
  const url = decodeURIComponent(q.url);
  const u = url.split("?")[0];
  if (u === "/__fakefb.js") { s.writeHead(200, { "Content-Type": "text/javascript" }); return s.end(fs.readFileSync(path.join(__dirname, "fakefb.js"))); }
  const f = path.join(APP, u === "/" ? "index.html" : u);
  if (!f.startsWith(APP)) { s.writeHead(403); return s.end(); }
  fs.readFile(f, (e, d) => {
    if (e) { s.writeHead(404); return s.end(); }
    const t = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" }[path.extname(f)] || "application/octet-stream";
    if (path.extname(f) === ".html") {
      let h = d.toString().replace(/<script src="shared-room\.js/, '<script src="/__fakefb.js"></script>\n<script src="shared-room.js');
      if (bump && /[?&]vc=/.test(url)) h = h.replace(/shared-room\.js\?v=(\d+)/, (m, n) => "shared-room.js?v=" + (+n + 1));
      d = Buffer.from(h);
    }
    s.writeHead(200, { "Content-Type": t, "Cache-Control": "no-store" }); s.end(d);
  });
});

let pass = 0, fail = 0;
function check(name, cond, extra) { if (cond) { pass++; console.log("ok   " + name); } else { fail++; console.log("FAIL " + name + (extra ? "\n     " + extra : "")); } }
const sleep = ms => new Promise(r => setTimeout(r, ms));
// wait until a page condition is true (up to 8 s), then carry on either way so the check reports it
const until = (pg, expr) => pg.waitForFunction(expr, null, { timeout: 8000 }).catch(() => {});
const priorityOf = () => { const tr = [...document.querySelectorAll("#pasteGridBody tr")].find(t => t.children[GRID_COLUMNS.indexOf("key")].textContent === "T-1"); return tr.querySelector('td[data-col="priority"]').textContent; };

(async () => {
  const pw = findPlaywright();
  if (!pw) { console.log("SKIP room-e2e: playwright-core not found (npm i -g @playwright/cli)"); return; }
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port + "/";
  const browser = await (process.env.BROWSER && process.env.BROWSER !== "chromium" ? pw[process.env.BROWSER].launch({ headless: true }) : pw.chromium.launch({ headless: true, executablePath: findChromium() }));
  try {
    const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
    const owner = await ctx.newPage();
    owner.on("dialog", d => d.accept());
    await owner.goto(base);
    // dummy tickets in the grid
    await owner.evaluate(() => {
      const body = document.getElementById("pasteGridBody");
      [["Priya Nair", "Core"], ["Priya Nair", ""], ["John Smith", ""], ["Jhon Smith", ""], ["", ""]].forEach((x, i) => {
        const tr = body.children[i] || (addGridRow(false), body.children[i]);
        const set = (c, v) => { tr.querySelector('td[data-col="' + c + '"]').textContent = v; };
        set("key", "T-" + i); set("summary", "test row " + i); set("baSpoc", x[0]); set("sites", x[1]); set("issueType", "Bug");
      });
      body.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await sleep(500);
    await owner.click("#shareLiveBtn");
    await owner.getByRole("button", { name: /Start sharing and copy link/ }).click();
    await owner.waitForFunction(() => window.frngRoomActive === true, null, { timeout: 8000 });
    const hash = await owner.evaluate(() => location.hash);
    check("owner room is live", /room=/.test(hash));

    const guest = await ctx.newPage();
    guest.on("dialog", d => d.accept());
    await guest.goto(base + hash + "&as=guest");
    await guest.evaluate(() => localStorage.removeItem("frng_name"));
    await guest.waitForSelector("#guestWho .gw-btn", { timeout: 8000 });
    check("guest sees a blocking name popup", await guest.evaluate(() => { const b = document.getElementById("guestWho"); return b.classList.contains("gw-modal") && getComputedStyle(b).position === "fixed"; }));
    const names = await guest.$$eval("#guestWho .gw-name", els => els.map(e => e.textContent).sort());
    check("guest sees BA names as buttons", JSON.stringify(names) === JSON.stringify(["Jhon Smith", "John Smith", "Priya Nair"]), JSON.stringify(names));

    const visKeys = pg => pg.evaluate(() => { const ki = GRID_COLUMNS.indexOf("key"); return [...document.querySelectorAll("#pasteGridBody tr")].filter(t => !t.classList.contains("xl-hidden") && t.children[ki].textContent.trim()).map(t => t.children[ki].textContent).join(","); });
    check("page behind the name popup is inert while it is open", await guest.evaluate(() => document.querySelectorAll("[data-gw-inert]").length > 0));
    await guest.locator("#guestWho .gw-btn", { hasText: "Priya Nair" }).click();
    check("nothing stays inert after a name is chosen", await guest.evaluate(() => document.querySelectorAll("[data-gw-inert]").length === 0));
    await sleep(600);
    check("My tickets shows own + no-BA-SPOC tickets", (await visKeys(guest)) === "T-0,T-1,T-4", await visKeys(guest));
    await guest.getByRole("button", { name: /^All \(/ }).click(); await sleep(300);
    check("All tab shows every ticket", (await visKeys(guest)) === "T-0,T-1,T-2,T-3,T-4");
    await guest.getByRole("button", { name: /^No BA SPOC/ }).click(); await sleep(300);
    check("No BA SPOC tab shows only unowned", (await visKeys(guest)) === "T-4");
    await guest.getByRole("button", { name: /^My tickets/ }).click(); await sleep(300);

    // guest fills a cell, owner history shows it, owner undoes it
    await guest.evaluate(() => { const tr = [...document.querySelectorAll("#pasteGridBody tr")].find(t => t.children[GRID_COLUMNS.indexOf("key")].textContent === "T-1"); const td = tr.querySelector('td[data-col="priority"]'); td.textContent = "High"; td.dispatchEvent(new Event("input", { bubbles: true })); });
    await until(owner, "(" + priorityOf + ")() === 'High'");
    check("owner sees the guest's edit", await owner.evaluate(() => { const tr = [...document.querySelectorAll("#pasteGridBody tr")].find(t => t.children[GRID_COLUMNS.indexOf("key")].textContent === "T-1"); return tr.querySelector('td[data-col="priority"]').textContent === "High"; }));
    await owner.getByRole("button", { name: "Recent changes" }).click();
    await owner.waitForSelector("#roomHist .hist-row", { timeout: 5000 });
    const hist = await owner.locator("#roomHist").innerText();
    check("history lists the guest edit", /Priya Nair/.test(hist) && /Priority/.test(hist) && /High/.test(hist), hist);
    await owner.locator("#roomHist .hist-row", { hasText: "Priority" }).getByRole("button", { name: "Undo" }).click();
    await until(guest, "(" + priorityOf + ")() === ''");
    check("undo restores the old value for everyone", await guest.evaluate(() => { const tr = [...document.querySelectorAll("#pasteGridBody tr")].find(t => t.children[GRID_COLUMNS.indexOf("key")].textContent === "T-1"); return tr.querySelector('td[data-col="priority"]').textContent === ""; }));

    // done mark
    await guest.getByRole("button", { name: "I am done" }).click();
    await sleep(1500);
    check("owner BA list is collapsed by default", !(await owner.locator("#roomBAs .ba-chip").count()));
    await owner.getByRole("button", { name: "Show BA list" }).click();
    const ownerBA = await owner.locator("#roomBAs").innerText();
    check("owner sees done mark with incomplete count", /Priya Nair: .*done, \d+ without full details/.test(ownerBA), ownerBA);
    check("owner sees spelling warning", /Check spelling: "Jhon Smith"/.test(ownerBA) || /Check spelling: "John Smith"/.test(ownerBA), ownerBA);
    check("owner sees x of y done", /1 of 3 done/.test(ownerBA), ownerBA);

    // rename fix
    await owner.locator("#roomBAs .ba-warn button").first().click();
    await sleep(1500);
    const after = await owner.locator("#roomBAs").innerText();
    check("rename removes the warning", !/Check spelling/.test(after), after);
    const guestSpocs = await guest.evaluate(() => [...document.querySelectorAll("#pasteGridBody tr")].map(t => t.children[GRID_COLUMNS.indexOf("baSpoc")].textContent).filter(Boolean).sort().join("|"));
    check("rename reached the guest", /^John Smith\|John Smith\|Priya Nair\|Priya Nair$|^Jhon Smith\|Jhon Smith\|Priya Nair\|Priya Nair$/.test(guestSpocs), guestSpocs);

    // refresh of a tab that came from Jira must offer the saved draft, not wait for tickets
    const jp = await ctx.newPage();
    await jp.goto(base);
    await jp.evaluate(() => { const tr = document.querySelector("#pasteGridBody tr"); tr.querySelector('td[data-col="key"]').textContent = "T-9"; tr.querySelector('td[data-col="summary"]').textContent = "draft"; document.getElementById("pasteGridBody").dispatchEvent(new Event("input", { bubbles: true })); });
    await sleep(2500);
    await jp.goto(base, { referer: "https://odessainc.atlassian.net/" });
    check("arriving from Jira shows the waiting notice", await jp.waitForSelector("#jiraWait", { timeout: 4000 }).then(() => true, () => false));
    await jp.reload(); await sleep(800);
    check("refresh does not show the waiting notice", (await jp.$("#jiraWait")) === null);
    check("refresh offers to restore the draft", await jp.evaluate(() => !document.getElementById("draftBanner").classList.contains("hidden")));
    await jp.close();

    // drafts: each tab keeps its own, nothing is lost when another tab types
    const setDraft = (pg, key) => pg.evaluate(k => { const tr = document.querySelector("#pasteGridBody tr"); tr.querySelector('td[data-col="key"]').textContent = k; tr.querySelector('td[data-col="summary"]').textContent = "Draft " + k; tr.querySelector('td[data-col="key"]').dispatchEvent(new Event("input", { bubbles: true })); }, key);
    const dx = await ctx.newPage(); await dx.goto(base); await sleep(600);
    check("another tab's draft is offered", await dx.evaluate(() => !document.getElementById("draftBanner").classList.contains("hidden")));
    await setDraft(dx, "T-X"); await sleep(900);
    const dy = await ctx.newPage(); await dy.goto(base); await sleep(600);
    check("two drafts offered, with Next draft", await dy.evaluate(() => !document.querySelector("#draftBanner [data-next]").classList.contains("hidden")));
    await dy.evaluate(() => document.querySelector("#draftBanner [data-discard]").click());
    check("discard removes only the draft shown", await dy.evaluate(() => JSON.parse(localStorage.getItem("frng_drafts_v2")).length >= 1));
    await dx.reload(); await sleep(700);
    check("refresh keeps this tab's own work restorable", await dx.evaluate(() => /T-X/.test(localStorage.getItem("frng_drafts_v2") || "")));
    await dx.evaluate(() => { const b = document.querySelector("#draftBanner [data-restore]"); if (!b.closest("#draftBanner").classList.contains("hidden")) b.click(); }); await sleep(400);
    check("restore brings the draft back", await dx.evaluate(() => [...document.querySelectorAll("#pasteGridBody td[data-col=key]")].some(td => td.textContent === "T-X" || td.textContent === "T-9")));
    await dx.close(); await dy.close();

    // how-to panel
    const hp = await ctx.newPage(); await hp.goto(base); await sleep(500);
    check("how-to panel is closed until asked", await hp.evaluate(() => getComputedStyle(document.getElementById("howModal")).display === "none"));
    await hp.click("#howBtn");
    check("how-to opens", await hp.evaluate(() => getComputedStyle(document.getElementById("howModal")).display !== "none"));
    await hp.keyboard.press("Escape");
    check("Esc closes how-to", await hp.evaluate(() => getComputedStyle(document.getElementById("howModal")).display === "none"));
    await hp.close();

    // version banner
    const g1 = await ctx.newPage();
    await g1.goto(base + hash + "&as=guest"); await sleep(1500);
    check("no update banner when versions match", (await g1.$("#frngUpdate")) === null);
    bump = true;
    const g2 = await ctx.newPage();
    await g2.goto(base + hash + "&as=guest");
    await g2.waitForSelector("#frngUpdate", { timeout: 8000 }).then(() => check("update banner appears when a newer version exists", true), () => check("update banner appears when a newer version exists", false));
    bump = false;
  } catch (e) {
    fail++; console.log("FAIL test crashed\n     " + (e && e.stack || e));
  } finally {
    await browser.close(); server.close();
    console.log(pass + " passed, " + fail + " failed");
    process.exit(fail ? 1 : 0);
  }
})();
