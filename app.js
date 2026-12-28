/* FOCUS Release Notes Generator — app logic */

// Bump this whenever assets/master_template.docx changes -- without it,
// a browser or CDN cache can keep serving a stale template indefinitely,
// since (unlike the CSS/JS below) this file was never cache-busted before.
const TEMPLATE_VERSION = 19;
const TEMPLATE_URL = `assets/master_template.docx?v=${TEMPLATE_VERSION}`;

const SITES = ["Core", "Partner Portal", "Customer Portal"];
const CROSS_SITE_SITE = "Partner Portal"; // the only site whose notes carry the Cross-Site row
const CROSS_SITE_VALUES = ["Yes", "No", "Both"];
const SITE_LABELS = {
  "Core": "Odessa Core",
  "Partner Portal": "Partner Portal",
  "Customer Portal": "Customer Portal",
};

const RRP_PACKAGES = [
  { key: "LESSOR_PORTAL", label: "Lessor Portal" },
  { key: "WINDOWS_SERVICE", label: "Windows Service" },
  { key: "WEB_API", label: "Web API" },
  { key: "DATABASE", label: "Database" },
  { key: "REPORTS", label: "Reports" },
  { key: "APPSETTINGS_CONFIG", label: "App Settings Config" },
];

const SECTION_CONFIG = {
  bizconfig: { rowFields: ["key", "summary", "type"], mapTo: { key: "ROW_KEY", summary: "ROW_SUMMARY", type: "ROW_TYPE" } },
  req:       { rowFields: ["key", "summary", "priority"], mapTo: { key: "ROW_KEY", summary: "ROW_SUMMARY", priority: "ROW_PRIORITY" } },
  tasks:     { rowFields: ["key", "summary", "priority", "datafix"], mapTo: { key: "ROW_KEY", summary: "ROW_SUMMARY", priority: "ROW_PRIORITY", datafix: "ROW_DATAFIX" } },
  cdd:       { rowFields: ["key", "summary", "priority", "datafix"], mapTo: { key: "ROW_KEY", summary: "ROW_SUMMARY", priority: "ROW_PRIORITY", datafix: "ROW_DATAFIX" } },
};

// Fields that exist on every ticket row regardless of section, used only for
// the Test Summary Report's embedded Excel (not part of the Release Notes
// docx's own per-section tokens, so kept separate from rowFields/mapTo above
// to avoid polluting RN's token substitution with TSR-only data).
const TSR_EXTRA_FIELDS = ["issueType", "numTestCases", "testCasesPassed", "testCasesFailed", "comments"];
// Default "Issue Type" per section, used to pre-fill when a ticket is routed
// via paste-parsing and the source data's own Issue Type column is blank.
const SECTION_DEFAULT_ISSUE_TYPE = { bizconfig: "Task", req: "Requirement", tasks: "Task", cdd: "Defect" };

// Rule: within any section that has a Priority field, tickets must always be
// ordered Critical > Highest > High > Medium > Low (Lowest sinks below Low;
// anything unrecognized or blank sinks to the very end).
const PRIORITY_RANK = { critical: 0, highest: 1, high: 2, medium: 3, low: 4, lowest: 5 };
function priorityRank(value) {
  const key = (value || "").trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PRIORITY_RANK, key) ? PRIORITY_RANK[key] : 99;
}

const SECTION_LABELS = {
  bizconfig: "Business Configuration",
  req: "Requirements",
  tasks: "Tasks Completed",
  cdd: "Code Drop Defects",
};

// Columns in display order; data-col attributes on <th>/<td> must match these keys,
// and these are exactly the field names parseTicketPaste()'s header-matching understands.
const GRID_COLUMNS = ["issueType", "key", "summary", "priority", "targetSection", "subType", "datafix", "sites", "numTestCases", "testCasesPassed", "testCasesFailed", "comments", "baSpoc"];
// baSpoc is a working note for the BA only: it lives in the grid (copy/draft/
// autosave) but is never copied into the parsed sections or the documents.
const GRID_HEADER_ROW = ["Issue Type", "Issue Key", "Summary", "Priority", "Release Notes Section", "RBS / EBC", "Datafix", "Applies To (Core/PP/CP)", "# Test Cases", "# Passed", "# Failed", "Comments", "BA SPOC"];
const GRID_MIN_ROWS = 4;

const EXAMPLE_TICKET_ROWS = [
  ["Task", "TIC04-1", "RBS changes", "Critical", "Business Configuration", "RBS", "", "Core", "3", "3", "0", ""],
  ["Requirement", "TIC04-2", "Contract Booking Enhancement", "Highest", "Requirements", "CR/Requirement", "", "Core", "12", "12", "0", ""],
  ["Task", "TIC04-3", "Data Fix for application # 100", "High", "Tasks Completed", "Datafix", "Yes", "Core, PP", "5", "4", "1", "Retest needed after config fix"],
  ["Defect", "TIC03-1", "Malformed Statement Invoice file", "Medium", "Code Drop Defects", "Bug", "", "Core", "8", "8", "0", ""],
];

let uploadedTemplateBuffer = null;

// ---------- Storage abstraction (safe autosave; degrades to in-memory if localStorage is unavailable) ----------

const Store = (function () {
  let memory = {};
  let useLocal = true;
  try {
    const testKey = "__frng_test__";
    window.localStorage.setItem(testKey, "1");
    window.localStorage.removeItem(testKey);
  } catch (e) {
    useLocal = false;
  }
  return {
    get(key) {
      // A value that did not fit in storage lives in memory and is newer than any stored copy.
      if (Object.prototype.hasOwnProperty.call(memory, key)) return memory[key];
      if (useLocal) { try { return window.localStorage.getItem(key); } catch (e) { /* fall through */ } }
      return null;
    },
    set(key, value) {
      if (useLocal) {
        try { window.localStorage.setItem(key, value); delete memory[key]; return true; } catch (e) { /* storage full: keep it in memory */ }
      }
      memory[key] = value;
      return false; // not stored for real: it will not survive a refresh
    },
    forget(key) { delete memory[key]; }, // drop the in-memory copy only (storage untouched)
    remove(key) {
      delete memory[key];
      if (useLocal) { try { window.localStorage.removeItem(key); } catch (e) { /* ignore */ } }
    },
  };
})();

const AUTOSAVE_KEY = "frng_autosave_v1";
const CUSTOM_TEMPLATE_KEY = "frng_custom_template_v1";
const CUSTOM_TEMPLATE_NAME_KEY = "frng_custom_template_name_v1";

// ---------- Auto-fill visual marking ----------

function markAutoFilled(fieldWrapperEl, inputEl) {
  if (!fieldWrapperEl || !inputEl) return;
  fieldWrapperEl.classList.add("auto-filled");
  const clear = () => { fieldWrapperEl.classList.remove("auto-filled"); inputEl.removeEventListener("input", clear); inputEl.removeEventListener("change", clear); };
  inputEl.addEventListener("input", clear);
  inputEl.addEventListener("change", clear);
}

// ---------- Excel-style ticket grid ----------

function createGridRow(values) {
  const tr = document.createElement("tr");
  GRID_COLUMNS.forEach((col, i) => {
    const td = document.createElement("td");
    td.setAttribute("contenteditable", "true");
    td.dataset.col = col;
    td.textContent = (values && values[i]) || "";
    tr.appendChild(td);
  });
  const actionTd = document.createElement("td");
  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "excel-row-remove";
  removeBtn.title = "Remove row";
  removeBtn.textContent = "×";
  removeBtn.addEventListener("click", () => {
    if (window.frngRoomActive && Array.from(tr.children).some(td => td.isContentEditable && td.textContent.trim()) &&
        !window.confirm("Delete this row? It is also removed for everyone in the shared sheet.")) return;
    tr.remove();
    scheduleFormChangeHandlers();
  });
  actionTd.appendChild(removeBtn);
  tr.appendChild(actionTd);
  return tr;
}

function addGridRow(focus = false) {
  const body = document.getElementById("pasteGridBody");
  const tr = createGridRow();
  body.appendChild(tr);
  if (focus) {
    const firstCell = tr.querySelector("td[contenteditable]");
    if (firstCell) firstCell.focus();
  }
  return tr;
}

function initGrid() {
  const body = document.getElementById("pasteGridBody");
  body.innerHTML = "";
  for (let i = 0; i < GRID_MIN_ROWS; i++) addGridRow(false);
}

function gridHasContent() {
  const body = document.getElementById("pasteGridBody");
  return Array.from(body.querySelectorAll("td[contenteditable]")).some(td => td.textContent.trim() !== "");
}

// Extra warning for destructive changes while the grid is shared: the change reaches
// everyone in the room at once and the shared sheet has no undo.
function roomWarn() {
  return window.frngRoomActive ? "\n\nThis grid is shared. The change also reaches everyone in the shared sheet and cannot be undone." : "";
}

function onClearGrid() {
  if (!gridHasContent()) return;
  const confirmed = confirm("This clears everything in the paste grid above (sections 4–8 below are left alone). Continue?" + roomWarn());
  if (!confirmed) return;
  initGrid();
  document.getElementById("pasteStatus").textContent = "";
  scheduleFormChangeHandlers();
}

function onInsertExampleRows() {
  const body = document.getElementById("pasteGridBody");
  if (gridHasContent()) {
    const confirmed = confirm("This replaces what's currently in the grid with example rows. Continue?" + roomWarn());
    if (!confirmed) return;
  }
  body.innerHTML = "";
  EXAMPLE_TICKET_ROWS.forEach(row => body.appendChild(createGridRow(row)));
  const statusEl = document.getElementById("copyTicketTemplateStatus");
  statusEl.className = "status-msg ok";
  statusEl.textContent = "Example rows inserted below — edit the cells directly, then hit Parse.";
  scheduleFormChangeHandlers();
}

async function onCopyGrid() {
  const statusEl = document.getElementById("copyTicketTemplateStatus");
  try {
    await navigator.clipboard.writeText(getGridText());
    statusEl.className = "status-msg ok";
    statusEl.textContent = gridHasContent()
      ? "Grid copied — paste it into Excel, Sheets, or anywhere else that takes tab-separated text."
      : "Header row copied (grid is empty otherwise) — paste it into Excel or Sheets to get the columns set up.";
  } catch (e) {
    statusEl.className = "status-msg error";
    statusEl.textContent = "Couldn't copy — your browser may be blocking clipboard access.";
  }
}

function getGridRowsData() {
  const body = document.getElementById("pasteGridBody");
  return Array.from(body.children).map(tr =>
    GRID_COLUMNS.map(col => tr.querySelector(`td[data-col="${col}"]`).textContent.trim())
  );
}

function getGridText() {
  const lines = [GRID_HEADER_ROW.join("\t")];
  getGridRowsData().forEach(cells => {
    if (cells.every(c => c === "")) return;
    // A cell holding a double quote is quoted (quotes doubled) so the parser keeps its text as typed.
    lines.push(cells.map(c => { const v = c.replace(/[\t\r\n]+/g, " "); return v.includes('"') ? '"' + v.replace(/"/g, '""') + '"' : v; }).join("\t"));
  });
  return lines.join("\n");
}

function setGridRowsData(rows) {
  const body = document.getElementById("pasteGridBody");
  body.innerHTML = "";
  const list = (rows && rows.length) ? rows : [];
  list.forEach(row => body.appendChild(createGridRow(row)));
  while (body.children.length < GRID_MIN_ROWS) addGridRow(false);
}

// ---------------- Jira JQL import (bookmarklet) ----------------
// jiraFetchBookmarklet runs ON the Jira tab, inside the user's logged-in
// session, so no token or proxy is needed. It fetches every page of results
// for a JQL, builds tab-separated text with a header row (the grid's own
// paste path then maps it) and shows a box with a Copy button. It must stay
// self-contained: it is serialised with toString() into the bookmark URL.
function jiraFetchBookmarklet(appUrl) {
  var runId = String(new Date().getTime()) + "-" + Math.random().toString(36).slice(2, 8);
  var base = location.origin;
  if (!/\.atlassian\.net$/.test(location.hostname)) {
    alert("Open a Jira page (https://odessainc.atlassian.net/...) first, then click this bookmark there.\nYou are on: " + location.origin);
    return;
  }
  var urlJql = new URLSearchParams(location.search).get("jql");
  // Opened from the app's "Open in Jira" button: the search is already in the
  // address, so import straight away without asking again.
  var fromApp = window.name === "frng_jira" && !!urlJql;
  var jql = urlJql || ""; // the prompt starts blank: no old search is pre-filled
  if (!fromApp) jql = prompt("Fix version (e.g. 118.7.31.2), ticket keys, or a JQL:", jql);
  if (!jql || !jql.trim()) return;
  // plain input is turned into a JQL: ticket keys, or one/more fix versions
  jql = jqlFromInput(jql);
  var appWin = null, viaOpener = false;
  if (fromApp) {
    try { if (window.opener && !window.opener.closed) { appWin = window.opener; viaOpener = true; } } catch (e) { appWin = null; }
  }
  if (!appWin) { try { appWin = window.open(appUrl, "_blank"); } catch (e) { appWin = null; } }
  var rows = [], items = [], versions = {};
  // Extra Jira fields looked up BY NAME (field ids differ per Jira site). Each
  // group becomes one column, headed with a label the grid already understands.
  // A group is skipped when no field with one of its names exists.
  var groups = [
    { label: "Data Fix", names: ["data fix", "datafix", "data fix provided"], ids: [] },
    { label: "BA SPOC", names: ["ba spoc"], ids: [] },
    { label: "Applies To", names: ["applies to"], ids: [] }
  ];
  function q(s) { return '"' + String(s == null ? "" : s).replace(/"/g, '""') + '"'; }
  function flat(v) {
    if (v == null) return "";
    if (Array.isArray(v)) return v.map(flat).filter(Boolean).join(", ");
    if (typeof v === "object") {
      if (v.type === "doc") {
        var out = [];
        (function walk(n) { if (n.text) out.push(n.text); (n.content || []).forEach(walk); })(v);
        return out.join(" ");
      }
      var s = v.value || v.displayName || v.name || "";
      return v.child ? s + " > " + flat(v.child) : s;
    }
    return String(v);
  }
  function loadExtras() {
    return fetch(base + "/rest/api/3/field", { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (list) {
        list.forEach(function (f) {
          var n = String(f.name || "").toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
          groups.forEach(function (g) { if (g.names.indexOf(n) >= 0) g.ids.push(f.id); });
        });
      })
      .catch(function () {});
  }
  function fieldList() {
    var ids = ["summary", "priority", "issuetype", "attachment", "fixVersions"];
    groups.forEach(function (g) { ids = ids.concat(g.ids); });
    return ids.join(",");
  }
  function page(token) {
    var url = base + "/rest/api/3/search/jql?jql=" + encodeURIComponent(jql) +
      "&maxResults=100&fields=" + encodeURIComponent(fieldList()) +
      (token ? "&nextPageToken=" + encodeURIComponent(token) : "");
    return fetch(url, { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then(function (r) {
        if (!r.ok) {
          return r.text().then(function (t) { throw new Error("Jira returned " + r.status + ": " + t.slice(0, 300)); });
        }
        return r.json();
      })
      .then(function (d) {
        (d.issues || []).forEach(function (i) {
          var f = i.fields || {};
          var cells = [f.issuetype && f.issuetype.name, i.key, f.summary, f.priority && f.priority.name];
          groups.forEach(function (g) {
            if (!g.ids.length) return;
            var val = "";
            g.ids.forEach(function (id) { if (!val) val = flat(f[id]); });
            cells.push(val);
          });
          (Array.isArray(f.fixVersions) ? f.fixVersions : []).forEach(function (fv) {
            if (!fv || !fv.name) return;
            if (!versions[fv.name]) versions[fv.name] = { n: 0, date: fv.releaseDate || "" };
            versions[fv.name].n++;
          });
          items.push({ cells: cells, atts: Array.isArray(f.attachment) ? f.attachment : [], count: 0 });
        });
        progress("Got " + items.length + " ticket" + (items.length === 1 ? "" : "s") + " from Jira...");
        if (d.nextPageToken && !d.isLast && (d.issues || []).length) return page(d.nextPageToken);
      });
  }
  // ---- FTC test-case counting (xlsx attachments, read in the browser) ----
  // Finds the ticket's FTC workbook among its attachments, downloads it with
  // the user's Jira session, reads it with the built-in DecompressionStream
  // (no library) and counts the case rows. Passed = total, Failed = 0.
  var ftc = { found: 0, counted: 0, failed: 0, err: "" };
  var prog = null;
  function progress(msg, done, total) {
    if (!prog) {
      prog = document.createElement("div");
      prog.style.cssText = "position:fixed;top:20px;right:20px;z-index:2147483647;background:#0052cc;color:#fff;border-radius:6px;padding:10px 14px;font:14px Arial,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3)";
      document.body.appendChild(prog);
    }
    prog.textContent = msg;
    tell(msg, done, total);
  }
  // Tell the app tab how far we are, so it can show progress while it waits.
  // Nothing came back. A signed-out Jira answers a search with 200 and an empty
  // list (no error), so check who is signed in before blaming the search.
  function nothingFound() {
    return fetch(base + "/rest/api/3/myself", { credentials: "same-origin", headers: { Accept: "application/json" } })
      .then(function (r) { return r.ok; }, function () { return true; })
      .then(function (signedIn) {
        var msg = signedIn
          ? "No tickets matched this search. Check the fix version, keys or JQL and try again."
          : "You are not signed in to Jira in this browser, so no tickets came back. Sign in, then click the bookmark again.";
        if (!prog) progress(msg); else prog.textContent = msg;
        prog.style.background = "#bf2600";
        tell(msg, 0, 0, true);
      });
  }
  // The app tab is still loading when the first messages go out, and a message
  // posted before its listener exists is lost. So keep the newest one and send it
  // again every half second until the tickets are delivered (or 3 minutes pass).
  var lastTell = null, tellTimer = null, tellStop = false;
  function sendTell() {
    if (!appWin || !lastTell) return;
    var o = "*";
    try { o = new URL(appUrl).origin; if (o === "null") o = "*"; } catch (e) { o = "*"; }
    try { appWin.postMessage(lastTell, o); } catch (e) {}
  }
  // The app tab says when it is ready (and keeps saying it until progress shows),
  // so the newest progress reaches it at once instead of at the next timer tick.
  window.addEventListener("message", function (ev) {
    if (ev.data && ev.data.type === "frng-app-ready" && !tellStop) sendTell();
  });
  function tell(msg, done, total, fail) {
    if (!appWin || tellStop) return;
    lastTell = { type: "frng-jira-progress", msg: String(msg), done: done || 0, total: total || 0, fail: !!fail, run: runId };
    sendTell();
    if (!tellTimer) {
      var n = 0;
      tellTimer = setInterval(function () {
        n++;
        if (tellStop || n > 360) { clearInterval(tellTimer); return; }
        sendTell();
      }, 500);
    }
  }
  function norm(s) { return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }
  var ID_RE = /^(sl no|sr no|s no|serial no|serial number|scenario|scenario (no|id|number)|test (case|scenario)|test (case|scenario) (no|id|number)|tc|tc (no|id|number)|case (no|id|number))$/;
  var DESC_RE = /^(description|scenario description|(test )?(case|scenario) (name|title|description))$/;
  var SKIP_SHEET = /defect|bug|summary|cover|instruction|legend|history|revision|change log|read ?me/i;
  function pickFtc(atts) {
    var x = atts.filter(function (a) { return /\.xls[xm]$/i.test(a.filename || ""); });
    var named = x.filter(function (a) { return /ftc|(^|[^a-z])test|evidence|\btc\b/i.test(a.filename || ""); });
    // Only files named like test cases count. A lone workbook with another name
    // (a config sheet, a schema report) is not an FTC, and reading it gives wrong counts.
    var list = named;
    list.sort(function (a, b) { return String(b.created || "").localeCompare(String(a.created || "")); });
    return list.slice(0, 3);
  }
  function inflateRaw(u8) {
    var ds = new DecompressionStream("deflate-raw");
    var w = ds.writable.getWriter();
    w.write(u8); w.close();
    return new Response(ds.readable).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }
  function zipEntries(buf) {
    var v = new DataView(buf), u8 = new Uint8Array(buf), n = u8.length, e = -1, p, i;
    for (p = n - 22; p >= Math.max(0, n - 65557); p--) { if (v.getUint32(p, true) === 0x06054b50) { e = p; break; } }
    if (e < 0) throw new Error("not a zip/xlsx file");
    var cnt = v.getUint16(e + 10, true), off = v.getUint32(e + 16, true), out = {};
    for (i = 0; i < cnt; i++) {
      if (v.getUint32(off, true) !== 0x02014b50) break;
      var nl = v.getUint16(off + 28, true), xl = v.getUint16(off + 30, true), cl = v.getUint16(off + 32, true);
      var name = new TextDecoder().decode(u8.subarray(off + 46, off + 46 + nl));
      out[name] = { method: v.getUint16(off + 10, true), csize: v.getUint32(off + 20, true), lh: v.getUint32(off + 42, true) };
      off += 46 + nl + xl + cl;
    }
    return out;
  }
  function zipRead(buf, ents, name) {
    var en = ents[name];
    if (!en) return Promise.resolve(null);
    var v = new DataView(buf), u8 = new Uint8Array(buf);
    var s = en.lh + 30 + v.getUint16(en.lh + 26, true) + v.getUint16(en.lh + 28, true);
    var data = u8.subarray(s, s + en.csize);
    var pr = en.method === 0 ? Promise.resolve(data) : inflateRaw(data);
    return pr.then(function (b) { return new TextDecoder().decode(b); });
  }
  function xml(t) { return new DOMParser().parseFromString(t, "text/xml"); }
  function colIdx(ref) {
    var m = /^([A-Z]+)/.exec(ref || "");
    if (!m) return -1;
    var n = 0;
    for (var i = 0; i < m[1].length; i++) n = n * 26 + m[1].charCodeAt(i) - 64;
    return n - 1;
  }
  function sheetRows(doc, shared) {
    var out = [], rs = doc.getElementsByTagName("row");
    for (var r = 0; r < rs.length; r++) {
      var cells = [], cs = rs[r].getElementsByTagName("c");
      for (var k = 0; k < cs.length; k++) {
        var c = cs[k], t = c.getAttribute("t"), idx = colIdx(c.getAttribute("r")), val = "";
        if (idx < 0) idx = cells.length;
        if (t === "inlineStr") {
          var ts = c.getElementsByTagName("t");
          for (var j = 0; j < ts.length; j++) val += ts[j].textContent;
        } else {
          var ve = c.getElementsByTagName("v")[0];
          val = ve ? ve.textContent : "";
          if (t === "s") val = shared[+val] || "";
        }
        cells[idx] = String(val).trim();
      }
      out.push(cells);
    }
    return out;
  }
  // A workbook can hold the test cases on one sheet and raw evidence (GL rows,
  // query results) on others. When a sheet is clearly the test case list, only
  // that sheet is counted, and its "Name"/"Title" column can serve as the id.
  var TEST_SHEET = /test[\s_-]*(case|scenario|plan|script)s?|^ftcs?\b|\bftc\b|^scenarios?$|^tcs?$/i;
  var NAME_RE = /^(name|title|test name|test case|test scenario|scenario name)$/;
  function countSheet(rows, loose) {
    var hRow = -1, hCol = -1, h, n = Math.min(rows.length, 25);
    for (h = 0; h < n && hRow < 0; h++) {
      var cells = rows[h], filled = 0;
      cells.forEach(function (c) { if (c) filled++; });
      if (filled < 3) continue;
      var col = -1;
      cells.forEach(function (c, i) { if (col < 0 && ID_RE.test(norm(c))) col = i; });
      if (col < 0) cells.forEach(function (c, i) { if (col < 0 && DESC_RE.test(norm(c))) col = i; });
      if (col < 0 && loose) cells.forEach(function (c, i) { if (col < 0 && NAME_RE.test(norm(c))) col = i; });
      if (col >= 0) { hRow = h; hCol = col; }
    }
    if (hRow < 0) return 0;
    var count = 0, prev = null;
    for (var r = hRow + 1; r < rows.length; r++) {
      var id = rows[r][hCol], filledCells = 0;
      rows[r].forEach(function (c) { if (c) filledCells++; });
      if (!id || filledCells < 2 || /^(total|summary|note|notes|legend)\b/i.test(id)) continue;
      if (id === prev) continue; // same id repeated on consecutive step rows
      prev = id;
      count++;
    }
    return count;
  }
  function countXlsx(buf) {
    if (typeof DecompressionStream === "undefined") throw new Error("this browser cannot read xlsx");
    var ents = zipEntries(buf);
    return Promise.all([zipRead(buf, ents, "xl/workbook.xml"), zipRead(buf, ents, "xl/_rels/workbook.xml.rels"), zipRead(buf, ents, "xl/sharedStrings.xml")]).then(function (r) {
      if (!r[0]) throw new Error("not an xlsx workbook");
      var rel = {}, shared = [], i, j;
      if (r[1]) { var rl = xml(r[1]).getElementsByTagName("Relationship"); for (i = 0; i < rl.length; i++) rel[rl[i].getAttribute("Id")] = rl[i].getAttribute("Target"); }
      if (r[2]) {
        var sis = xml(r[2]).getElementsByTagName("si");
        for (i = 0; i < sis.length; i++) { var ts = sis[i].getElementsByTagName("t"), s = ""; for (j = 0; j < ts.length; j++) s += ts[j].textContent; shared.push(s); }
      }
      var sheets = xml(r[0]).getElementsByTagName("sheet"), jobs = [], list = [];
      for (i = 0; i < sheets.length; i++) {
        var nm = sheets[i].getAttribute("name") || "", tg = rel[sheets[i].getAttribute("r:id")];
        if (!tg || SKIP_SHEET.test(nm)) continue;
        list.push({ nm: nm, tg: tg });
      }
      var only = list.filter(function (s) { return TEST_SHEET.test(s.nm.trim()); });
      var useOnly = only.length > 0;
      (useOnly ? only : list).forEach(function (s) {
        jobs.push(zipRead(buf, ents, s.tg.charAt(0) === "/" ? s.tg.slice(1) : "xl/" + s.tg).then(function (t) { return t ? countSheet(sheetRows(xml(t), shared), useOnly) : 0; }));
      });
      return Promise.all(jobs).then(function (a) { return a.reduce(function (x, y) { return x + y; }, 0); });
    });
  }
  function tryFtc(it, list, n) {
    if (n >= list.length) return Promise.resolve();
    return fetch(list[n].content, { credentials: "same-origin" })
      .then(function (r) { if (!r.ok) throw new Error("download returned " + r.status); return r.arrayBuffer(); })
      .then(countXlsx)
      .then(function (c) {
        if (c > 0) { it.count = c; ftc.counted++; return; }
        return tryFtc(it, list, n + 1);
      }, function (e) {
        ftc.failed++;
        if (!ftc.err) ftc.err = e && e.message ? e.message : String(e);
        return tryFtc(it, list, n + 1);
      });
  }
  function ftcPhase() {
    var todo = items.filter(function (it) { return pickFtc(it.atts).length; });
    ftc.found = todo.length;
    if (!todo.length) return Promise.resolve();
    var next = 0, done = 0;
    progress("Reading test case files 0/" + todo.length + "...", 0, todo.length);
    function worker() {
      if (next >= todo.length) return Promise.resolve();
      var it = todo[next++];
      return tryFtc(it, pickFtc(it.atts), 0).then(function () { done++; progress("Reading test case files " + done + "/" + todo.length + "...", done, todo.length); return worker(); });
    }
    return Promise.all([worker(), worker(), worker(), worker(), worker(), worker(), worker(), worker()]);
  }
  function showBox(text, note) {
    var old = document.getElementById("frng-jira-box");
    if (old) old.remove();
    if (prog) { prog.remove(); prog = null; }
    var box = document.createElement("div");
    box.id = "frng-jira-box";
    box.style.cssText = "position:fixed;top:20px;right:20px;z-index:2147483647;width:440px;background:#fff;color:#172b4d;border:2px solid #0052cc;border-radius:8px;padding:14px;font:14px Arial,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35)";
    box.innerHTML = '<b></b><textarea readonly style="width:100%;height:90px;margin:8px 0;font:12px monospace"></textarea>' +
      '<button style="padding:6px 12px;margin-right:8px;cursor:pointer">Copy</button><button style="padding:6px 12px;cursor:pointer">Close</button>' +
      '<div style="margin-top:8px;font-size:12px"></div>';
    box.lastChild.textContent = note;
    box.querySelector("b").textContent = rows.length + " ticket(s) fetched";
    var ta = box.querySelector("textarea");
    ta.value = text;
    var btns = box.querySelectorAll("button");
    btns[0].onclick = function () {
      ta.select();
      var done = function () { btns[0].textContent = "Copied"; };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { document.execCommand("copy"); done(); });
      else { document.execCommand("copy"); done(); }
    };
    btns[1].onclick = function () { box.remove(); };
    document.body.appendChild(box);
  }
  progress("Connecting to Jira...");
  loadExtras().then(function () { return page(""); }).then(function () {
    if (!items.length) return nothingFound().then(function () { return "empty"; });
    return ftcPhase().catch(function (e) { ftc.failed++; if (!ftc.err) ftc.err = e.message; });
  }).then(function (r) {
    if (!items.length) return;
    var head = ["Issue Type", "Issue Key", "Summary", "Priority"];
    groups.forEach(function (g) { if (g.ids.length) head.push(g.label); });
    if (ftc.counted) head.push("# Test Cases", "# Passed", "# Failed");
    // Comments are only added when at least one ticket has an FTC workbook, so
    // teams that keep test cases elsewhere (e.g. Zephyr) do not get a wrong
    // "No FTC attached" on every ticket.
    var withComments = ftc.found > 0;
    if (withComments) head.push("Comments");
    items.forEach(function (it) {
      var cells = it.cells.slice();
      if (ftc.counted) cells.push(it.count ? it.count : "", it.count ? it.count : "", it.count ? 0 : "");
      if (withComments) cells.push(it.count ? "" : (pickFtc(it.atts).length ? "FTC attached but could not be read" : "No FTC attached"));
      rows.push(cells.map(q).join("\t"));
    });
    var text = head.map(q).join("\t") + "\n" + rows.join("\n");
    var note = "";
    if (ftc.found) note = "Test counts filled from FTC files for " + ftc.counted + " of " + items.length + " ticket(s)" +
      (ftc.failed ? "; " + ftc.failed + " FTC download/read problem(s), first: " + ftc.err : "") + ".";
    else note = "No FTC .xlsx attachment found, so test counts were not filled.";
    var vnames = Object.keys(versions).sort(function (a, b) { return versions[b].n - versions[a].n; });
    var release = vnames.length ? { name: vnames[0], date: versions[vnames[0]].date, distinct: vnames.length } : null;
    var fallback = "Could not reach the app tab. Copy, then paste into the grid in Release Notes Generator.";
    if (!appWin) { showBox(text, fallback); return; }
    var origin = "*";
    try { origin = new URL(appUrl).origin; if (origin === "null") origin = "*"; } catch (e) { origin = "*"; }
    var acked = false, tries = 0;
    window.addEventListener("message", function (ev) {
      if (!ev.data || ev.data.type !== "frng-jira-ack" || acked) return;
      acked = true;
      tellStop = true;
      // one box only: turn the "Sending..." box into the "sent" box, then remove it
      var doneMsg = "✔ " + rows.length + " ticket" + (rows.length === 1 ? "" : "s") + " sent to Release Notes Generator. Switch back to that tab.";
      if (!prog) { prog = document.createElement("div"); prog.style.cssText = "position:fixed;top:20px;right:20px;z-index:2147483647;color:#fff;border-radius:6px;padding:10px 14px;font:14px Arial,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3)"; document.body.appendChild(prog); }
      prog.textContent = doneMsg;
      prog.style.background = "#1d6f42";
      var p2 = prog; prog = null;
      setTimeout(function () { p2.remove(); }, 12000);
      try { appWin.focus(); } catch (e) {}
    });
    progress("Sending " + rows.length + " tickets to Release Notes Generator...", rows.length, rows.length);
    var timer = setInterval(function () {
      tries++;
      if (acked) { clearInterval(timer); return; }
      // the app tab that opened this one did not answer: open a fresh app tab instead
      if (viaOpener && tries === 8) { viaOpener = false; try { var w2 = window.open(appUrl, "_blank"); if (w2) appWin = w2; } catch (e) {} }
      if (tries > 40) { clearInterval(timer); showBox(text, fallback); return; }
      try { appWin.postMessage({ type: "frng-jira-tickets", text: text, count: rows.length, note: note, release: release, run: runId }, origin); } catch (e) {}
    }, 500);
  }).catch(function (e) {
    if (appWin) {
      {
        // Tell the app tab what went wrong; never close it.
        var o2 = "*";
        try { o2 = new URL(appUrl).origin; if (o2 === "null") o2 = "*"; } catch (x) {}
        try { appWin.postMessage({ type: "frng-jira-progress", msg: "Jira import failed: " + e.message, fail: true, done: 0, total: 0, run: runId }, o2); } catch (x) {}
      }
    }
    alert("Jira import failed: " + e.message + "\nPage: " + location.origin);
  });
}

function getJiraBookmarkletCode() {
  const appUrl = location.href.split("#")[0].split("?")[0];
  return "javascript:" + encodeURIComponent("(function(){var jqlFromInput=" + jqlFromInput.toString() + ";(" + jiraFetchBookmarklet.toString() + ")(" + JSON.stringify(appUrl) + ")})()");
}

// Receives tickets posted by the bookmarklet from a Jira tab. Only accepted
// from *.atlassian.net, and only when the message has the expected shape.
// Only the Jira site this person normally imports from is trusted without asking:
// the first successful import pins it; another *.atlassian.net site must be approved.
function jiraHostAllowed(host, silent) {
  if (!/\.atlassian\.net$/.test(host)) return false;
  let pinned = "";
  try { pinned = Store.get("frng_jira_host") || ""; } catch (e) {}
  if (!pinned || pinned === host) return true;
  window.__jiraHostOk = window.__jiraHostOk || {};
  if (window.__jiraHostOk[host] !== undefined) return window.__jiraHostOk[host];
  if (silent) return false;
  const ok = confirm("Tickets are being sent from " + host + ", not your usual Jira site (" + pinned + "). Accept them?");
  window.__jiraHostOk[host] = ok;
  return ok;
}

function onJiraMessage(ev) {
  const d = ev.data;
  if (d && d.type === "frng-jira-progress" && typeof d.msg === "string") {
    let h = "";
    try { h = new URL(ev.origin).hostname; } catch (e) { return; }
    if (!jiraHostAllowed(h, true)) return;
    window.__jiraRuns = window.__jiraRuns || {};
    if (d.run && window.__jiraRuns[d.run]) return; // progress of a run already imported
    if (window.__jiraImported) {
      if (!d.run && Date.now() - (window.__jiraLastAt || 0) < 10000) return; // a late retry of the run just handled
      window.__jiraImported = ""; // a new run: show its progress
    }
    window.__jiraProgressSeen = true;
    const total = Number(d.total) || 0, done = Math.min(Number(d.done) || 0, total);
    const bar = total ? " " + "▰".repeat(Math.round(done / total * 10)) + "▱".repeat(10 - Math.round(done / total * 10)) : "";
    if (d.fail) {
      // The Jira tab found nothing to send: say why and stop waiting.
      clearTimeout(window.__jiraWaitTimer);
      showJiraWait("⚠ " + d.msg.slice(0, 200));
      return;
    }
    showJiraWait("⏳ " + d.msg.slice(0, 120) + bar);
    clearTimeout(window.__jiraWaitTimer);
    window.__jiraWaitTimer = setTimeout(() => showJiraWait("Still waiting for Jira. Go back to the Jira tab: it shows the progress, or click the bookmark again."), 240000);
    return;
  }
  if (!d || d.type !== "frng-jira-tickets" || typeof d.text !== "string") return;
  let host = "";
  try { host = new URL(ev.origin).hostname; } catch (e) { return; }
  if (!jiraHostAllowed(host, false)) return;
  if (ev.source) ev.source.postMessage({ type: "frng-jira-ack" }, ev.origin);
  // Retries of the delivery just handled are dropped; a later run with the same
  // tickets (grid cleared, bookmark clicked again) is imported again.
  // A run id (sent by the current bookmark) is exact; older bookmarks fall back to text + time.
  window.__jiraRuns = window.__jiraRuns || {};
  if (typeof d.run === "string" && d.run) {
    if (window.__jiraRuns[d.run]) return;
    window.__jiraRuns[d.run] = true;
  } else if (window.__jiraLastText === d.text && Date.now() - (window.__jiraLastAt || 0) < 10000) return;
  window.__jiraLastText = d.text; window.__jiraLastAt = Date.now();
  let release = null;
  if (d.release && typeof d.release.name === "string" && d.release.name.length <= 100) {
    release = {
      name: d.release.name.trim(),
      date: typeof d.release.date === "string" ? d.release.date : "",
      distinct: Number(d.release.distinct) || 1
    };
  }
  const imported = importTsvIntoGrid(d.text, "Jira", typeof d.note === "string" ? d.note : "", { jira: true, release });
  window.__jiraLastAt = Date.now();
  if (imported === false) {
    window.__jiraImported = "";
    showJiraWait("Nothing was imported (cancelled or not recognised). Click the bookmark again to retry.");
    return;
  }
  window.__jiraImported = d.text;
  try { Store.set("frng_jira_host", host); } catch (e) {}
  jiraImported(Number(d.count) || 0);
}

// ---- "Import tickets from Jira" panel ----
const JIRA_BASE = "https://odessainc.atlassian.net";
const JIRA_HIST_KEY = "frng_jira_hist";
function jiraHistory() {
  try { const a = JSON.parse(localStorage.getItem(JIRA_HIST_KEY) || "[]"); return Array.isArray(a) ? a.filter(x => typeof x === "string").slice(0, 8) : []; } catch (e) { return []; }
}
function jiraRememberQuery(q) {
  try { const h = [q].concat(jiraHistory().filter(x => x !== q)).slice(0, 8); localStorage.setItem(JIRA_HIST_KEY, JSON.stringify(h)); } catch (e) {}
  jiraFillHistory();
}
function jiraFillHistory() {
  const dl = document.getElementById("jiraHistory");
  if (!dl) return;
  dl.textContent = "";
  jiraHistory().forEach(h => { const o = document.createElement("option"); o.value = h; dl.appendChild(o); });
}
// Turns what the user typed into a JQL: a fix version (118.7.31.2), ticket keys
// (TIC03-101, TIC03-102) or a full JQL, which is passed through as typed.
// ONE builder for the Jira search box and for the bookmark (the bookmark gets this
// function's source text, see getJiraBookmarkletCode). Plain ES5, no outside names.
// Raw JQL is kept as is only when it has a field operator, IN (...), IS EMPTY or ORDER BY;
// a plain fix-version name such as "7.41.1 (Core)" is quoted instead.
function jqlFromInput(input) {
  var t = String(input || "").trim();
  if (!t) return "";
  if (/\border\s+by\b/i.test(t) || /[A-Za-z_][\w. ]*\s*(!=|<=|>=|=|~|<|>)/.test(t) || /\b(not\s+)?in\s*\(/i.test(t) || /\bis\s+(not\s+)?(empty|null)\b/i.test(t)) return t;
  t = t.replace(/^[\s,;]+|[\s,;]+$/g, "");
  if (/^[A-Za-z][A-Za-z0-9]+-\d+([\s,;]+[A-Za-z][A-Za-z0-9]+-\d+)*$/.test(t)) {
    return "key in (" + t.split(/[\s,;]+/).map(function (k) { return k.toUpperCase(); }).join(", ") + ") ORDER BY key ASC";
  }
  var q = t.split(",").map(function (v) { return v.trim().replace(/^["']|["']$/g, "").replace(/"/g, ""); }).filter(Boolean).map(function (v) { return '"' + v + '"'; });
  if (!q.length) return "";
  return (q.length === 1 ? "fixVersion = " + q[0] : "fixVersion in (" + q.join(", ") + ")") + " ORDER BY key ASC";
}
function buildJql(input) { return jqlFromInput(input); }
function jiraSetupState(done) {
  const setup = document.getElementById("jiraSetup"), ready = document.getElementById("jiraReady");
  if (setup) setup.hidden = !!done;
  if (ready) ready.hidden = !done;
}
// True when this tab was opened from a Jira tab by the bookmark (and is not a
// shared-sheet link). Such a tab is about to be filled with fresh tickets, so
// the "Restore draft" and "Reconnect shared sheet" prompts would only get in
// the way. Nothing is deleted: the saved draft stays until the import
// replaces it, and a live shared sheet keeps running in its own tab.
// A refresh keeps the old referrer, so a reload (or back/forward) of this tab must
// NOT count as a fresh arrival: otherwise the saved draft's "Restore" prompt is
// hidden and a "getting tickets" notice waits for tickets that never come.
// The answer is worked out once per page load.
let __fromJira = null;
function openedFromJira() {
  if (__fromJira !== null) return __fromJira;
  let fromJira = false;
  try { fromJira = /\.atlassian\.net$/.test(new URL(document.referrer).hostname); } catch (e) {}
  let navType = "";
  try { const n = performance.getEntriesByType("navigation")[0]; navType = n ? n.type : ""; } catch (e) {}
  let seen = false;
  try { seen = sessionStorage.getItem("frng_from_jira_seen") === "1"; } catch (e) {}
  if (fromJira && (navType === "reload" || navType === "back_forward" || seen)) fromJira = false;
  if (fromJira) { try { sessionStorage.setItem("frng_from_jira_seen", "1"); } catch (e) {} }
  __fromJira = fromJira && !/room=/.test(location.hash);
  return __fromJira;
}

// "How to use" panel: opened only when asked for, closes with Esc, a click outside, or Close.
function initHowTo() {
  const m = document.getElementById("howModal"), b = document.getElementById("howBtn"), c = document.getElementById("howClose");
  if (!m || !b) return;
  const close = () => { m.hidden = true; document.body.classList.remove("gw-locked"); try { b.focus(); } catch (e) {} };
  b.addEventListener("click", () => { m.hidden = false; document.body.classList.add("gw-locked"); try { c.focus(); } catch (e) {} });
  c.addEventListener("click", close);
  m.addEventListener("click", e => { if (e.target === m) close(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !m.hidden) close(); });
}

function showJiraWait(msg) {
  let el = document.getElementById("jiraWait");
  if (!el) { el = document.createElement("div"); el.id = "jiraWait"; el.className = "jira-wait"; el.setAttribute("role", "status"); document.body.appendChild(el); }
  el.textContent = msg;
}
function hideJiraWait() {
  clearTimeout(window.__jiraWaitTimer);
  const el = document.getElementById("jiraWait");
  if (el) el.remove();
}

function jiraImported(count) {
  hideJiraWait();
  if (window.__draftOfferLater) { window.__draftOfferLater = false; try { showRestoreBanner(); } catch (e) {} }
  const jd = document.getElementById("jiraImport");
  if (jd) jd.open = false;
  try { localStorage.setItem("frng_jira_ok", "1"); } catch (e) {}
  jiraSetupState(true);
  const st = document.getElementById("jiraStatus");
  if (st) { st.className = "jira-status is-ok"; st.textContent = "✔ " + (count || "The") + " ticket" + (count === 1 ? "" : "s") + " came in from Jira. Check the grid below, then click Parse."; }
  const zone = document.getElementById("ticketZone");
  if (zone) { try { zone.scrollIntoView({ behavior: "smooth", block: "start" }); } catch (e) {} }
  const old = document.title;
  if (!/^✔/.test(old)) {
    document.title = "✔ Jira tickets are in · " + old;
    setTimeout(() => { if (document.title.indexOf("✔ Jira") === 0) document.title = old; }, 8000);
  }
}
function initJiraPanel() {
  const input = document.getElementById("jiraQuery"), btn = document.getElementById("jiraOpenBtn");
  if (!input || !btn) return;
  const prev = document.getElementById("jiraPreview"), st = document.getElementById("jiraStatus");
  jiraFillHistory();
  let ok = false;
  try { ok = localStorage.getItem("frng_jira_ok") === "1"; } catch (e) {}
  jiraSetupState(ok);
  const show = () => { const j = buildJql(input.value); prev.textContent = j ? "Jira search: " + j : ""; return j; };
  input.addEventListener("input", show);
  const go = () => {
    const j = show();
    if (!j) { st.className = "jira-status is-bad"; st.textContent = "Type a fix version, ticket keys or a JQL first."; input.focus(); return; }
    jiraRememberQuery(input.value.trim());
    try { localStorage.setItem("frng_last_jql", j); } catch (e) {}
    const w = window.open(JIRA_BASE + "/issues/?jql=" + encodeURIComponent(j), "frng_jira");
    if (!w) { st.className = "jira-status is-bad"; st.textContent = "Your browser blocked the new tab. Allow pop-ups for this page and click again."; return; }
    st.className = "jira-status";
    st.textContent = "Jira is open in a new tab. Click your “Fetch Jira tickets” bookmark there. The tickets will appear here by themselves.";
  };
  btn.addEventListener("click", go);
  input.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); go(); } });
  const done = document.getElementById("jiraSetupDone"), again = document.getElementById("jiraSetupShow");
  if (done) done.addEventListener("click", () => { try { localStorage.setItem("frng_jira_ok", "1"); } catch (e) {} jiraSetupState(true); });
  if (again) again.addEventListener("click", () => jiraSetupState(false));
}

// Puts the Jira fix version (most common one among the imported tickets) into
// the release details. The version number is only filled when it looks like a
// version (e.g. 118.7.31.2) and only into empty boxes; the date replaces an
// empty box or the default "today". Filled boxes are highlighted for review.
function applyRelease(rel) {
  if (!rel || !rel.name) return "";
  const looksLikeVersion = /^\d+(\.\d+){1,4}$/.test(rel.name);
  document.querySelectorAll("[data-site-card]").forEach(card => {
    const v = card.querySelector('[data-field="cdVersion"]');
    if (looksLikeVersion && v && !v.value.trim()) {
      v.value = rel.name;
      markAutoFilled(v.closest(".field"), v);
    }
  });
  let msg = `Jira fix version "${rel.name}"`;
  msg += looksLikeVersion ? " was put into the release details; please review." : " does not look like a version number, so the release version was not filled.";
  if (rel.distinct > 1) msg += ` (${rel.distinct} different fix versions were found; used the most common.)`;
  return msg;
}

// UPDATE mode of the Jira import: keeps everything already in the grid, adds
// tickets that are not there yet (matched by Issue Key) and fills only blank
// cells of existing tickets. Never overwrites a typed value.
// Cells the import rules filled by themselves (Section, Type, Datafix), per ticket
// key, remembered so a later UPDATE import can correct them. Typed values never
// match, so they are never overwritten.
const AUTO_CELLS_KEY = "frng_auto_cells_v1";
function loadAutoCells() {
  try { const o = JSON.parse(Store.get(AUTO_CELLS_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch (e) { return {}; }
}
function saveAutoCells(o) {
  try {
    const keys = Object.keys(o);
    if (keys.length > 3000) keys.slice(0, keys.length - 3000).forEach(k => delete o[k]);
    Store.set(AUTO_CELLS_KEY, JSON.stringify(o));
  } catch (e) { /* not critical */ }
}

function mergeImportedRows(data) {
  const keyIdx = GRID_COLUMNS.indexOf("key");
  const autoCols = ["targetSection", "subType", "datafix", "priority", "summary"].map(c => GRID_COLUMNS.indexOf(c));
  const auto = loadAutoCells();
  const cur = getGridRowsData();
  const byKey = new Map();
  cur.forEach((r, i) => {
    const k = (r[keyIdx] || "").trim().toUpperCase();
    if (k && !byKey.has(k)) byKey.set(k, i);
  });
  let added = 0, updated = 0, cells = 0;
  data.forEach(rec => {
    const k = (rec[keyIdx] || "").trim().toUpperCase();
    if (!k) return;
    if (byKey.has(k)) {
      const row = cur[byKey.get(k)];
      let changed = false;
      rec.forEach((v, i) => {
        const have = (row[i] || "").trim();
        if (v && !have) { row[i] = v; cells++; changed = true; }
        else if (v && autoCols.includes(i) && auto[k] && auto[k][i] === have && have !== v) {
          // the import itself filled this cell last time: take the corrected value
          row[i] = v; cells++; changed = true;
          (auto[k] = auto[k] || {})[i] = v;
        }
      });
      if (changed) updated++;
    } else {
      cur.push(rec);
      byKey.set(k, cur.length - 1);
      added++;
    }
  });
  saveAutoCells(auto);
  // Rows that were already there keep their identity, so in a shared sheet this is
  // an edit of those rows and not a delete-and-recreate of every row for everyone.
  const rowIds = Array.from(document.getElementById("pasteGridBody").children).map(tr => tr.dataset.rid || "");
  const keep = cur.map((r, i) => ({ r, rid: i < rowIds.length ? rowIds[i] : "" })).filter(x => x.r.some(c => (c || "").trim()));
  setGridRowsData(keep.map(x => x.r));
  Array.from(document.getElementById("pasteGridBody").children).forEach((tr, i) => { if (keep[i] && keep[i].rid) tr.dataset.rid = keep[i].rid; });
  return `Updated from Jira: ${added} new ticket(s) added, ${updated} existing ticket(s) had ${cells} cell(s) filled or corrected. Nothing you typed was changed.`;
}

// Rules applied to Jira-imported rows (grid column arrays, GRID_COLUMNS order).
// Fills Datafix, Release Notes Section and (for Tasks) Type from the imported
// ticket data. Only empty cells are filled; typed values are never overwritten.
function applyJiraTypeRules(rows) {
  const typeIdx = GRID_COLUMNS.indexOf("subType");
  const summaryIdx = GRID_COLUMNS.indexOf("summary");
  const datafixIdx = GRID_COLUMNS.indexOf("datafix");
  const sectionIdx = GRID_COLUMNS.indexOf("targetSection");
  const issueTypeIdx = GRID_COLUMNS.indexOf("issueType");
  const keyIdx2 = GRID_COLUMNS.indexOf("key");
  const priorityIdx = GRID_COLUMNS.indexOf("priority");
  const autoCols2 = [sectionIdx, typeIdx, datafixIdx, priorityIdx, summaryIdx];
  const autoStore = loadAutoCells();
  rows.forEach(rec => {
    const issueType = rec[issueTypeIdx] || "";
    const summary = rec[summaryIdx] || "";

    // Datafix is Yes only when the Jira "Data Fix Provided" field says so.
    // The summary is never used.
    if (/^\s*(yes|true|y)\b/i.test(String(rec[datafixIdx] || ""))) rec[datafixIdx] = "Yes";

    // Release Notes Section rules (only fill empty cells, never overwrite):
    //  - Bug                    -> Code Drop Defects, always
    //  - Requirement / CR       -> Requirements, always
    //  - Task                   -> Business Configuration when the summary
    //                              mentions RBS, EBC/EBS or Config; otherwise
    //                              Tasks Completed
    //  - any other issue type   -> left blank for the app's own routing
    // Type (RBS/EBC) is only set for Tasks, so Bugs and Requirements never
    // trigger the Business Configuration table or the "No RBS Impact" note.
    let section = "";
    if (/bug/i.test(issueType)) section = SECTION_LABELS.cdd;
    else if (/requirement|change request|^\s*cr\s*$/i.test(issueType)) section = SECTION_LABELS.req;
    else if (/task/i.test(issueType)) {
      let type = "";
      if (/\bRBSs?\b/i.test(summary)) type = "RBS";
      else if (/\bconfig(s|ured?|urations?)?\b/i.test(summary) || /\bapproach(es)?\b/i.test(summary)) type = "Config Approach";
      else if (/\bschemas?\b/i.test(summary)) type = "Schema Changes";
      else if (/\bEB[CS]s?\b/i.test(summary)) type = "EBC";
      if (type) {
        section = SECTION_LABELS.bizconfig;
        if (type && !rec[typeIdx]) rec[typeIdx] = type;
      } else {
        section = SECTION_LABELS.tasks;
      }
    }
    if (section && !rec[sectionIdx]) rec[sectionIdx] = section;
    const k2 = (rec[keyIdx2] || "").trim().toUpperCase();
    if (k2) {
      // Remember what the import wrote, so a later UPDATE can tell it from something typed.
      // An entry already there is kept: the merge compares against it first.
      autoCols2.forEach(i => {
        if (!rec[i]) return;
        const slot = (autoStore[k2] = autoStore[k2] || {});
        if (slot[i] === undefined) slot[i] = rec[i];
      });
    }
  });
  saveAutoCells(autoStore);
}

// Replaces the grid with a header-mapped table of text (same mapping as paste).
// opts.jira = offer UPDATE mode; opts.raw = no Jira rules and no re-sorting
// (used for files exported from this app); opts.release = fix version to apply.
// Returns true when the grid was changed.
function importTsvIntoGrid(text, sourceLabel, note, opts) {
  opts = opts || {};
  const rows = parseDelimitedRows(text, "\t").map(r => r.map(cleanCell));
  if (rows.length < 2 || !looksLikeHeader(rows[0])) return false;
  let mode = "replace";
  if (gridHasContent()) {
    if (opts.jira) {
      if (confirm(`The grid already has tickets.\n\nOK = UPDATE: keep everything in the grid, add new tickets and fill blank cells from ${sourceLabel}.\nCancel = other options`)) mode = "merge";
      else if (!confirm(`Replace the whole grid with ${rows.length - 1} ticket(s) from ${sourceLabel}?\nEverything typed in the grid will be lost.${roomWarn()}`)) return false;
    } else if (!confirm(`Replace the current grid with ${rows.length - 1} ticket(s) from ${sourceLabel}?${roomWarn()}`)) return false;
  }
  const undoSnap = gridHasContent() ? serializeFormState() : null; // lets the person undo the change below
  const fieldMap = mapHeaderRow(rows[0]);
  const data = rows.slice(1).map(cells => {
    const rec = GRID_COLUMNS.map(() => "");
    cells.forEach((val, i) => {
      const idx = GRID_COLUMNS.indexOf(fieldMap[i]);
      if (idx >= 0) rec[idx] = val;
    });
    return rec;
  });
  if (!opts.raw) { if (mode !== "merge") saveAutoCells({}); applyJiraTypeRules(data); }
  let msg;
  if (mode === "merge") {
    msg = mergeImportedRows(data);
  } else {
    if (!opts.raw) {
      // Default order for the BA: by BA SPOC, then Issue Type (A-Z, blanks last).
      // Grid order only; the sections below are still ordered by priority.
      const spocIdx = GRID_COLUMNS.indexOf("baSpoc");
      const itIdx = GRID_COLUMNS.indexOf("issueType");
      const cmp = (a, b) => {
        if (!a !== !b) return a ? -1 : 1;
        return a.localeCompare(b, undefined, { sensitivity: "base" });
      };
      data.sort((x, y) => cmp(x[spocIdx], y[spocIdx]) || cmp(x[itIdx], y[itIdx]));
    }
    setGridRowsData(data);
    msg = `Imported ${data.length} ticket(s) from ${sourceLabel}. Review, then click Parse.`;
  }
  if (note) msg += " " + note;
  if (opts.release) { const r = applyRelease(opts.release); if (r) msg += " " + r; }
  scheduleFormChangeHandlers();
  const st = document.getElementById("pasteStatus");
  if (st) st.textContent = msg;
  if (undoSnap) showUndoToast(mode === "merge" ? "Grid updated." : "Grid replaced.", undoSnap);
  return true;
}

function initJiraImport() {
  window.addEventListener("message", onJiraMessage);
  initHowTo();
  initJiraPanel();
  const link = document.getElementById("jiraBookmarklet");
  if (!link) return;
  link.setAttribute("href", getJiraBookmarkletCode());
  link.addEventListener("click", e => {
    e.preventDefault();
    alert("Drag this button to your bookmarks bar, then click it while on a Jira page. Clicking it here does nothing.");
  });
  document.getElementById("copyBookmarkletBtn").addEventListener("click", () => {
    const code = getJiraBookmarkletCode();
    const done = () => { document.getElementById("copyBookmarkletBtn").textContent = "Copied"; };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(code).then(done, () => {});
  });
}

function handleGridPaste(e) {
  const targetCell = e.target.closest("td[contenteditable]");
  if (!targetCell) return;
  const clipboard = e.clipboardData || window.clipboardData;
  if (!clipboard) return;
  const text = clipboard.getData("text/plain");
  if (!text) return;
  e.preventDefault();

  // Tab-separated (Excel/Sheets) unless there's no tab at all and the first
  // line is a comma-separated header row, i.e. a CSV. Parsed quote-aware: a
  // cell Excel wraps in quotes (multi-line text, text containing quotes)
  // stays ONE cell instead of being split into phantom rows/columns, which
  // used to shift every column after it for the rest of the paste.
  let delim = "\t";
  if (!text.includes("\t")) {
    const firstLine = text.replace(/\r/g, "").split("\n").find(l => l.trim() !== "") || "";
    const commaCells = firstLine.split(",");
    if (commaCells.length > 1 && looksLikeHeader(commaCells)) delim = ",";
  }
  let rows = parseDelimitedRows(text, delim).map(r => r.map(cleanCell));
  if (rows.length === 0) return;

  // Plain single-value paste into one cell — no tabs/newlines to spread across cells.
  if (rows.length === 1 && rows[0].length === 1) {
    // Put the text where the caret is (replacing any selection) so a cell being
    // edited keeps its other words; a cell that is only selected is replaced whole.
    const sel = window.getSelection && window.getSelection();
    if (targetCell.isContentEditable && sel && sel.rangeCount && targetCell.contains(sel.anchorNode) && targetCell.textContent.trim() !== "") {
      const rg = sel.getRangeAt(0);
      rg.deleteContents();
      const tn = document.createTextNode(rows[0][0]);
      rg.insertNode(tn);
      rg.setStartAfter(tn); rg.collapse(true);
      sel.removeAllRanges(); sel.addRange(rg);
    } else {
      targetCell.textContent = rows[0][0];
    }
    scheduleFormChangeHandlers();
    return;
  }

  // Map each pasted column to a field name rather than assuming the source
  // data's column layout matches this grid's own column order — a raw Jira
  // export, for instance, won't have a "Release Notes Section" column, so a
  // purely positional paste starting from the clicked cell would silently
  // shift every column after it. If the pasted block's own first line looks
  // like a header, use it (same flexible matching the core parser uses,
  // handling synonyms and any column order); otherwise fall back to the same
  // best-effort fixed order the core parser assumes for headerless pastes.
  let fieldMap; // index -> field name
  const hasHeader = looksLikeHeader(rows[0]);
  if (hasHeader) {
    fieldMap = mapHeaderRow(rows[0]);
    rows = rows.slice(1);
  } else {
    fieldMap = {};
    const clickedIdx = GRID_COLUMNS.indexOf(targetCell.dataset.col);
    if (clickedIdx > 0) {
      // No header and the paste starts in a later column: fill from that column onwards.
      for (let i = 0; i < rows[0].length && clickedIdx + i < GRID_COLUMNS.length; i++) fieldMap[i] = GRID_COLUMNS[clickedIdx + i];
    } else {
      detectHeaderlessOrder(rows).forEach((field, i) => { fieldMap[i] = field; });
    }
  }
  rows = rows.filter(r => !isStruckRow(r)); // crossed-out rows are not imported
  if (rows.length === 0) return;

  const body = document.getElementById("pasteGridBody");
  // Rows hidden by a filter are skipped, so a paste never writes into rows nobody can see.
  const gridRows = Array.from(body.children).filter(tr => !tr.classList.contains("xl-hidden"));
  const startRow = targetCell.closest("tr");
  const startRowIndex = gridRows.indexOf(startRow);

  // Pasting several rows over rows that already hold data replaces them: say so first.
  if (rows.length > 1) {
    let filled = 0;
    for (let i = 0; i < rows.length && startRowIndex + i < gridRows.length; i++) {
      if (Array.from(gridRows[startRowIndex + i].querySelectorAll("td[data-col]")).some(td => td.textContent.trim())) filled++;
    }
    if (filled > 0 && !confirm(`This paste writes over ${filled} row(s) that already have data. Continue?`)) return;
  }

  rows.forEach((cells, i) => {
    const rowIndex = startRowIndex + i;
    if (rowIndex >= gridRows.length) gridRows.push(addGridRow(false));
    const targetRow = gridRows[rowIndex];
    // With a header row the mapping is authoritative, so each pasted row is
    // a complete record: wipe the row first. Otherwise any column the paste
    // didn't supply (e.g. a Jira export has no test-case columns) would keep
    // whatever the row held before -- example rows, or an earlier, different
    // ticket -- and silently attach those stale values to the new ticket.
    if (hasHeader) {
      GRID_COLUMNS.forEach(col => {
        const td = targetRow.querySelector(`td[data-col="${col}"]`);
        if (td) td.textContent = "";
      });
    }
    cells.forEach((val, colIdx) => {
      const field = fieldMap[colIdx];
      if (!field || !GRID_COLUMNS.includes(field)) return; // no matching grid column for this source column
      const td = targetRow.querySelector(`td[data-col="${field}"]`);
      if (td) td.textContent = val;
    });
  });

  scheduleFormChangeHandlers();
}

// ---------- UI bootstrap ----------

document.addEventListener("DOMContentLoaded", () => {
  buildSiteDetailCards();
  Object.keys(SECTION_CONFIG).forEach(refreshSiteTagsForSection);
  updateSiteDetailVisibility();
  document.getElementById("parseAllBtn").addEventListener("click", onParseAllNote);
  // Jira panel: folded by default once the bookmark is set up; remembers the person's own choice.
  (function () {
    const d = document.getElementById("jiraImport");
    if (!d) return;
    let pref = null, ok = false;
    try { pref = localStorage.getItem("frng_jira_open"); ok = localStorage.getItem("frng_jira_ok") === "1"; } catch (e) {}
    d.open = pref === "1" || (pref === null && !ok);
    d.addEventListener("toggle", () => { try { localStorage.setItem("frng_jira_open", d.open ? "1" : "0"); } catch (e) {} });
  })();
  // Opened from a Jira tab by the bookmark: tickets are still being fetched there.
  // Keep the Jira panel folded and show a clear "waiting" flash until they arrive.
  (function () {
    if (!openedFromJira()) return;
    const d = document.getElementById("jiraImport");
    if (d) d.open = false;
    showJiraWait("⏳ Getting your tickets from Jira… this page fills in by itself. Keep it open.");
    // Tell the Jira tab this page is ready for progress. Repeat until some arrives.
    let pings = 0;
    const ping = setInterval(() => {
      pings++;
      if (window.__jiraProgressSeen || window.__jiraImported || pings > 40) { clearInterval(ping); return; }
      try { if (window.opener) window.opener.postMessage({ type: "frng-app-ready" }, "*"); } catch (e) {}
    }, 500);
    // A bookmark saved before progress was added never reports it. Say so late and
    // gently, so the person knows what to do if nothing arrives.
    setTimeout(() => {
      if (window.__draftOfferLater && !window.__jiraImported) showRestoreBanner();
      if (window.__jiraProgressSeen || window.__jiraImported) return;
      // Tickets are late: do not keep the saved draft hidden meanwhile.
      if (window.__draftOfferLater) showRestoreBanner();
      showJiraWait("⏳ Still getting your tickets from Jira. The Jira tab is not reporting progress" + (window.opener ? "" : " (this tab lost its link to it)") + ". Keep this page open: the tickets still arrive when ready. If they do not, drag the button in the Jira panel to your bookmarks bar again and retry.");
    }, 20000);
    window.__jiraWaitTimer = setTimeout(() => showJiraWait("Still waiting for Jira. Go back to the Jira tab: it shows the progress, or click the bookmark again."), 240000);
  })();
  const detailCards = document.getElementById("siteDetailCards");
  detailCards.addEventListener("input", refreshSiteTabDots);
  detailCards.addEventListener("change", refreshSiteTabDots);
  updateAllSectionCollapseStates();
  const readyPanel = document.getElementById("readinessPanel");
  if (readyPanel) readyPanel.addEventListener("click", onReadinessClick);
  loadRememberedTemplateIfAny();

  document.querySelectorAll("[data-add]").forEach(btn => {
    btn.addEventListener("click", () => {
      const section = document.querySelector(`.collapsible-section[data-section="${btn.dataset.add}"]`);
      if (section) section.dataset.userPref = "expanded";
      addRow(btn.dataset.add);
      updateSectionCollapseState(btn.dataset.add);
    });
  });

  document.querySelectorAll("[data-toggle]").forEach(btn => {
    btn.addEventListener("click", () => toggleSectionCollapse(btn.dataset.toggle));
  });

  // Clicking anywhere on a collapsible section's header (or its collapsed
  // summary line) toggles it too -- not just the small toggle button --
  // since a bigger click target is easier to find and use. Clicks that
  // land on the header's own buttons (the toggle itself, "+ Add manually")
  // are excluded so those don't fire this a second time on top of their
  // own handlers.
  document.querySelectorAll(".collapsible-section").forEach(section => {
    const key = section.dataset.section;
    const head = section.querySelector(".section-head");
    if (head) {
      head.addEventListener("click", (e) => {
        if (e.target.closest(".section-head-actions")) return;
        toggleSectionCollapse(key);
      });
    }
    const summary = section.querySelector(".section-collapsed-summary");
    if (summary) summary.addEventListener("click", () => toggleSectionCollapse(key));
  });

  document.querySelectorAll('input[name="site"]').forEach(cb => {
    cb.addEventListener("change", () => {
      Object.keys(SECTION_CONFIG).forEach(refreshSiteTagsForSection);
      updateSiteDetailVisibility();
    });
  });

  document.getElementById("uploadTemplateBtn").addEventListener("click", () => {
    document.getElementById("templateFile").click();
  });
  document.getElementById("templateFile").addEventListener("change", onTemplateFileSelected);

  document.getElementById("downloadTemplateBtn").addEventListener("click", onDownloadBundledTemplate);

  initJiraImport();
  document.getElementById("parseBtn").addEventListener("click", onParseTickets);
  document.getElementById("copyTicketTemplateBtn").addEventListener("click", onInsertExampleRows);
  document.getElementById("copyGridBtn").addEventListener("click", onCopyGrid);
  document.getElementById("addGridRowBtn").addEventListener("click", () => addGridRow(true));
  document.getElementById("clearGridBtn").addEventListener("click", onClearGrid);
  document.getElementById("pasteGridBody").addEventListener("paste", handleGridPaste);
  initGrid();

  document.getElementById("generateBtn").addEventListener("click", onGenerate);
  document.getElementById("downloadAllBtn").addEventListener("click", onDownloadAll);
  document.getElementById("filesTrayClose").addEventListener("click", () => document.getElementById("filesTray").classList.add("hidden"));

  // Draft save/load/reset
  document.getElementById("saveDraftBtn").addEventListener("click", onSaveDraft);
  document.getElementById("loadDraftBtn").addEventListener("click", () => document.getElementById("loadDraftFile").click());
  document.getElementById("loadDraftFile").addEventListener("change", onLoadDraftFile);
  document.getElementById("resetBtn").addEventListener("click", onResetAll);
  document.getElementById("clearTicketsBtn").addEventListener("click", onClearParsedTickets);

  // Live summary + validation + autosave on any change within the form
  const content = document.querySelector(".content");
  content.addEventListener("input", scheduleFormChangeHandlers);
  content.addEventListener("change", scheduleFormChangeHandlers);
  content.addEventListener("click", scheduleFormChangeHandlers);
  const sideRail = document.getElementById("sideRail");
  // Status messages float as a flash and fade out on their own.
  const flashEl = document.getElementById("statusMsg");
  let flashTimer = null, flashKey = "";
  new MutationObserver(() => {
    const text = flashEl.textContent.trim();
    const key = text + "|" + flashEl.className.replace(/\s*toast-show/, "");
    if (!text) { clearTimeout(flashTimer); flashTimer = null; flashKey = ""; flashEl.classList.remove("toast-show"); return; }
    if (key === flashKey) { if (flashTimer && !flashEl.classList.contains("toast-show")) flashEl.classList.add("toast-show"); return; }
    flashKey = key;
    clearTimeout(flashTimer);
    flashEl.classList.add("toast-show");
    flashTimer = setTimeout(() => { flashTimer = null; flashKey = ""; flashEl.classList.remove("toast-show"); }, flashEl.classList.contains("error") ? 9000 : 6000);
  }).observe(flashEl, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  sideRail.addEventListener("input", scheduleFormChangeHandlers);
  sideRail.addEventListener("change", scheduleFormChangeHandlers);


  // Instant feedback on the TSR checkbox itself (show/hide the totals
  // preview immediately) rather than waiting on the 200ms debounce that
  // covers general form typing.
  document.getElementById("generateTsrCheckbox").addEventListener("change", renderTsrTotalsPreview);

  // Offer to restore an autosaved draft, but only if there's genuinely
  // something in it worth restoring -- also cleans up a stale trivial
  // autosave that may have been written before this check existed.
  if (prepareDrafts()) {
    // A tab opened by the Jira bookmark is about to be filled with tickets: offer the
    // earlier draft once they have arrived (or if they are late), never lose it.
    if (!openedFromJira()) showRestoreBanner();
    else window.__draftOfferLater = true;
  }

  renderSummary();
  renderTsrTotalsPreview();
  validateForm();
});

let formChangeTimer = null;
function sortSectionByPriority(sectionKey) {
  const cfg = SECTION_CONFIG[sectionKey];
  if (!cfg.rowFields.includes("priority")) return; // Business Configuration has no Priority field
  const container = document.getElementById(`${sectionKey}-rows`);
  if (!container) return;
  const rows = Array.from(container.children);
  const sorted = rows.slice().sort((a, b) => {
    const pa = priorityRank(a.querySelector('[data-field="priority"]')?.value);
    const pb = priorityRank(b.querySelector('[data-field="priority"]')?.value);
    return pa - pb; // stable: equal-priority rows keep their existing relative order
  });
  const changed = sorted.some((el, i) => el !== rows[i]);
  if (!changed) return; // avoid pointless DOM churn when already in order
  sorted.forEach(el => container.appendChild(el));
}

function sortAllSectionsByPriority() {
  Object.keys(SECTION_CONFIG).forEach(sortSectionByPriority);
}

// Marks grid cells the BA still has to fill and shows a count. Required, per
// row that has any content: Applies To, plus (for sections other than
// Business Configuration, which has no TSR/priority) Priority, # Test Cases
// and # Passed. # Failed is not flagged because blank usually means 0.
function refreshGridNeedsInput() {
  const body = document.getElementById("pasteGridBody");
  const msg = document.getElementById("gridNeedsInput");
  if (!body) return;
  let count = 0;
  let rowsWithData = 0;
  Array.from(body.children).forEach(tr => {
    const cells = {};
    GRID_COLUMNS.forEach(col => { cells[col] = tr.querySelector(`td[data-col="${col}"]`); });
    const val = col => (cells[col].textContent || "").trim();
    const hasData = GRID_COLUMNS.some(col => val(col) !== "");
    const need = {};
    if (hasData) {
      rowsWithData++;
      const section = decideSection(val("issueType"), val("subType"), val("targetSection"));
      need.sites = val("sites") === "";
      if (section !== "bizconfig") {
        need.priority = val("priority") === "";
        need.numTestCases = val("numTestCases") === "";
        need.testCasesPassed = val("testCasesPassed") === "";
      }
    }
    GRID_COLUMNS.forEach(col => {
      const flag = !!need[col];
      cells[col].classList.toggle("needs-input", flag);
      if (flag) count++;
    });
  });
  if (msg) {
    msg.textContent = rowsWithData === 0 ? "" : (count === 0 ? "All required cells filled" : `${count} cell${count === 1 ? "" : "s"} need input (highlighted)`);
    msg.classList.toggle("is-warn", count > 0);
  }
}

function scheduleFormChangeHandlers() {
  clearTimeout(formChangeTimer);
  formChangeTimer = setTimeout(() => {
    refreshGridNeedsInput();
    sortAllSectionsByPriority();
    updateAllSectionCollapseStates();
    renderSummary();
    validateForm();
    renderTsrTotalsPreview();
    autosaveDraft();
  }, 200);
}

// Live preview of the TSR's computed "PI Functional / Defects Testing"
// totals -- the exact same collectAllTicketsForTsr() + sum logic
// buildTsrDocx() uses at generation time, surfaced in the UI itself so
// someone can sanity-check the numbers before ever downloading the file.
function renderTsrTotalsPreview() {
  const panel = document.getElementById("tsrTotalsPreview");
  if (!panel) return;
  const checkbox = document.getElementById("generateTsrCheckbox");
  if (!checkbox || !checkbox.checked) {
    panel.classList.remove("visible");
    panel.innerHTML = "";
    return;
  }
  const tickets = collectAllTicketsForTsr();
  const sum = (field) => tickets.reduce((acc, t) => acc + (Number(t[field]) || 0), 0);
  const total = sum("numTestCases");
  const passed = sum("testCasesPassed");
  const failed = sum("testCasesFailed");
  const ticketsWithData = tickets.filter(t =>
    (Number(t.numTestCases) || 0) > 0 || (Number(t.testCasesPassed) || 0) > 0 || (Number(t.testCasesFailed) || 0) > 0
  ).length;

  panel.classList.add("visible");
  panel.innerHTML = `
    <div class="tsr-stat">
      <p class="tsr-stat-label">Total test cases</p>
      <p class="tsr-stat-value">${total}</p>
    </div>
    <div class="tsr-stat tsr-stat-passed">
      <p class="tsr-stat-label">Passed</p>
      <p class="tsr-stat-value">${passed}</p>
    </div>
    <div class="tsr-stat tsr-stat-failed">
      <p class="tsr-stat-label">Failed</p>
      <p class="tsr-stat-value">${failed}</p>
    </div>
    <p class="tsr-totals-preview-note">Based on ${ticketsWithData} ticket${ticketsWithData === 1 ? "" : "s"} with test-case data entered</p>
  `;
}

// Guards against offering to "restore" a session that never had anything
// worth restoring in the first place. Without this, merely clicking
// anywhere on the page (content's click listener debounces into
// autosaveDraft() unconditionally) persists a snapshot -- so someone who
// just opened the app, poked around, and left would see "We found an
// autosaved draft" on their next visit even though nothing was ever
// actually entered. Release date is deliberately excluded here since it's
// now defaulted to today on every fresh load regardless of any real input.
function isFormStateMeaningful(state) {
  if (!state) return false;
  // Deviating from the default site selection (Core only) is itself a
  // deliberate choice worth not losing on a refresh, even before anything
  // else has been filled in.
  const sites = state.sites || [];
  if (sites.length !== 1 || sites[0] !== "Core") return true;
  const sections = state.sections || {};
  if (Object.values(sections).some(rows => Array.isArray(rows) && rows.length > 0)) return true;
  const siteDetails = state.siteDetails || {};
  const today = todayIso();
  for (const site of Object.keys(siteDetails)) {
    const d = siteDetails[site] || {};
    if (d.cdVersionRaw || d.productVersion || d.fxVersion) return true;
    // The date field is defaulted to today automatically (see
    // buildSiteDetailCards), so only a date that's been deliberately
    // changed away from today counts as meaningful -- otherwise every
    // single fresh session would trivially "pass" this check via the date
    // alone, defeating the whole point of it.
    if (d.releaseDateIso && d.releaseDateIso !== today) return true;
    if (d.releaseType && d.releaseType !== "Full Release") return true;
    if (d.hotfix && d.hotfix !== "No") return true;
    if (site === CROSS_SITE_SITE && d.crossSite) return true;
    if (d.pasteText && d.pasteText.trim() && d.pasteText.trim() !== pasteDetailsPlaceholderText()) return true;
    if (d.rrp && Object.values(d.rrp).some(v => v === "Yes")) return true;
  }
  if ((state.migrationText || "").trim()) return true;
  if ((state.e2eText || "").trim()) return true;
  if ((state.appSettingsText || "").trim()) return true;
  if ((state.webConfigText || "").trim()) return true;
  if (Array.isArray(state.pasteGridRows) && state.pasteGridRows.some(row => Array.isArray(row) && row.some(cell => (cell || "").trim()))) return true;
  return false;
}

// Clicking into an empty "paste release details" box auto-inserts its own
// placeholder text as real, editable content (see the focus handler in
// buildSiteDetailCards) -- without this, that auto-inserted template text
// would itself count as "the user entered something," defeating the whole
// point of this check. All 3 site cards share the same placeholder text, so
// any one of them is representative.
function pasteDetailsPlaceholderText() {
  const el = document.querySelector("[data-paste-details]");
  return el ? el.placeholder.replace(/\r/g, "").trim() : "";
}

// ---- Drafts: every tab keeps its own autosave; the last few are kept ----
// One shared slot meant the tab that typed last wiped every other tab's work.
// Now each tab writes only its own entry. When a page opens, its tab's old entry
// is set aside as a "held" draft before anything can overwrite it, and the
// Restore banner offers held and other-tab drafts. Nothing is deleted unless the
// person presses Discard on that very draft.
const DRAFTS_KEY = "frng_drafts_v2";
const MAX_DRAFTS = 20;
// One id per page load (not per tab): a duplicated tab or a refresh can never share an id
// with another live page, so one page can never overwrite another page's draft.
const TAB_ID = "p" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const restoredHere = new Set(); // drafts already brought back on this page: not offered again

function loadDrafts() {
  try {
    const a = JSON.parse(Store.get(DRAFTS_KEY) || "[]");
    return Array.isArray(a) ? a.filter(d => d && typeof d.id === "string" && typeof d.s === "string") : [];
  } catch (e) { return []; }
}
function writeDrafts(list) {
  list = list.slice().sort((x, y) => (y.t || 0) - (x.t || 0));
  const seenS = {};
  list = list.filter(d => { if (seenS[d.s]) return false; seenS[d.s] = true; return true; }).slice(0, MAX_DRAFTS); // same content kept once
  if (Store.set(DRAFTS_KEY, JSON.stringify(list))) return true;
  Store.forget(DRAFTS_KEY); // never keep a private in-memory list that hides other tabs' drafts
  // Storage is full. Only drafts older than a week may go; anything newer is kept.
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const trimmed = list.filter(d => d.id === TAB_ID || !(d.t < weekAgo));
  if (trimmed.length < list.length && Store.set(DRAFTS_KEY, JSON.stringify(trimmed))) return true;
  Store.forget(DRAFTS_KEY);
  return false;
}
function removeDraft(id) { writeDrafts(loadDrafts().filter(d => d.id !== id)); }

function setAutosaveWarning(bad) {
  let el = document.getElementById("autosaveWarn");
  if (!bad) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement("div"); el.id = "autosaveWarn"; el.className = "autosave-warn"; el.setAttribute("role", "alert");
    el.textContent = "Autosave cannot save: browser storage is full. Use Save draft in the Draft box to keep your work.";
    document.body.appendChild(el);
  }
}

function autosaveDraft() {
  // A person who only joined a shared grid keeps no draft of it in this browser.
  if (document.body.classList.contains("room-guest")) return;
  try {
    const state = serializeFormState();
    // Do not replace a real draft with a momentarily-trivial state
    // (e.g. right after clearing tickets, before anything new is entered).
    if (!isFormStateMeaningful(state)) return;
    const list = loadDrafts().filter(d => d.id !== TAB_ID);
    list.push({ id: TAB_ID, t: Date.now(), s: JSON.stringify(state) });
    setAutosaveWarning(!writeDrafts(list));
  } catch (e) { /* non-fatal */ }
}
function removeOwnDraft() { removeDraft(TAB_ID); }

// Save what is on the page the moment it is hidden, closed or refreshed.
function flushDraft() { try { autosaveDraft(); } catch (e) {} }
window.addEventListener("pagehide", flushDraft);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushDraft(); });

function draftIsMeaningful(d) {
  try { return isFormStateMeaningful(JSON.parse(d.s)); } catch (e) { return false; }
}
// Runs once when the page opens. Returns true when there is a draft to offer.
function prepareDrafts() {
  let list = loadDrafts();
  const legacy = Store.get(AUTOSAVE_KEY); // the old single-slot autosave
  if (legacy) list.push({ id: "legacy-" + Date.now().toString(36), t: Date.now() - 1, s: legacy });
  list = list.filter(draftIsMeaningful);
  // This tab's own entry (a refresh) is set aside so new work cannot overwrite it.
  list = list.map(d => {
    if (d.id !== TAB_ID) return d;
    return { id: "held-" + TAB_ID + "-" + (d.t || 0), t: d.t || Date.now(), s: d.s };
  });
  const seen = {};
  list = list.filter(d => { if (seen[d.s]) return false; seen[d.s] = true; return true; }); // same content once
  // The old slot goes only once its draft is really stored in the new list.
  if (writeDrafts(list) && legacy && loadDrafts().some(d => d.s === legacy)) Store.remove(AUTOSAVE_KEY);
  return list.length > 0;
}

function showUndoableRestore(stateObj) {
  const before = serializeFormState();
  if (isFormStateMeaningful(before)) {
    // The work being replaced stays in the draft list too, so it is not only in the 10 s undo toast.
    const pid = "prev-" + Date.now().toString(36);
    restoredHere.add(pid);
    writeDrafts(loadDrafts().concat([{ id: pid, t: Date.now(), s: JSON.stringify(before) }]));
  }
  restoreFormState(stateObj);
  autosaveDraft();
  if (isFormStateMeaningful(before)) showUndoToast("Draft restored.", before);
}

function showRestoreBanner() {
  const banner = document.getElementById("draftBanner");
  const offers = () => loadDrafts().filter(d => d.id !== TAB_ID && !restoredHere.has(d.id) && draftIsMeaningful(d));
  let idx = 0;
  const paint = () => {
    const list = offers();
    if (!list.length) { banner.classList.add("hidden"); return; }
    if (idx >= list.length) idx = 0;
    banner.classList.remove("hidden");
    const when = list[idx].t && !/^legacy-/.test(list[idx].id) ? new Date(list[idx].t).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
    banner.querySelector("[data-msg]").textContent = "We found an autosaved draft" + (when ? " from " + when : "") + (list.length > 1 ? " (" + (idx + 1) + " of " + list.length + ")" : "") + ".";
    const nx = banner.querySelector("[data-next]");
    if (nx) nx.classList.toggle("hidden", list.length < 2);
  };
  banner.querySelector("[data-restore]").onclick = () => {
    const list = offers(), d = list[idx];
    if (!d) { paint(); return; }
    if (window.frngRoomActive && !confirm("A shared sheet is open. Restoring the saved draft replaces the grid for everyone in it. Continue?")) return;
    try {
      restoredHere.add(d.id);
      showUndoableRestore(JSON.parse(d.s));
      paint();
    } catch (e) {
      alert("Couldn't restore that draft.");
    }
  };
  banner.querySelector("[data-discard]").onclick = () => {
    const d = offers()[idx];
    if (d) removeDraft(d.id);
    paint();
  };
  const nx = banner.querySelector("[data-next]");
  if (nx) nx.onclick = () => { idx++; paint(); };
  paint();
}

let undoToastTimer = null;

// Reusable undo mechanism for destructive actions (Reset all, Clear parsed
// tickets): capture a full form-state snapshot right before the action, show
// a brief toast offering to restore it, and auto-dismiss after 10 seconds --
// standard "message sent, Undo" pattern. The snapshot is simply the same
// serializeFormState()/restoreFormState() pair the draft save/load and
// autosave features already use, so restoring is guaranteed to put
// everything back exactly as it was, not just the specific fields the
// triggering action happened to touch.
function showUndoToast(message, snapshotState) {
  clearTimeout(undoToastTimer);
  const toast = document.getElementById("undoToast");
  document.getElementById("undoToastMessage").textContent = message;
  toast.classList.remove("hidden");
  const btn = document.getElementById("undoToastBtn");
  btn.onclick = () => {
    restoreFormState(snapshotState);
    autosaveDraft();
    toast.classList.add("hidden");
    clearTimeout(undoToastTimer);
  };
  undoToastTimer = setTimeout(() => toast.classList.add("hidden"), 10000);
}

function getSelectedSites() {
  return Array.from(document.querySelectorAll('input[name="site"]:checked')).map(cb => cb.value);
}

// ---------- Template selection (bundled default / session upload / remembered custom) ----------

// Close the header's template menu after a choice or a click elsewhere.
document.addEventListener("click", (e) => {
  const menu = document.getElementById("templateMenu");
  if (menu.open && (!menu.contains(e.target) || e.target.closest(".menu-item"))) menu.open = false;
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") document.getElementById("templateMenu").open = false;
});

function arrayBufferToBase64(buf) {
  let binary = "";
  const bytes = new Uint8Array(buf);
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function setTemplateStatus(html) {
  document.getElementById("templateStatus").innerHTML = html;
}

function renderBundledTemplateStatus() {
  setTemplateStatus(`<span class="dot dot-ok"></span><span>Using bundled template</span>`);
  document.getElementById("forgetTemplateBtn").classList.add("hidden");
}

function renderCustomTemplateStatus(name, remembered) {
  const rememberedNote = remembered ? " (remembered in this browser)" : "";
  setTemplateStatus(`<span class="dot dot-ok"></span><span>Using: ${escapeHtml(name)}${rememberedNote}</span>`);
  document.getElementById("forgetTemplateBtn").classList.remove("hidden");
}

function loadRememberedTemplateIfAny() {
  document.getElementById("forgetTemplateBtn").addEventListener("click", () => {
    uploadedTemplateBuffer = null;
    Store.remove(CUSTOM_TEMPLATE_KEY);
    Store.remove(CUSTOM_TEMPLATE_NAME_KEY);
    renderBundledTemplateStatus();
  });

  const b64 = Store.get(CUSTOM_TEMPLATE_KEY);
  const name = Store.get(CUSTOM_TEMPLATE_NAME_KEY);
  if (b64) {
    try {
      uploadedTemplateBuffer = base64ToArrayBuffer(b64);
      renderCustomTemplateStatus(name || "custom template.docx", true);
      return;
    } catch (e) { /* fall through to bundled */ }
  }
  renderBundledTemplateStatus();
}

async function onTemplateFileSelected(e) {
  const file = e.target.files[0];
  if (!file) return;
  uploadedTemplateBuffer = await file.arrayBuffer();

  let remember = confirm(`Remember "${file.name}" as your default template in this browser?\n\nOK = remember it here (used automatically next time you open this app on this device).\nCancel = use it for this session only.`);
  if (remember) {
    try {
      const okT = Store.set(CUSTOM_TEMPLATE_KEY, arrayBufferToBase64(uploadedTemplateBuffer));
      Store.set(CUSTOM_TEMPLATE_NAME_KEY, file.name);
      if (!okT) { remember = false; alert("The template is too big to remember in this browser, so it is used for this session only."); }
    } catch (err) {
      console.warn("Could not remember template (storage limit?)", err);
    }
  }
  renderCustomTemplateStatus(file.name, remember);
}

// Lets someone grab the app's own default Release Notes template as a
// starting point for a custom one -- edit it in Word, then use "Use a
// different template" to upload the result. Always fetches the true
// bundled template directly (bypassing uploadedTemplateBuffer even if a
// custom one is currently active), since the whole point is a known-good
// baseline to build from, not whatever happens to be in use right now.
async function onDownloadBundledTemplate() {
  const btn = document.getElementById("downloadTemplateBtn");
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Downloading…";
  try {
    const resp = await fetch(TEMPLATE_URL);
    if (!resp.ok) throw new Error(`Could not load the bundled template (HTTP ${resp.status}).`);
    const buffer = await resp.arrayBuffer();
    const blob = new Blob([buffer], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    saveAs(blob, "FOCUS_Release_Notes_Bundled_Template.docx");
  } catch (err) {
    console.error(err);
    alert(err.message || "Couldn't download the bundled template. Try refreshing the page and trying again.");
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

// ---------- Per-site release detail cards ----------

function siteSlug(site) { return site.replace(/\s+/g, "-"); }

function buildSiteDetailCards() {
  const container = document.getElementById("siteDetailCards");
  const tpl = document.getElementById("site-detail-tpl");
  container.innerHTML = "";
  SITES.forEach(site => {
    const node = tpl.content.cloneNode(true);
    const card = node.querySelector("[data-site-card]");
    card.dataset.site = site;
    card.querySelector("[data-site-title]").textContent = `${site} — Release Details`;
    // Cross-Site (Core) only exists in the Partner Portal release notes.
    if (site !== CROSS_SITE_SITE) card.querySelector("[data-cross-site-field]").classList.add("hidden");

    // Default to today's date rather than leaving the field blank -- most
    // releases go out same-day, so this saves a click for the common case.
    // Setting .value directly (not simulating user input) doesn't fire any
    // change/input events, so it can't trigger an autosave that would
    // clobber a real prior session's saved date; restoreFormState() (draft
    // load or "Restore" on the autosave banner) always runs after this and
    // unconditionally overwrites it with whatever was actually saved,
    // including deliberately blank, so a real saved value always wins.
    card.querySelector('[data-field="releaseDate"]').value = ""; // the person picks the date

    const rrpGrid = card.querySelector("[data-rrp-grid]");
    RRP_PACKAGES.forEach(pkg => {
      const div = document.createElement("div");
      div.className = "rrp-toggle";
      div.innerHTML = `
        <span class="rrp-toggle-label">${pkg.label}</span>
        <label class="switch">
          <input type="checkbox" data-rrp="${pkg.key}">
          <span class="switch-slider"></span>
        </label>
      `;
      rrpGrid.appendChild(div);
    });

    card.querySelector('[data-field="releaseDate"]').addEventListener("change", (e) => {
      const value = e.target.value;
      if (!value) return;
      SITES.forEach(otherSite => {
        if (otherSite === site) return;
        const otherCard = document.querySelector(`[data-site-card][data-site="${otherSite}"]`);
        if (!otherCard) return;
        const otherInput = otherCard.querySelector('[data-field="releaseDate"]');
        if (otherInput && !otherInput.value) {
          otherInput.value = value;
          markAutoFilled(otherInput.closest(".field"), otherInput);
        }
      });
    });

    card.querySelector("[data-parse-details]").addEventListener("click", () => {
      const textarea = card.querySelector("[data-paste-details]");
      const statusEl = card.querySelector("[data-parse-status]");
      const parsed = parseReleaseParagraph(textarea.value);
      applyParsedReleaseDetails(card, parsed);
      const filled = Object.keys(parsed).filter(k => k !== "rrp").length + (parsed.rrp ? Object.keys(parsed.rrp).length : 0);
      statusEl.className = "status-msg ok";
      statusEl.textContent = filled > 0 ? `Filled ${filled} field(s) — please review.` : "Couldn't recognize any fields — fill in manually.";
    });

    // Clicking into an empty box drops in real, editable template text (not
    // just inert placeholder ghost text) so the user can edit the actual
    // values in place rather than typing the whole block from scratch.
    const pasteDetailsTextarea = card.querySelector("[data-paste-details]");
    pasteDetailsTextarea.addEventListener("focus", () => {
      if (pasteDetailsTextarea.value.trim() !== "") return;
      pasteDetailsTextarea.value = pasteDetailsTextarea.placeholder.replace(/\r/g, "");
      pasteDetailsTextarea.dispatchEvent(new Event("input", { bubbles: true }));
      // Select the just-inserted template text so the next paste or keystroke
      // replaces it outright, rather than inserting at whatever cursor
      // position the browser happens to leave after a programmatic value
      // change (which can otherwise silently merge pasted real data with
      // the template's literal placeholder text into one garbled blob).
      pasteDetailsTextarea.select();
    });

    container.appendChild(node);
  });
}

function applyParsedReleaseDetails(card, parsed) {
  const setAndMark = (fieldName, value) => {
    const input = card.querySelector(`[data-field="${fieldName}"]`);
    if (!input || value === undefined) return;
    input.value = value;
    markAutoFilled(input.closest(".field"), input);
  };
  setAndMark("cdVersion", parsed.cdVersion);
  setAndMark("productVersion", parsed.productVersion);
  setAndMark("fxVersion", parsed.fxVersion);
  // The release date is never read from the pasted note: the person picks it.
  setAndMark("releaseType", parsed.releaseType);
  setAndMark("hotfix", parsed.hotfix);
  if (parsed.rrp) {
    Object.keys(parsed.rrp).forEach(pkgKey => {
      const sel = card.querySelector(`[data-rrp="${pkgKey}"]`);
      if (sel) {
        sel.checked = parsed.rrp[pkgKey] === "Yes";
        markAutoFilled(sel.closest(".rrp-toggle"), sel);
      }
    });
  }
}

// One tab per ticked site; only the active site's details show, so the page stays short.
let activeSiteTab = "Core";

function siteIsComplete(site) {
  const card = document.querySelector(`[data-site-card][data-site="${site}"]`);
  if (!card) return false;
  const filled = (f) => { const el = card.querySelector(`[data-field="${f}"]`); return !!(el && el.value.trim()); };
  const base = ["cdVersion", "productVersion", "fxVersion", "releaseDate"].every(filled);
  return base && (site !== CROSS_SITE_SITE || filled("crossSite"));
}

function refreshSiteTabDots() {
  document.querySelectorAll("#siteTabs [data-tab-site]").forEach(btn => {
    const ok = siteIsComplete(btn.dataset.tabSite);
    btn.querySelector(".tab-dot").className = "tab-dot " + (ok ? "is-ok" : "is-missing");
    btn.title = ok ? "All required details filled" : "Some required details are missing";
  });
}

function setActiveSiteTab(site) {
  activeSiteTab = site;
  updateSiteDetailVisibility();
}

function updateSiteDetailVisibility() {
  const selectedList = getSelectedSites();
  const selected = new Set(selectedList);
  if (!selected.has(activeSiteTab)) activeSiteTab = selectedList[0] || "Core";
  document.querySelectorAll("[data-site-card]").forEach(card => {
    card.classList.toggle("hidden", !(selected.has(card.dataset.site) && card.dataset.site === activeSiteTab));
  });
  const tabs = document.getElementById("siteTabs");
  if (!tabs) return;
  tabs.innerHTML = "";
  selectedList.forEach(site => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "site-tab" + (site === activeSiteTab ? " is-active" : "");
    btn.dataset.tabSite = site;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", site === activeSiteTab ? "true" : "false");
    btn.innerHTML = '<span class="tab-dot"></span><span class="tab-name"></span>';
    btn.querySelector(".tab-name").textContent = site;
    btn.addEventListener("click", () => setActiveSiteTab(site));
    tabs.appendChild(btn);
  });
  tabs.classList.toggle("hidden", selectedList.length < 2);
  refreshSiteTabDots();
}

// One paste for everything: "Release 1 : Core ... Release 2 : PP ..." fills every site.
// A note without "Release N" headers fills the first ticked site, like the old per-site box.
function onParseAllNote() {
  const text = document.getElementById("pasteAllNote").value;
  const statusEl = document.getElementById("parseAllStatus");
  let byName = parseMultiRelease(text);
  let found = Object.keys(byName);
  if (found.length) {
    document.querySelectorAll('input[name="site"]').forEach(cb => { cb.checked = found.includes(cb.value); });
  } else {
    const single = parseReleaseParagraph(text);
    if (!Object.keys(single).length) {
      statusEl.className = "status-msg error";
      statusEl.textContent = "Couldn't recognise any release details. Check the note and try again.";
      return;
    }
    const target = getSelectedSites()[0] || "Core";
    byName = { [target]: single };
    found = [target];
  }
  Object.keys(SECTION_CONFIG).forEach(refreshSiteTagsForSection);
  found.forEach(site => {
    const card = document.querySelector(`[data-site-card][data-site="${site}"]`);
    if (card) applyParsedReleaseDetails(card, byName[site]);
  });
  activeSiteTab = found[0];
  updateSiteDetailVisibility();
  const missing = found.filter(s => !siteIsComplete(s));
  statusEl.className = "status-msg " + (missing.length ? "" : "ok");
  statusEl.textContent = "Filled " + found.join(", ") + "." +
    (missing.length ? " Still needs a look: " + missing.join(", ") + " (amber tab)." : " Please review.");
}

function getSiteFormValues(site) {
  const card = document.querySelector(`[data-site-card][data-site="${site}"]`);
  const val = (f) => card.querySelector(`[data-field="${f}"]`).value.trim();
  const rrp = {};
  RRP_PACKAGES.forEach(pkg => {
    const sel = card.querySelector(`[data-rrp="${pkg.key}"]`);
    rrp[pkg.key] = sel && sel.checked ? "Yes" : "No";
  });
  return {
    cdVersionRaw: val("cdVersion"),
    productVersion: val("productVersion"),
    fxVersion: val("fxVersion"),
    releaseDateIso: val("releaseDate"),
    releaseType: val("releaseType"),
    hotfix: val("hotfix"),
    crossSite: val("crossSite"),
    rrp,
  };
}

// ---------- Ticket rows (manual add + paste import) ----------

const SECTION_EMPTY_FALLBACK = {
  bizconfig: "No RBS Impact",
  req: "NA",
  tasks: "NA",
  cdd: "NA",
};

// Collapse state per section follows the person's last explicit choice
// (data-user-pref: "expanded" | "collapsed") once they've made one; before
// that, it defaults to collapsed-when-empty / expanded-when-it-has-tickets.
function applySectionCollapse(section, hasContent, emptyText, contentText, badgeText) {
  const summaryEl = section.querySelector(".section-collapsed-summary");
  if (summaryEl) summaryEl.textContent = hasContent ? contentText : emptyText;
  // Folded by default: the badge in the heading carries the count, and the
  // user opens a section only when they want to look at or edit it.
  const shouldCollapse = section.dataset.userPref !== "expanded";
  let badge = section.querySelector(".sec-badge");
  if (!badge) {
    const h2 = section.querySelector(".section-head h2");
    if (h2) { badge = document.createElement("span"); badge.className = "sec-badge"; h2.appendChild(badge); }
  }
  if (badge) { badge.textContent = badgeText; badge.classList.toggle("is-filled", hasContent); }
  section.classList.toggle("collapsed", shouldCollapse);
  const labelEl = section.querySelector(".toggle-label");
  if (labelEl) labelEl.textContent = shouldCollapse ? "Show" : "Hide";
}

function updateSectionCollapseState(sectionKey) {
  const section = document.querySelector(`.collapsible-section[data-section="${sectionKey}"]`);
  if (!section) return;
  const count = document.getElementById(`${sectionKey}-rows`).children.length;
  applySectionCollapse(
    section,
    count > 0,
    `Empty → automatically reads "${SECTION_EMPTY_FALLBACK[sectionKey]}". Click to expand and add one manually.`,
    `${count} ticket${count === 1 ? "" : "s"} added — click to expand/collapse.`,
    count > 0 ? `${count} ticket${count === 1 ? "" : "s"}` : "empty"
  );
}

// Migration/E2E and Technical Configuration aren't ticket-row sections --
// they're just a couple of textareas each, almost always left as "NA". They
// use the same collapse mechanics, just judged by textarea content instead
// of a row count.
const SIMPLE_SECTION_FIELDS = {
  migration: ["migrationText", "e2eText"],
  techconfig: ["appSettingsText", "webConfigText"],
};

function simpleSectionHasContent(sectionKey) {
  return SIMPLE_SECTION_FIELDS[sectionKey].some(id => {
    const v = (document.getElementById(id).value || "").trim();
    return v !== "" && v.toUpperCase() !== "NA";
  });
}

function updateSimpleSectionCollapseState(sectionKey) {
  const section = document.querySelector(`.collapsible-section[data-section="${sectionKey}"]`);
  if (!section) return;
  applySectionCollapse(
    section,
    simpleSectionHasContent(sectionKey),
    `Nothing filled in — usually left as "NA". Click to expand and fill in details.`,
    `Filled in — click to expand/collapse.`,
    simpleSectionHasContent(sectionKey) ? "filled" : "NA"
  );
}

function updateAllSectionCollapseStates() {
  Object.keys(SECTION_CONFIG).forEach(updateSectionCollapseState);
  Object.keys(SIMPLE_SECTION_FIELDS).forEach(updateSimpleSectionCollapseState);
}

function expandSectionOf(el) {
  const sec = el && el.closest(".collapsible-section");
  if (sec && sec.classList.contains("collapsed")) {
    sec.dataset.userPref = "expanded";
    updateSectionCollapseState(sec.dataset.section);
  }
}

function toggleSectionCollapse(sectionKey) {
  const section = document.querySelector(`.collapsible-section[data-section="${sectionKey}"]`);
  if (!section) return;
  const currentlyCollapsed = section.classList.contains("collapsed");
  section.dataset.userPref = currentlyCollapsed ? "expanded" : "collapsed";
  if (SIMPLE_SECTION_FIELDS[sectionKey]) updateSimpleSectionCollapseState(sectionKey);
  else updateSectionCollapseState(sectionKey);
}

function addRow(sectionKey) {
  const tpl = document.getElementById(`row-tpl-${sectionKey}`);
  const container = document.getElementById(`${sectionKey}-rows`);
  const node = tpl.content.cloneNode(true);
  container.appendChild(node);
  const rowEl = container.lastElementChild;
  refreshSiteTagsForSection(sectionKey, rowEl);
  wireMoveSelect(rowEl, sectionKey);
  return rowEl;
}

function wireMoveSelect(rowEl, sectionKey) {
  const moveSelect = rowEl.querySelector("[data-move]");
  if (!moveSelect) return;
  moveSelect.innerHTML = '<option value="">Move to…</option>';
  Object.keys(SECTION_CONFIG).filter(k => k !== sectionKey).forEach(k => {
    const opt = document.createElement("option");
    opt.value = k;
    opt.textContent = SECTION_LABELS[k];
    moveSelect.appendChild(opt);
  });
  moveSelect.addEventListener("change", () => {
    if (!moveSelect.value) return;
    moveTicketRow(rowEl, sectionKey, moveSelect.value);
  });
}

function moveTicketRow(rowEl, fromKey, toKey) {
  const fromCfg = SECTION_CONFIG[fromKey];
  const record = {};
  fromCfg.rowFields.forEach(f => {
    const input = rowEl.querySelector(`[data-field="${f}"]`);
    if (input) record[f] = input.value;
  });
  // TSR_EXTRA_FIELDS (issueType, test-case counts, comments) exist
  // identically on every section's row template regardless of which
  // section-specific rowFields it has -- these were being silently
  // dropped on move since only fromCfg.rowFields was copied above.
  TSR_EXTRA_FIELDS.forEach(f => {
    const input = rowEl.querySelector(`[data-field="${f}"]`);
    if (input) record[f] = input.value;
  });
  record.sites = Array.from(rowEl.querySelectorAll("[data-site-tags] input:checked")).map(i => i.value);
  if (rowEl.dataset.parsedSites) {
    try { record.parsedSites = JSON.parse(rowEl.dataset.parsedSites); } catch (e) { /* ignore malformed */ }
  }
  const gridRec = rowEl.dataset.gridRec;
  rowEl.remove();
  const movedEl = addRowWithData(toKey, record, false);
  if (gridRec) movedEl.dataset.gridRec = gridRec;
  sortAllSectionsByPriority();
  updateAllSectionCollapseStates();
  renderSummary();
  validateForm();
  renderTsrTotalsPreview();
  autosaveDraft();
  return movedEl;
}

// onlyRow: refresh just that row (used when one row is added, so adding
// many rows does not rebuild every earlier row each time).
let batchSites = null; // site list reused while many rows are added in one go
function refreshSiteTagsForSection(sectionKey, onlyRow) {
  const sites = batchSites || getSelectedSites();
  const container = document.getElementById(`${sectionKey}-rows`);
  if (!container) return;
  const rowsToRefresh = onlyRow instanceof Element ? [onlyRow] : container.querySelectorAll(".ticket-row");
  rowsToRefresh.forEach(row => {
    const tagsDiv = row.querySelector("[data-site-tags]");
    const existing = {};
    tagsDiv.querySelectorAll("input").forEach(inp => { existing[inp.value] = inp.checked; });
    let parsedSites = [];
    if (row.dataset.parsedSites) {
      try { parsedSites = JSON.parse(row.dataset.parsedSites); } catch (e) { /* ignore malformed */ }
    }
    tagsDiv.innerHTML = "";
    sites.forEach(site => {
      const label = document.createElement("label");
      label.className = "site-tag";
      // Preserve this row's current checked state if the checkbox already
      // existed. Otherwise -- most commonly, a site that's just been newly
      // enabled at the top level, so this row has never had a checkbox for
      // it before -- fall back to whether the original paste mentioned this
      // site at all (parsedSites), rather than only the "just one site
      // selected" heuristic. Without this, enabling a new site after tickets
      // were already parsed silently drops that site from every row that
      // originally mentioned it, even though the data was never lost --
      // it was sitting in parsedSites the whole time.
      let checked;
      if (existing.hasOwnProperty(site)) checked = existing[site];
      else if (parsedSites.includes(site)) checked = true;
      else checked = sites.length === 1;
      label.innerHTML = `<input type="checkbox" value="${escapeHtml(site)}" ${checked ? "checked" : ""}><span>${escapeHtml(site)}</span>`;
      tagsDiv.appendChild(label);
    });
    row.querySelector(".row-remove").onclick = () => row.remove();
  });
}

function setRowSites(rowEl, sites) {
  const wanted = new Set(sites);
  rowEl.querySelectorAll("[data-site-tags] input").forEach(inp => {
    inp.checked = wanted.size === 0 ? inp.checked : wanted.has(inp.value);
  });
}

function addRowWithData(sectionKey, record, mark = true) {
  const rowEl = addRow(sectionKey);
  const cfg = SECTION_CONFIG[sectionKey];
  cfg.rowFields.forEach(f => {
    const input = rowEl.querySelector(`[data-field="${f}"]`);
    if (!input) return;
    let value = record[f] !== undefined ? record[f] : "";
    if (input.tagName === "SELECT") {
      const opt = Array.from(input.options).find(o => o.value.toLowerCase() === String(value).toLowerCase());
      if (opt) input.value = opt.value;
    } else {
      input.value = value;
    }
    if (mark) markAutoFilled(input.closest(".field"), input);
  });
  TSR_EXTRA_FIELDS.forEach(f => {
    const input = rowEl.querySelector(`[data-field="${f}"]`);
    if (!input) return;
    let value = record[f] !== undefined && record[f] !== "" ? record[f] : "";
    if (f === "issueType" && !value) value = record.issueType || SECTION_DEFAULT_ISSUE_TYPE[sectionKey] || "";
    input.value = value;
  });
  if (record.sites && record.sites.length) setRowSites(rowEl, record.sites);
  // Remember everything the source data mentioned about sites, even sites
  // that aren't among the release's currently-selected top-level sites (those
  // never get a checkbox rendered at all -- see refreshSiteTagsForSection --
  // so without this the information would just silently disappear).
  // validateForm() uses this to flag rows that mention an unselected site.
  const fullSites = record.parsedSites !== undefined ? record.parsedSites : record.sites;
  if (fullSites) rowEl.dataset.parsedSites = JSON.stringify(fullSites);
  if (record.gridRec) rowEl.dataset.gridRec = record.gridRec;
  if (mark) rowEl.classList.add("auto-filled-row");
  return rowEl;
}

function collectAllExistingKeys() {
  const keys = new Set();
  Object.keys(SECTION_CONFIG).forEach(sec => {
    document.querySelectorAll(`#${sec}-rows [data-field="key"]`).forEach(inp => {
      const v = inp.value.trim().toUpperCase();
      if (v) keys.add(v);
    });
    // a ticket without a key is matched on section + summary (same id Parse uses)
    document.querySelectorAll(`#${sec}-rows .ticket-row`).forEach(rowEl => {
      const k = rowEl.querySelector('[data-field="key"]'), sm = rowEl.querySelector('[data-field="summary"]');
      if (k && !k.value.trim() && sm && sm.value.trim()) keys.add("|" + sec + "|" + sm.value.trim().toLowerCase());
    });
  });
  return keys;
}

function findExistingRowByKey(normKey) {
  for (const sec of Object.keys(SECTION_CONFIG)) {
    const rows = document.querySelectorAll(`#${sec}-rows .ticket-row`);
    for (const rowEl of rows) {
      const input = rowEl.querySelector('[data-field="key"]');
      if (input && input.value.trim().toUpperCase() === normKey) return rowEl;
    }
  }
  return null;
}

// Grid rows whose ticket key is not in any section yet (so Generate would miss them).
function countUnparsedGridTickets() {
  try {
    if (!gridHasContent()) return 0;
    const existing = collectAllExistingKeys();
    const seen = new Set();
    let n = 0;
    parseTicketPaste(getGridText()).forEach(rec => {
      // A ticket with no key is told apart by section + summary, as Parse does.
      const key = (rec.key || "").trim().toUpperCase() || ("|" + rec.section + "|" + String(rec.summary || "").trim().toLowerCase());
      if (key === "|" + rec.section + "|") return;
      if (existing.has(key) || seen.has(key)) return;
      seen.add(key);
      n++;
    });
    return n;
  } catch (e) { return 0; }
}

// What the grid said about a ticket the last time it was parsed. Re-parse only
// changes a field when the grid value is different from this, so edits made
// directly in the sections (a moved ticket, a changed priority) are not undone.
function gridRecSnapshot(rec) {
  return {
    section: rec.section, summary: rec.summary || "", type: rec.type || "",
    priority: rec.priorityGiven ? rec.priority : "", datafix: rec.datafixGiven ? rec.datafix : "",
    sites: (rec.sites || []).slice().sort()
  };
}

function setRowFieldValue(rowEl, field, value) {
  const input = rowEl.querySelector(`[data-field="${field}"]`);
  if (!input) return false;
  let v = value;
  if (input.tagName === "SELECT") {
    const opt = Array.from(input.options).find(o => o.value.toLowerCase() === String(v).toLowerCase());
    if (!opt || input.value === opt.value) return false;
    input.value = opt.value;
    return true;
  }
  if (input.value === v) return false;
  input.value = v;
  return true;
}

// Re-parse: bring an existing ticket row in line with what the grid now says.
function updateExistingRowFromRecord(rowEl, rec) {
  const changed = [];
  let prev = null;
  try { prev = rowEl.dataset.gridRec ? JSON.parse(rowEl.dataset.gridRec) : null; } catch (e) { prev = null; }
  const now = gridRecSnapshot(rec);
  const differs = (f) => {
    if (f === "sites") return now.sites.length > 0 && JSON.stringify(now.sites) !== JSON.stringify(prev ? prev.sites : null);
    if (now[f] === "" || now[f] === undefined) return false; // blank grid cell: leave the row as it is
    return !prev || now[f] !== prev[f];
  };
  const sectionNow = (rowEl.closest("[id$='-rows']") || {}).id ? rowEl.closest("[id$='-rows']").id.replace(/-rows$/, "") : rec.section;
  if (differs("section") && rec.section !== sectionNow) {
    rowEl = moveTicketRow(rowEl, sectionNow, rec.section);
    changed.push("section");
  }
  if (differs("summary") && setRowFieldValue(rowEl, "summary", rec.summary)) changed.push("summary");
  if (differs("priority") && setRowFieldValue(rowEl, "priority", rec.priority)) changed.push("priority");
  if (differs("type") && setRowFieldValue(rowEl, "type", rec.type)) changed.push("type");
  if (differs("datafix") && setRowFieldValue(rowEl, "datafix", rec.datafix)) changed.push("datafix");
  if (differs("sites")) {
    const before = Array.from(rowEl.querySelectorAll("[data-site-tags] input:checked")).map(i => i.value).sort().join("|");
    setRowSites(rowEl, rec.sites);
    rowEl.dataset.parsedSites = JSON.stringify(rec.sites);
    const after = Array.from(rowEl.querySelectorAll("[data-site-tags] input:checked")).map(i => i.value).sort().join("|");
    if (before !== after) changed.push("sites");
  }
  rowEl.dataset.gridRec = JSON.stringify(now);
  return { rowEl, changed };
}

function onParseTickets() {
  const statusEl = document.getElementById("pasteStatus");
  if (!gridHasContent()) {
    statusEl.className = "status-msg error";
    statusEl.textContent = "Fill in some rows in the grid above first.";
    return;
  }
  const text = getGridText();
  let records;
  try {
    records = parseTicketPaste(text);
  } catch (err) {
    console.error(err);
    statusEl.className = "status-msg error";
    statusEl.textContent = "Couldn't parse that — check the grid contents and try again.";
    return;
  }
  if (records.length === 0) {
    statusEl.className = "status-msg error";
    statusEl.textContent = "No recognizable ticket rows found in the grid.";
    return;
  }
  const existingKeys = collectAllExistingKeys();
  // A ticket without a key is matched on section + summary, so Parse twice never doubles it.
  const keylessId = (section, summary) => "|" + section + "|" + String(summary || "").trim().toLowerCase();
  Object.keys(SECTION_CONFIG).forEach(sec => {
    document.querySelectorAll(`#${sec}-rows .ticket-row`).forEach(rowEl => {
      const k = rowEl.querySelector('[data-field="key"]');
      const sm = rowEl.querySelector('[data-field="summary"]');
      if (k && !k.value.trim() && sm && sm.value.trim()) existingKeys.add(keylessId(sec, sm.value));
    });
  });
  const seenInBatch = new Set();
  const skipped = [];
  const updatedKeys = [];
  let backfilled = 0;
  const counts = { bizconfig: 0, req: 0, tasks: 0, cdd: 0 };
  batchSites = getSelectedSites();
  try {
  records.forEach(rec => {
    const keyTrim = (rec.key || "").trim().toUpperCase();
    const normKey = keyTrim || keylessId(rec.section, rec.summary);
    if (normKey !== "|" + rec.section + "|" && (existingKeys.has(normKey) || seenInBatch.has(normKey))) {
      skipped.push(rec.key || rec.summary);
      const firstTime = !seenInBatch.has(normKey);
      seenInBatch.add(normKey);
      let existingRow = keyTrim ? findExistingRowByKey(keyTrim) : null;
      if (existingRow && firstTime) {
        const res = updateExistingRowFromRecord(existingRow, rec);
        existingRow = res.rowEl;
        if (res.changed.length) updatedKeys.push(rec.key + " (" + res.changed.join(", ") + ")");
      }
      // Test-case data from this paste fills blanks on the existing row.
      if (existingRow) {
        let rowChanged = false;
        TSR_EXTRA_FIELDS.forEach(f => {
          const incoming = rec[f];
          if (incoming === undefined || incoming === "") return;
          const input = existingRow.querySelector(`[data-field="${f}"]`);
          if (input && input.value.trim() === "") { input.value = incoming; rowChanged = true; }
        });
        if (rowChanged) backfilled++;
      }
      return;
    }
    seenInBatch.add(normKey);
    const rowEl = addRowWithData(rec.section, rec);
    rowEl.dataset.gridRec = JSON.stringify(gridRecSnapshot(rec));
    counts[rec.section]++;
  });
  } finally { batchSites = null; }
  const addedTotal = records.length - skipped.length;
  let msg = `Added ${addedTotal} ticket(s): ${counts.bizconfig} Business Config, ${counts.req} Requirements, ${counts.tasks} Tasks, ${counts.cdd} Defects.`;
  if (updatedKeys.length) msg += ` Updated ${updatedKeys.length} existing ticket(s) from the grid: ${updatedKeys.slice(0, 6).join("; ")}${updatedKeys.length > 6 ? "; ..." : ""}.`;
  const untouched = skipped.length - updatedKeys.length;
  if (untouched > 0) msg += ` ${untouched} already up to date.`;
  if (backfilled) msg += ` Test-case fields filled on ${backfilled}.`;
  sortAllSectionsByPriority();
  updateAllSectionCollapseStates();
  validateForm();
  renderTsrTotalsPreview();
  statusEl.className = "status-msg ok";
  statusEl.textContent = msg;
  sortAllSectionsByPriority();
  updateAllSectionCollapseStates();
  validateForm();
  renderTsrTotalsPreview();
}

// ---------- Data collection ----------

function collectRows(sectionKey) {
  const cfg = SECTION_CONFIG[sectionKey];
  const container = document.getElementById(`${sectionKey}-rows`);
  const rows = [];
  container.querySelectorAll(".ticket-row").forEach(rowEl => {
    const data = {};
    cfg.rowFields.forEach(f => {
      const input = rowEl.querySelector(`[data-field="${f}"]`);
      data[f] = input ? input.value.trim() : "";
    });
    TSR_EXTRA_FIELDS.forEach(f => {
      const input = rowEl.querySelector(`[data-field="${f}"]`);
      data[f] = input ? input.value.trim() : "";
    });
    const sites = Array.from(rowEl.querySelectorAll("[data-site-tags] input:checked")).map(i => i.value);
    const parsedSites = rowEl.dataset.parsedSites ? JSON.parse(rowEl.dataset.parsedSites) : sites;
    if (data.key || data.summary) {
      rows.push({ data, sites, parsedSites, gridRec: rowEl.dataset.gridRec || "" });
    }
  });
  return rows;
}

// Local (not UTC) today's date in YYYY-MM-DD, matching what <input type="date">
// expects. Using local date components rather than toISOString() avoids the
// classic off-by-one where UTC has already rolled to the next (or previous)
// day relative to the person's own timezone.
function todayIso() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatDateLong(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const months = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  return `${months[dt.getUTCMonth()]} ${dt.getUTCDate()}, ${dt.getUTCFullYear()}`;
}

function formatDateRev(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const months = ["January","February","March","April","May","June","July","August","September","October","November","December"];
  return `${months[dt.getUTCMonth()]} ${dt.getUTCDate()} - ${dt.getUTCFullYear()}`;
}

// TSR document uses DD/MM/YYYY throughout (unlike Release Notes' "Month DD,
// YYYY"), confirmed against the base template's own Table 1/2 and page 3/4 dates.
function formatDateShort(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-").map(Number);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d)}/${pad(m)}/${y}`;
}

function splitVersion(full) {
  const firstDot = full.indexOf(".");
  if (firstDot === -1) return { full, cd: full };
  return { full, cd: full.substring(firstDot + 1) };
}

// The "Release/CodeDrop version" field is free text with no format
// constraint, but its value flows directly into generated filenames and
// (for the TSR) an Excel sheet name -- both of which have real character
// restrictions. An unusual value (a stray "/", for instance) could
// otherwise produce a file the OS refuses to save, or a workbook Excel
// refuses to open, with no warning until the person tries to open it.
function sanitizeForFilename(str) {
  const cleaned = String(str).replace(/[\\/:*?"<>|]/g, "-").trim();
  return cleaned || "untitled";
}

// Excel sheet names specifically: no \ / ? * [ ] : , max 31 characters,
// can't be blank, can't start or end with an apostrophe.
function sanitizeForSheetName(str) {
  let cleaned = String(str).replace(/[\\/?*[\]:]/g, "-").trim();
  cleaned = cleaned.replace(/^'+|'+$/g, "");
  return cleaned || "Sheet1";
}

function xmlEscape(str) {
  return String(str)
    // characters Word cannot store in XML 1.0 (stray control codes from pasted text)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeHtml(str) {
  const d = document.createElement("div");
  d.textContent = str;
  return d.innerHTML;
}

// ---------- Template engine ----------

// Business Configuration's table and "No RBS Impact" NA text (handled by
// fillSection above like any other section) are a strict either/or based on
// whether the site has ANY ticket at all. This handles a second, independent
// condition on top of that: even when the table IS shown (1+ tickets for
// this site), add a "No RBS Impact" note alongside it if none of those
// tickets are actually RBS-type (e.g. all EBC) -- since "Business
// Configuration" covers RBS, EBC, and other types together, having *some*
// ticket there doesn't mean RBS itself was touched. Older or custom
// templates that predate this block simply won't have this note added,
// rather than failing -- this is additive, not load-bearing like the
// table/NA blocks fillSection requires.
// The "Cross-Site (Core)*" table row and its Yes/No/Both explanation appear in
// the Partner Portal notes only (always, there). Other sites drop both blocks.
// A custom template without the markers is left untouched.
function applyCrossSiteBlocks(xml, site) {
  ["ROW", "NOTE"].forEach(part => {
    const startTag = `<!--BLOCK:CROSSSITE:${part}_START-->`;
    const endTag = `<!--BLOCK:CROSSSITE:${part}_END-->`;
    const start = xml.indexOf(startTag);
    const endIdx = xml.indexOf(endTag);
    if (start === -1 || endIdx === -1) return;
    const end = endIdx + endTag.length;
    const block = xml.substring(start, end);
    const replacement = site === CROSS_SITE_SITE ? block.split(startTag).join("").split(endTag).join("") : "";
    xml = xml.substring(0, start) + replacement + xml.substring(end);
  });
  return xml;
}

// A Business Configuration row is an RBS ticket when its Type says RBS
// ("RBS", "RBS / EBC", "RBS change").
function isRbsType(t) { return /\bRBS\b/i.test(t || ""); }

function applyBizConfigRbsNote(xml, siteRows) {
  const startTag = "<!--BLOCK:BIZCONFIG:RBS_NOTE_START-->";
  const endTag = "<!--BLOCK:BIZCONFIG:RBS_NOTE_END-->";
  const start = xml.indexOf(startTag);
  if (start === -1) return xml;
  const end = xml.indexOf(endTag) + endTag.length;

  const hasTickets = siteRows && siteRows.length > 0;
  const hasRbsTicket = hasTickets && siteRows.some(r => isRbsType(r.data.type));
  const keepNote = hasTickets && !hasRbsTicket;

  const block = xml.substring(start, end);
  const replacement = keepNote ? block.split(startTag).join("").split(endTag).join("") : "";
  return xml.substring(0, start) + replacement + xml.substring(end);
}

function fillSection(xml, key, rows) {
  const tableStartTag = `<!--BLOCK:${key}:TABLE_START-->`;
  const tableEndTag = `<!--BLOCK:${key}:TABLE_END-->`;
  const naStartTag = `<!--BLOCK:${key}:NA_START-->`;
  const naEndTag = `<!--BLOCK:${key}:NA_END-->`;

  const tStart = xml.indexOf(tableStartTag);
  const tEnd = xml.indexOf(tableEndTag) + tableEndTag.length;
  const nStart = xml.indexOf(naStartTag);
  const nEnd = xml.indexOf(naEndTag) + naEndTag.length;

  if (tStart === -1 || nStart === -1 || tEnd < tStart + tableEndTag.length || nEnd < nStart + naEndTag.length ||
      xml.indexOf(tableEndTag) < tStart || xml.indexOf(naEndTag) < nStart) {
    throw new Error(`Template markers for section "${key}" not found or incomplete. The uploaded template may not be compatible.`);
  }

  const tableBlock = xml.substring(tStart, tEnd);
  const naBlock = xml.substring(nStart, nEnd);

  const rowStartTag = `<!--ROW:${key}-->`;
  const rowEndTag = `<!--/ROW:${key}-->`;
  const rowStart = tableBlock.indexOf(rowStartTag);
  const rowEnd = tableBlock.indexOf(rowEndTag) + rowEndTag.length;
  if (rowStart === -1 || tableBlock.indexOf(rowEndTag) < rowStart) {
    throw new Error(`Template row markers for section "${key}" not found. The uploaded template may not be compatible.`);
  }
  const rowTplRaw = tableBlock.substring(rowStart + rowStartTag.length, tableBlock.indexOf(rowEndTag));

  let replacement;
  if (rows && rows.length > 0) {
    let cloned = "";
    rows.forEach((r) => {
      // One pass, so text inside a ticket (even "{{ROW_KEY}}") is never read as a placeholder.
      const rowXml = rowTplRaw.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (m, k) =>
        Object.prototype.hasOwnProperty.call(r, k) ? xmlEscape(r[k]).replace(/\{\{/g, "{\u200B{") : m);
      cloned += rowXml;
    });
    let newTableBlock = tableBlock.substring(0, rowStart) + cloned + tableBlock.substring(rowEnd);
    newTableBlock = newTableBlock.split(tableStartTag).join("").split(tableEndTag).join("");
    replacement = newTableBlock;
  } else {
    replacement = naBlock.split(naStartTag).join("").split(naEndTag).join("");
  }

  return xml.substring(0, tStart) + replacement + xml.substring(nEnd);
}

async function buildDocxForSite(templateArrayBuffer, site, sections, siteValues, globalValues) {
  const zip = await JSZip.loadAsync(templateArrayBuffer);
  const docPath = "word/document.xml";
  let xml = await zip.file(docPath).async("string");

  // When Core already carries an RBS ticket, the other sites do not repeat
  // "No RBS Impact": that note is dropped and the empty table says NA.
  const coreHasRbs = sections.bizconfig.some(r => isRbsType(r.data.type) && (r.sites.includes("Core") || (Array.isArray(r.parsedSites) && r.parsedSites.includes("Core"))));
  const skipRbsNote = coreHasRbs && site !== "Core";
  if (skipRbsNote) {
    const a = xml.indexOf("<!--BLOCK:BIZCONFIG:NA_START-->"), z = xml.indexOf("<!--BLOCK:BIZCONFIG:NA_END-->");
    if (a !== -1 && z > a) xml = xml.slice(0, a) + xml.slice(a, z).split("No RBS Impact").join("NA") + xml.slice(z);
  }
  Object.keys(SECTION_CONFIG).forEach(sectionKey => {
    const cfg = SECTION_CONFIG[sectionKey];
    const allRows = sections[sectionKey];
    const siteRows = allRows.filter(r => r.sites.includes(site));
    const tokenRows = siteRows.map((r, idx) => {
      const tokens = { ROW_SLNO: String(idx + 1) };
      cfg.rowFields.forEach(f => { tokens[cfg.mapTo[f]] = r.data[f] || ""; });
      return tokens;
    });
    xml = fillSection(xml, sectionKey.toUpperCase(), tokenRows);
  });

  // Business Configuration's "No RBS Impact" note is a separate, additional
  // block from the table/NA choice above: it should appear whenever this
  // site has at least one Business Configuration ticket but none of them
  // are RBS-type (e.g. EBC-only), sitting alongside the real ticket table
  // rather than replacing it -- and should NOT appear when there are no
  // tickets at all (the NA block already says "No RBS Impact" by itself in
  // that case) or when an RBS ticket genuinely is present.
  xml = applyBizConfigRbsNote(xml, skipRbsNote ? [] : sections.bizconfig.filter(r => r.sites.includes(site)));
  xml = applyCrossSiteBlocks(xml, site);

  const version = splitVersion(siteValues.cdVersionRaw);
  const scalarTokens = {
    CD_VERSION: version.cd,
    FULL_VERSION: version.full,
    REV_DATE: formatDateRev(siteValues.releaseDateIso),
    RELEASE_DATE: formatDateLong(siteValues.releaseDateIso),
    FX_VERSION: siteValues.fxVersion,
    PRODUCT_VERSION: siteValues.productVersion,
    RELEASE_TYPE: siteValues.releaseType,
    SITE_LABEL: SITE_LABELS[site] || site,
    HOTFIX: siteValues.hotfix,
    CROSS_SITE: CROSS_SITE_VALUES.includes(siteValues.crossSite) ? siteValues.crossSite : "",
    MIGRATION_TEXT: globalValues.migrationText || "NA",
    E2E_TEXT: globalValues.e2eText || "NA",
    APPSETTINGS_TEXT: globalValues.appSettingsText || "NA",
    WEBCONFIG_TEXT: globalValues.webConfigText || "NA",
  };
  RRP_PACKAGES.forEach(pkg => {
    scalarTokens[`RRP_${pkg.key}`] = siteValues.rrp[pkg.key] || "No";
  });

  const MULTILINE_TOKENS = ["MIGRATION_TEXT", "E2E_TEXT", "APPSETTINGS_TEXT", "WEBCONFIG_TEXT"];
  xml = xml.replace(/\{\{([A-Z0-9_]+)\}\}/g, (m, k) => {
    if (!Object.prototype.hasOwnProperty.call(scalarTokens, k)) return m;
    let val = xmlEscape(scalarTokens[k]);
    // Text typed over several lines keeps its line breaks in Word.
    if (MULTILINE_TOKENS.includes(k)) val = val.replace(/\r?\n/g, '</w:t><w:br/><w:t xml:space="preserve">');
    return val.replace(/\{\{/g, "{\u200B{");
  });

  const remaining = xml.match(/\{\{[A-Z0-9_]+\}\}/g);
  const unresolvedTokens = remaining ? [...new Set(remaining)] : [];
  if (unresolvedTokens.length) console.warn("Unresolved tokens:", unresolvedTokens);

  zip.file(docPath, xml);
  const rawBlob = await zip.generateAsync({ type: "blob" });
  const blob = new Blob([rawBlob], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
  return { blob, unresolvedTokens };
}

// ---------- Test Summary Report (TSR) generation ----------

const TSR_TEMPLATE_VERSION = 3;
const TSR_TEMPLATE_URL = `assets/tsr_master_template.docx?v=${TSR_TEMPLATE_VERSION}`;

// Replaces all data rows in the embedded xlsx's sheet1.xml with fresh rows
// built from ticket data, using inline strings (t="inlineStr") so nothing
// needs to be added to sharedStrings.xml. Style ids (5 for most columns, 6
// for Summary specifically) and the header row are preserved verbatim from
// the template -- confirmed against the base file's own row structure.
function buildTsrSheetXml(sheetXml, tickets) {
  const rowRegex = /<row r="\d+".*?<\/row>/gs;
  const rowsFound = sheetXml.match(rowRegex);
  if (!rowsFound || rowsFound.length === 0) throw new Error("TSR sheet: no rows found in embedded workbook");
  const headerRow = rowsFound[0];
  const oldRowsBlock = rowsFound.join("");

  function cellStr(col, rowNum, value, style) {
    if (value === undefined || value === null || value === "") return `<c r="${col}${rowNum}" s="${style}"/>`;
    return `<c r="${col}${rowNum}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
  }
  function cellNum(col, rowNum, value, style) {
    if (value === undefined || value === null || value === "") return `<c r="${col}${rowNum}" s="${style}"/>`;
    const n = Number(value);
    if (!Number.isFinite(n)) return `<c r="${col}${rowNum}" s="${style}"/>`;
    return `<c r="${col}${rowNum}" s="${style}"><v>${n}</v></c>`;
  }

  const newRows = [headerRow];
  tickets.forEach((t, i) => {
    const r = i + 2;
    const cells =
      cellStr("A", r, t.issueType, 5) +
      cellStr("B", r, t.key, 5) +
      cellStr("C", r, t.summary, 6) +
      cellStr("D", r, t.priority, 5) +
      cellNum("E", r, t.numTestCases, 5) +
      cellNum("F", r, t.testCasesPassed, 5) +
      cellNum("G", r, t.testCasesFailed, 5) +
      cellStr("H", r, t.comments, 5);
    newRows.push(`<row r="${r}" spans="1:8" x14ac:dyDescent="0.3">${cells}</row>`);
  });
  const newRowsBlock = newRows.join("");

  let out = sheetXml.replace(oldRowsBlock, () => newRowsBlock);
  const lastRow = tickets.length + 1;
  out = out.replace(/<dimension ref="[^"]*"\/>/, `<dimension ref="A1:H${lastRow}"/>`);
  return out;
}

function buildTsrWorkbookXml(workbookXml, sheetName) {
  const re = /(<sheet name=")[^"]*("\s+sheetId="1")/;
  if (!re.test(workbookXml)) throw new Error("TSR workbook: sheet name anchor not found");
  let out = workbookXml.replace(re, (m, a, b) => a + xmlEscape(sheetName) + b);

  // oleSize defines the cell range Word uses to compute the OLE object's
  // "true" size, independent of the icon image or its DPI -- this is what
  // Word appears to fall back to when it recalculates the icon's displayed
  // size after the embedded object is opened and closed, and the sheet's
  // own columns are quite wide (confirmed: A-H widths sum to roughly 166
  // character units, well over a foot wide at Excel's default character-to-
  // pixel scaling). Shrinking this to a single cell keeps that recalculated
  // "true" size small regardless of how wide the actual data columns are,
  // without needing to touch the columns themselves (so the sheet stays
  // fully readable when genuinely opened for editing).
  const oleSizeRe = /<oleSize ref="[^"]*"\/>/;
  if (oleSizeRe.test(out)) out = out.replace(oleSizeRe, '<oleSize ref="A1:A1"/>');
  return out;
}

async function buildTsrExcelBytes(embeddedXlsxBytes, tickets, sheetName, xlsxTitle) {
  const zip = await JSZip.loadAsync(embeddedXlsxBytes);

  let sheetXml = await zip.file("xl/worksheets/sheet1.xml").async("string");
  sheetXml = buildTsrSheetXml(sheetXml, tickets);
  zip.file("xl/worksheets/sheet1.xml", sheetXml);
  // The template's shared-strings table still holds an old release's tickets. Turn the few cells that use it
  // (the header row) into inline strings and empty the table, so no old data stays inside the file.
  const sstFile = zip.file("xl/sharedStrings.xml");
  if (sstFile) {
    const sstXml = await sstFile.async("string");
    const strings = Array.from(sstXml.matchAll(/<si>([\s\S]*?)<\/si>/g)).map(m => Array.from(m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)).map(t => t[1]).join(""));
    sheetXml = sheetXml.replace(/<c ([^>]*?)t="s"([^>]*)><v>(\d+)<\/v><\/c>/g, (m, pre, post, idx) =>
      strings[+idx] === undefined ? m : `<c ${pre}t="inlineStr"${post}><is><t xml:space="preserve">${strings[+idx]}</t></is></c>`);
    if (!/t="s"/.test(sheetXml)) {
      zip.file("xl/worksheets/sheet1.xml", sheetXml);
      zip.file("xl/sharedStrings.xml", sstXml.replace(/<si>[\s\S]*<\/si>/, "").replace(/(count|uniqueCount)="\d+"/g, '$1="0"'));
    }
  }

  let workbookXml = await zip.file("xl/workbook.xml").async("string");
  workbookXml = buildTsrWorkbookXml(workbookXml, sheetName);
  zip.file("xl/workbook.xml", workbookXml);

  let coreXml = await zip.file("docProps/core.xml").async("string");
  coreXml = coreXml.replace(/<dc:title>.*?<\/dc:title>/, () => `<dc:title>${xmlEscape(xlsxTitle)}</dc:title>`);
  zip.file("docProps/core.xml", coreXml);

  return zip.generateAsync({ type: "uint8array" });
}

function loadImageEl(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`Failed to load image: ${src}`));
    img.src = src;
  });
}

function crc32(buf) {
  if (!crc32.table) {
    const table = [];
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n] = c >>> 0;
    }
    crc32.table = table;
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) crc = crc32.table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

// Injects a pHYs chunk declaring the PNG's physical DPI. Word's OLE icon
// display can recalculate the shown size from the image's own pixel
// dimensions (assuming 96 DPI) rather than always respecting the shape's
// explicit width/height style -- confirmed by a real report of the icon
// rendering far too large after opening and closing the embedded object.
// Declaring the correct DPI for the actual rendered pixel size fixes this
// regardless of which sizing path a given Word version takes, since a
// PNG's declared DPI is standard, unambiguous metadata every viewer can
// use to compute physical size from pixel count.
function injectPngDpi(pngBytes, dpi) {
  const pixelsPerMeter = Math.round(dpi / 0.0254);
  const typeBytes = new Uint8Array([0x70, 0x48, 0x59, 0x73]); // "pHYs"
  const data = new Uint8Array(9);
  const dv = new DataView(data.buffer);
  dv.setUint32(0, pixelsPerMeter, false);
  dv.setUint32(4, pixelsPerMeter, false);
  data[8] = 1; // unit specifier: 1 = meters

  const typeAndData = new Uint8Array(typeBytes.length + data.length);
  typeAndData.set(typeBytes, 0);
  typeAndData.set(data, typeBytes.length);
  const crc = crc32(typeAndData);

  const chunk = new Uint8Array(4 + typeAndData.length + 4);
  new DataView(chunk.buffer).setUint32(0, data.length, false);
  chunk.set(typeAndData, 4);
  new DataView(chunk.buffer).setUint32(4 + typeAndData.length, crc, false);

  // IHDR is always the first chunk, immediately after the 8-byte PNG
  // signature, and always exactly 13 bytes of data (width/height/bit
  // depth/color type/compression/filter/interlace) -- so its end is at a
  // fixed offset for any valid PNG, not just canvas output.
  const ihdrEnd = 8 + 4 + 4 + 13 + 4; // signature + len + "IHDR" + data + crc = 33
  const out = new Uint8Array(pngBytes.length + chunk.length);
  out.set(pngBytes.subarray(0, ihdrEnd), 0);
  out.set(chunk, ihdrEnd);
  out.set(pngBytes.subarray(ihdrEnd), ihdrEnd + chunk.length);
  return out;
}

// Draws the OLE icon shown for the embedded Excel: the spreadsheet icon
// asset plus a wrapped filename label, matching the on-page shape size
// baked into the template (117.35pt x 75pt, ~1.565:1 aspect ratio) --
// rendered at a higher pixel scale for crisp display, with the PNG's DPI
// metadata set to match so the declared pixel-to-physical-size ratio is
// correct regardless of pixel count.
function drawTsrIconPng(iconImage, filename) {
  return new Promise((resolve, reject) => {
    try {
      const targetWidthPt = 117.35;
      const targetHeightPt = 75;
      const scale = 4;
      const W = Math.round(targetWidthPt * scale);
      const H = Math.round(targetHeightPt * scale);
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext("2d");
      ctx.clearRect(0, 0, W, H);

      const iconSize = Math.round(H * 0.55);
      const iconX = Math.round((W - iconSize) / 2);
      const iconY = Math.round(H * 0.02);
      ctx.drawImage(iconImage, iconX, iconY, iconSize, iconSize);

      const fontSize = Math.round(H * 0.10);
      ctx.font = `${fontSize}px Arial, sans-serif`;
      ctx.fillStyle = "#404040";
      ctx.textAlign = "center";

      const maxWidth = W - Math.round(W * 0.06);
      const parts = filename.split(/(_)/);
      const lines = [];
      let current = "";
      parts.forEach(part => {
        const trial = current + part;
        if (ctx.measureText(trial).width > maxWidth && current) {
          lines.push(current);
          current = part;
        } else {
          current = trial;
        }
      });
      if (current) lines.push(current);

      const lineHeight = Math.round(fontSize * 1.25);
      let y = iconY + iconSize + Math.round(H * 0.06) + fontSize;
      lines.forEach(line => {
        ctx.fillText(line.trim(), W / 2, y);
        y += lineHeight;
      });

      canvas.toBlob(blob => {
        if (!blob) { reject(new Error("Canvas toBlob failed")); return; }
        blob.arrayBuffer().then(buf => {
          const widthInches = targetWidthPt / 72;
          const dpi = W / widthInches;
          resolve(injectPngDpi(new Uint8Array(buf), dpi));
        }).catch(reject);
      }, "image/png");
    } catch (err) {
      reject(err);
    }
  });
}

// Gathers every ticket across all sections EXCEPT Business Configuration
// (excluded per explicit instruction -- those tickets shouldn't appear in
// the TSR's test-case Excel at all). Unlike Release Notes, the TSR isn't
// per-site -- it's one combined test-coverage record for the release.
function collectAllTicketsForTsr() {
  const tickets = [];
  Object.keys(SECTION_CONFIG).forEach(sectionKey => {
    if (sectionKey === "bizconfig") return;
    collectRows(sectionKey).forEach(r => {
      tickets.push({
        issueType: r.data.issueType || SECTION_DEFAULT_ISSUE_TYPE[sectionKey] || "",
        key: r.data.key || "",
        summary: r.data.summary || "",
        priority: r.data.priority || "",
        numTestCases: r.data.numTestCases || "",
        testCasesPassed: r.data.testCasesPassed || "",
        testCasesFailed: r.data.testCasesFailed || "",
        // notes the app adds about FTC files are for the person, not for the report
        comments: /^\s*(FTC attached but could not be read|No FTC attached)\s*$/i.test(r.data.comments || "") ? "" : (r.data.comments || ""),
      });
    });
  });
  return tickets;
}

async function buildTsrDocx(templateArrayBuffer, tickets, releaseVersion, releaseDateIso) {
  const zip = await JSZip.loadAsync(templateArrayBuffer);

  const releaseDateLong = formatDateLong(releaseDateIso);
  const releaseDateShort = formatDateShort(releaseDateIso);

  // "PI Functional / Defects Testing" column computed from ticket test-case
  // data; "Smoke/Regression/E2E" and "Total" columns stay blank for manual
  // entry; deferred/NA rows are always 0, per explicit instruction.
  const sum = (field) => tickets.reduce((acc, t) => acc + (Number(t[field]) || 0), 0);
  const totalTcs = sum("numTestCases");
  const passedTcs = sum("testCasesPassed");
  const failedTcs = sum("testCasesFailed");
  const executedTcs = totalTcs;

  const scalarTokens = {
    CURRENT_RELEASE_VERSION: releaseVersion,
    RELEASE_DATE_LONG: releaseDateLong,
    RELEASE_DATE_SHORT: releaseDateShort,
    TSR_TOTAL_TCS_FUNCTIONAL: String(totalTcs), TSR_TOTAL_TCS_SMOKE: "", TSR_TOTAL_TCS_TOTAL: "",
    TSR_EXECUTED_TCS_FUNCTIONAL: String(executedTcs), TSR_EXECUTED_TCS_SMOKE: "", TSR_EXECUTED_TCS_TOTAL: "",
    TSR_PASSED_TCS_FUNCTIONAL: String(passedTcs), TSR_PASSED_TCS_SMOKE: "", TSR_PASSED_TCS_TOTAL: "",
    TSR_FAILED_TCS_FUNCTIONAL: String(failedTcs), TSR_FAILED_TCS_SMOKE: "", TSR_FAILED_TCS_TOTAL: "",
    TSR_DEFERRED_TCS_FUNCTIONAL: "0", TSR_DEFERRED_TCS_SMOKE: "", TSR_DEFERRED_TCS_TOTAL: "",
    TSR_NA_TCS_FUNCTIONAL: "0", TSR_NA_TCS_SMOKE: "", TSR_NA_TCS_TOTAL: "",
  };

  const filesToPatch = ["word/document.xml", "word/footer1.xml", "docProps/core.xml"];
  for (const filePath of filesToPatch) {
    let xml = await zip.file(filePath).async("string");
    Object.keys(scalarTokens).forEach(k => {
      xml = xml.split(`{{${k}}}`).join(xmlEscape(scalarTokens[k]));
    });
    zip.file(filePath, xml);
  }

  const finalDocXml = await zip.file("word/document.xml").async("string");
  const remaining = finalDocXml.match(/\{\{[A-Z0-9_]+\}\}/g);
  const unresolvedTokens = remaining ? [...new Set(remaining)] : [];
  if (unresolvedTokens.length) console.warn("TSR: unresolved tokens:", unresolvedTokens);

  const embedName = Object.keys(zip.files).find(n => /^word\/embeddings\/Odessa_Test_Summary_Report.*\.xlsx$/.test(n));
  if (!embedName) throw new Error("TSR template: embedded Excel placeholder not found. The template may be corrupted.");
  const embeddedBytes = await zip.file(embedName).async("uint8array");

  const sheetName = sanitizeForSheetName(`PI${releaseVersion}`).slice(0, 31);
  const xlsxTitle = `Odessa_Test_Summary_Report_${releaseVersion}`;
  const newXlsxBytes = await buildTsrExcelBytes(embeddedBytes, tickets, sheetName, xlsxTitle);

  const newEmbedName = `word/embeddings/${xlsxTitle.replace(/[^A-Za-z0-9._-]/g, "_")}.xlsx`;
  zip.remove(embedName);
  zip.file(newEmbedName, newXlsxBytes);

  let rels = await zip.file("word/_rels/document.xml.rels").async("string");
  const oldTarget = embedName.replace("word/", "");
  const newTarget = newEmbedName.replace("word/", "");
  if (!rels.includes(`Target="${oldTarget}"`)) throw new Error("TSR template: embedded Excel relationship not found.");
  rels = rels.replace(`Target="${oldTarget}"`, `Target="${newTarget}"`);
  zip.file("word/_rels/document.xml.rels", rels);

  try {
    const iconImg = await loadImageEl("assets/tsr_xlsx_icon.png");
    const iconPngBytes = await drawTsrIconPng(iconImg, `${xlsxTitle}.xlsx`);
    zip.file("word/media/image4.png", iconPngBytes);
  } catch (err) {
    console.warn("TSR: icon redraw failed, keeping placeholder icon.", err);
  }

  const rawBlob = await zip.generateAsync({ type: "blob" });
  const blob = new Blob([rawBlob], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
  return { blob, unresolvedTokens };
}

// ---------- Generate ----------

let lastGeneratedFiles = [];

async function onGenerate() {
  const statusEl = document.getElementById("statusMsg");
  const btn = document.getElementById("generateBtn");
  statusEl.className = "status-msg";
  statusEl.textContent = "";
  clearGeneratedFilesPanel();

  const sites = getSelectedSites();
  if (sites.length === 0) { showError("Pick at least one site."); return; }

  // Tickets sitting in the grid but not yet added to sections 4-9: ask before generating.
  const pending = countUnparsedGridTickets();
  if (pending > 0) {
    const doParse = confirm(pending + " ticket" + (pending === 1 ? " is" : "s are") + " in the Tickets grid but not added to the release note sections yet.\n\nOK = parse them now and continue.\nCancel = go back to the grid.");
    if (!doParse) {
      const zone = document.getElementById("ticketZone");
      if (zone) zone.scrollIntoView({ behavior: "smooth", block: "start" });
      showError(pending + " ticket" + (pending === 1 ? " is" : "s are") + " not parsed yet. Click Parse & add to sections.");
      return;
    }
    onParseTickets();
  }

  validateForm();
  const blockers = readinessItems.filter(it => it.block);
  if (blockers.length) {
    showError("Can't generate yet:\n" + blockers.map(b => "• " + b.text).join("\n"));
    focusReadinessItem(blockers[0]);
    return;
  }
  const untaggedRow = findFirstUntaggedRow();
  if (untaggedRow) {
    showError('A ticket has no site selected under "Applies to" — fix the highlighted row before generating.');
    untaggedRow.classList.add("row-warning");
    expandSectionOf(untaggedRow);
    untaggedRow.scrollIntoView({ behavior: "smooth", block: "center" });
    return;
  }

  const siteValuesMap = {};
  for (const site of sites) {
    const v = getSiteFormValues(site);
    const card = document.querySelector(`[data-site-card][data-site="${site}"]`);
    if (!v.cdVersionRaw) { showError(`${site}: Release/CodeDrop version is required.`); highlightAndFocusField(card.querySelector('[data-field="cdVersion"]')); return; }
    if (!v.productVersion) { showError(`${site}: Product version is required.`); highlightAndFocusField(card.querySelector('[data-field="productVersion"]')); return; }
    if (!v.fxVersion) { showError(`${site}: Framework version is required.`); highlightAndFocusField(card.querySelector('[data-field="fxVersion"]')); return; }
    if (!v.releaseDateIso) { showError(`${site}: Release date is required.`); highlightAndFocusField(card.querySelector('[data-field="releaseDate"]')); return; }
    if (site === CROSS_SITE_SITE && !CROSS_SITE_VALUES.includes(v.crossSite)) { showError(`${site}: Cross-Site (Core) is required — choose Yes, No or Both.`); highlightAndFocusField(card.querySelector('[data-field="crossSite"]')); return; }
    siteValuesMap[site] = v;
  }

  // A mismatched release date across sites is usually a mistake (forgot to
  // update one site after copying values from another), but occasionally
  // genuinely intentional (staggered rollout). Since this app defaults every
  // site's date to today, this is the main way a stale leftover value on an
  // untouched site would otherwise go unnoticed until after the docx is
  // already generated and shared.
  if (sites.length > 1) {
    const uniqueDates = [...new Set(sites.map(s => siteValuesMap[s].releaseDateIso))];
    if (uniqueDates.length > 1) {
      const details = sites.map(s => `${s}: ${formatDateLong(siteValuesMap[s].releaseDateIso)}`).join("\n");
      const proceed = confirm(
        `Release dates don't match across the selected sites:\n\n${details}\n\nIf this is intentional (e.g. a staggered rollout), continue. Otherwise, cancel and fix the date(s) first.`
      );
      if (!proceed) return;
    }
  }

  const globalValues = {
    migrationText: document.getElementById("migrationText").value.trim(),
    e2eText: document.getElementById("e2eText").value.trim(),
    appSettingsText: document.getElementById("appSettingsText").value.trim(),
    webConfigText: document.getElementById("webConfigText").value.trim(),
  };

  const sections = {
    bizconfig: collectRows("bizconfig"),
    req: collectRows("req"),
    tasks: collectRows("tasks"),
    cdd: collectRows("cdd"),
  };

  const generateTsr = document.getElementById("generateTsrCheckbox").checked;
  if (generateTsr) {
    const tsrTicketsPreview = collectAllTicketsForTsr();
    const hasAnyTestCaseData = tsrTicketsPreview.some(t =>
      (Number(t.numTestCases) || 0) > 0 || (Number(t.testCasesPassed) || 0) > 0 || (Number(t.testCasesFailed) || 0) > 0
    );
    if (!hasAnyTestCaseData) {
      const proceed = confirm(
        "No test-case data entered — the Test Summary Report's numbers will all be zero. Continue anyway?\n\n(Cancel to go back and fill in # Test Cases / # Passed / # Failed on your tickets first.)"
      );
      if (!proceed) return;
    }
  }

  btn.disabled = true;
  statusEl.textContent = "Generating…";

  try {
    const templateResp = uploadedTemplateBuffer ? null : await fetch(TEMPLATE_URL);
    if (templateResp && !templateResp.ok) {
      throw new Error(`Could not load the Release Notes template (HTTP ${templateResp.status}). Try refreshing the page.`);
    }
    const templateBuffer = uploadedTemplateBuffer || await templateResp.arrayBuffer();
    const files = [];
    const allUnresolvedTokens = new Set();

    for (const site of sites) {
      const { blob, unresolvedTokens } = await buildDocxForSite(templateBuffer, site, sections, siteValuesMap[site], globalValues);
      unresolvedTokens.forEach(t => allUnresolvedTokens.add(t));
      const cdVersion = sanitizeForFilename(splitVersion(siteValuesMap[site].cdVersionRaw).cd);
      const filename = `FOCUS Code Drop ${cdVersion} Release Notes ${site}.docx`;
      files.push({ site, filename, blob });
    }

    // TSR generation is isolated in its own try/catch: it's a genuinely
    // separate document with its own template, own embedded-Excel surgery,
    // and its own failure modes -- none of which should cost the person the
    // Release Notes file(s) that already built successfully just above.
    let tsrWarning = null;
    if (generateTsr) {
      statusEl.textContent = "Generating Test Summary Report…";
      try {
        // TSR is one combined document (not per-site), so it uses the first
        // selected site's version/date -- same values already validated above.
        const primarySite = sites[0];
        const primaryValues = siteValuesMap[primarySite];
        const tsrVersion = sanitizeForFilename(splitVersion(primaryValues.cdVersionRaw).cd);
        const tickets = collectAllTicketsForTsr();
        const tsrResp = await fetch(TSR_TEMPLATE_URL);
        if (!tsrResp.ok) {
          throw new Error(`Could not load the Test Summary Report template (HTTP ${tsrResp.status}).`);
        }
        const tsrTemplateBuffer = await tsrResp.arrayBuffer();
        const { blob: tsrBlob, unresolvedTokens: tsrUnresolvedTokens } = await buildTsrDocx(tsrTemplateBuffer, tickets, tsrVersion, primaryValues.releaseDateIso);
        tsrUnresolvedTokens.forEach(t => allUnresolvedTokens.add(t));
        files.push({ site: null, filename: `Odessa_Test_Summary_Report_${tsrVersion}.docx`, blob: tsrBlob });
      } catch (tsrErr) {
        console.error(tsrErr);
        tsrWarning = tsrErr.message || "Something went wrong generating the Test Summary Report.";
      }
    }

    lastGeneratedFiles = files;
    renderGeneratedFilesPanel(files);
    // Unresolved tokens mean the underlying template (almost always a
    // custom-uploaded one) doesn't fully match what this app expects -- the
    // file is still generated and downloadable, but will have literal
    // "{{TOKEN}}" text visible somewhere. Surfacing this beats a silent
    // console.warn nobody but a developer would ever see.
    const tokenWarning = allUnresolvedTokens.size
      ? ` ${allUnresolvedTokens.size} template placeholder(s) didn't get filled in (${[...allUnresolvedTokens].join(", ")}) — the uploaded template may not fully match this app's expected format.`
      : "";
    if (tsrWarning) {
      statusEl.className = "status-msg error";
      statusEl.textContent = `Release Notes ready below, but the Test Summary Report failed: ${tsrWarning}${tokenWarning}`;
    } else if (tokenWarning) {
      statusEl.className = "status-msg error";
      statusEl.textContent = `Ready — ${files.length} file${files.length > 1 ? "s" : ""} generated below, but check them over:${tokenWarning}`;
    } else {
      statusEl.className = "status-msg ok";
      statusEl.textContent = `Ready — ${files.length} file${files.length > 1 ? "s" : ""} generated below.`;
    }
  } catch (err) {
    console.error(err);
    showError(err.message || "Something went wrong while generating the document.");
  } finally {
    btn.disabled = false;
  }
}

function renderGeneratedFilesPanel(files) {
  const panel = document.getElementById("generatedFilesPanel");
  panel.innerHTML = "";
  panel.classList.remove("hidden");
  document.getElementById("filesTray").classList.remove("hidden");
  files.forEach(f => {
    const row = document.createElement("div");
    row.className = "generated-file-row";
    row.innerHTML = `<span class="generated-file-name">${escapeHtml(f.filename)}</span>`;
    const dlBtn = document.createElement("button");
    dlBtn.type = "button";
    dlBtn.className = "btn btn-secondary btn-sm";
    dlBtn.textContent = "Download";
    dlBtn.addEventListener("click", () => saveAs(f.blob, f.filename));
    row.appendChild(dlBtn);
    panel.appendChild(row);
  });
  document.getElementById("downloadAllBtn").classList.toggle("hidden", files.length <= 1);
}

function clearGeneratedFilesPanel() {
  lastGeneratedFiles = [];
  const panel = document.getElementById("generatedFilesPanel");
  panel.innerHTML = "";
  panel.classList.add("hidden");
  document.getElementById("filesTray").classList.add("hidden");
  document.getElementById("downloadAllBtn").classList.add("hidden");
}

async function onDownloadAll() {
  for (const f of lastGeneratedFiles) {
    saveAs(f.blob, f.filename);
    await new Promise(res => setTimeout(res, 350));
  }
}

function showError(msg) {
  const statusEl = document.getElementById("statusMsg");
  statusEl.className = "status-msg error";
  statusEl.textContent = msg;
}

function highlightAndFocusField(inputEl) {
  if (!inputEl) return;
  const siteCard = inputEl.closest("[data-site-card]");
  if (siteCard && siteCard.classList.contains("hidden") && siteCard.dataset.site) setActiveSiteTab(siteCard.dataset.site);
  inputEl.classList.add("field-error");
  inputEl.scrollIntoView({ behavior: "smooth", block: "center" });
  inputEl.focus();
  const clear = () => {
    inputEl.classList.remove("field-error");
    inputEl.removeEventListener("input", clear);
    inputEl.removeEventListener("change", clear);
  };
  inputEl.addEventListener("input", clear);
  inputEl.addEventListener("change", clear);
}

function findFirstUntaggedRow() {
  for (const sec of Object.keys(SECTION_CONFIG)) {
    const rows = document.querySelectorAll(`#${sec}-rows .ticket-row`);
    for (const rowEl of rows) {
      const keyInput = rowEl.querySelector('[data-field="key"]');
      const summaryInput = rowEl.querySelector('[data-field="summary"]');
      const hasContent = (keyInput && keyInput.value.trim()) || (summaryInput && summaryInput.value.trim());
      if (!hasContent) continue;
      const checked = rowEl.querySelectorAll("[data-site-tags] input:checked").length;
      if (checked === 0) return rowEl;
    }
  }
  return null;
}

// ---------- Inline validation warnings ----------

function clearFlag(rowEl) {
  rowEl.classList.remove("row-warning");
  const msg = rowEl.querySelector(".row-warning-msg");
  if (msg) msg.remove();
}

let rowWarnings = [];
let readinessItems = [];

function flagRow(rowEl, message, cat) {
  rowWarnings.push({ rowEl, cat: cat || "other" });
  rowEl.classList.add("row-warning");
  let msgEl = rowEl.querySelector(".row-warning-msg");
  if (!msgEl) {
    msgEl = document.createElement("div");
    msgEl.className = "row-warning-msg";
    rowEl.appendChild(msgEl);
  }
  const line = `⚠ ${message}`;
  msgEl.textContent = msgEl.textContent ? `${msgEl.textContent}  ${line}` : line;
}

function validateForm() {
  rowWarnings = [];
  document.querySelectorAll(".ticket-row").forEach(clearFlag);

  const selectedSites = new Set(getSelectedSites());

  document.querySelectorAll(".ticket-row").forEach(rowEl => {
    const keyInput = rowEl.querySelector('[data-field="key"]');
    const hasContent = keyInput && keyInput.value.trim();
    if (!hasContent) return; // don't warn on freshly-added empty rows
    const checked = rowEl.querySelectorAll("[data-site-tags] input:checked").length;
    if (checked === 0) {
      flagRow(rowEl, "Not tagged to any site — won't appear in any generated file.", "untagged");
    }
    const missingSelects = [];
    const prioritySel = rowEl.querySelector('[data-field="priority"]');
    if (prioritySel && !prioritySel.value) missingSelects.push("Priority");
    const datafixSel = rowEl.querySelector('[data-field="datafix"]');
    if (datafixSel && !datafixSel.value) missingSelects.push("Datafix");
    if (missingSelects.length) {
      flagRow(rowEl, `${missingSelects.join(" and ")} not selected.`, "missing");
    }
    // The pasted/imported data for this row may have mentioned a site that
    // isn't one of the release's currently-selected top-level sites (section
    // 1). Those never get a checkbox rendered at all, so the information
    // would otherwise just silently disappear -- surface it instead.
    if (rowEl.dataset.parsedSites) {
      let parsedSites = [];
      try { parsedSites = JSON.parse(rowEl.dataset.parsedSites); } catch (e) { /* ignore malformed */ }
      const unselected = parsedSites.filter(s => !selectedSites.has(s));
      if (unselected.length) {
        flagRow(rowEl, `Pasted data also mentioned ${unselected.join(", ")} — not selected as a release site above, so it won't be included there.`, "mention");
      }
    }
  });

  const keyMap = {};
  Object.keys(SECTION_CONFIG).forEach(sec => {
    document.querySelectorAll(`#${sec}-rows .ticket-row`).forEach(rowEl => {
      const keyInput = rowEl.querySelector('[data-field="key"]');
      const norm = keyInput ? keyInput.value.trim().toUpperCase() : "";
      if (!norm) return;
      if (!keyMap[norm]) keyMap[norm] = [];
      keyMap[norm].push({ section: SECTION_LABELS[sec], rowEl });
    });
  });
  Object.keys(keyMap).forEach(key => {
    const entries = keyMap[key];
    if (entries.length > 1) {
      entries.forEach(({ section: ownSection, rowEl }) => {
        const others = entries.filter(e => e.rowEl !== rowEl);
        const otherSections = [...new Set(others.map(e => e.section))];
        const differentSections = otherSections.filter(s => s !== ownSection);
        const sameSectionDupeCount = others.filter(e => e.section === ownSection).length;
        const parts = [];
        if (differentSections.length) parts.push(`also appears in: ${differentSections.join(", ")}`);
        if (sameSectionDupeCount) parts.push(`appears ${sameSectionDupeCount + 1} times within ${ownSection}`);
        flagRow(rowEl, `${key} ${parts.join("; ")}`, "dup");
      });
    }
  });
  refreshSectionWarnBadges();
  renderReadiness();
}

function refreshSectionWarnBadges() {
  document.querySelectorAll(".collapsible-section[data-section]").forEach(sec => {
    const badge = sec.querySelector(".sec-badge");
    if (badge) badge.classList.toggle("has-warn", !!sec.querySelector(".ticket-row.row-warning"));
  });
}

function renderReadiness() {
  const panel = document.getElementById("readinessPanel");
  if (!panel) return;
  const sites = getSelectedSites();
  readinessItems = [];
  if (!sites.length) { panel.innerHTML = ""; setGenerateNumb(true); return; }
  const FIELDS = [["cdVersion", "release version"], ["productVersion", "product version"], ["fxVersion", "FX version"], ["releaseDate", "release date"]];
  sites.forEach(site => {
    const card = document.querySelector(`[data-site-card][data-site="${site}"]`);
    if (!card) return;
    const empty = f => { const el = card.querySelector(`[data-field="${f}"]`); return !(el && el.value.trim()); };
    const miss = FIELDS.filter(([f]) => empty(f));
    if (site === CROSS_SITE_SITE && empty("crossSite")) miss.push(["crossSite", "Cross-Site"]);
    if (miss.length) readinessItems.push({ text: `${site}: ${miss.map(m => m[1]).join(", ")} missing`, site, field: miss[0][0], block: true });
  });
  const LABELS = {
    untagged: n => `${n} ticket${n === 1 ? "" : "s"} not tagged to a site`,
    missing: n => `${n} ticket${n === 1 ? "" : "s"} missing Priority or Datafix`,
    mention: n => `${n} ticket${n === 1 ? "" : "s"} mention a site that isn't ticked`,
    dup: n => `${n} duplicate ticket row${n === 1 ? "" : "s"}`,
  };
  Object.keys(LABELS).forEach(cat => {
    const rows = [...new Set(rowWarnings.filter(w => w.cat === cat).map(w => w.rowEl))];
    if (rows.length) readinessItems.push({ text: LABELS[cat](rows.length), row: rows[0], block: cat === "untagged" });
  });
  panel.innerHTML = readinessItems.length
    ? readinessItems.map((it, i) => `<button type="button" class="ready-chip" data-ready="${i}">⚠ ${escapeHtml(it.text)}</button>`).join("")
    : '<span class="ready-ok">✓ Ready to generate</span>';
  setGenerateNumb(readinessItems.some(it => it.block));
}

// Grey look only: the button stays clickable so a click can explain what is missing.
function setGenerateNumb(numb) {
  const btn = document.getElementById("generateBtn");
  if (!btn) return;
  btn.classList.toggle("is-numb", numb);
  btn.setAttribute("aria-disabled", numb ? "true" : "false");
  btn.title = numb ? "Some details are missing. Click to see what." : "";
}

function onReadinessClick(e) {
  const btn = e.target.closest("[data-ready]");
  if (!btn) return;
  focusReadinessItem(readinessItems[Number(btn.dataset.ready)]);
}

function focusReadinessItem(it) {
  if (!it) return;
  if (it.row) {
    expandSectionOf(it.row);
    it.row.scrollIntoView({ behavior: "smooth", block: "center" });
  } else {
    setActiveSiteTab(it.site);
    const card = document.querySelector(`[data-site-card][data-site="${it.site}"]`);
    highlightAndFocusField(card && card.querySelector(`[data-field="${it.field}"]`));
  }
}

// ---------- Reset ----------

function onClearParsedTickets() {
  const totalTickets = Object.keys(SECTION_CONFIG).reduce(
    (sum, sec) => sum + document.getElementById(`${sec}-rows`).children.length,
    0
  );
  if (totalTickets === 0) return;

  const confirmed = confirm(
    `This clears all ${totalTickets} parsed ticket(s) across Business Configuration, Requirements, Tasks Completed, and Code Drop Defects. The paste grid above is left exactly as it is, so you can re-parse after fixing something without retyping. Continue?`
  );
  if (!confirmed) return;

  const snapshot = serializeFormState();

  Object.keys(SECTION_CONFIG).forEach(sec => {
    document.getElementById(`${sec}-rows`).innerHTML = "";
  });
  updateAllSectionCollapseStates();
  validateForm();
  renderTsrTotalsPreview();
  showUndoToast(`Cleared ${totalTickets} ticket(s).`, snapshot);
}

function onResetAll() {
  const confirmed = confirm("This clears everything you've entered (release details, tickets, notes) and starts a fresh release. Continue?");
  if (!confirmed) return;

  const snapshot = serializeFormState();

  document.querySelectorAll('input[name="site"]').forEach(cb => { cb.checked = cb.value === "Core"; });
  updateSiteDetailVisibility();

  SITES.forEach(site => {
    const card = document.querySelector(`[data-site-card][data-site="${site}"]`);
    if (!card) return;
    card.querySelector("[data-paste-details]").value = "";
    card.querySelector('[data-field="cdVersion"]').value = "";
    card.querySelector('[data-field="productVersion"]').value = "";
    card.querySelector('[data-field="fxVersion"]').value = "";
    card.querySelector('[data-field="releaseDate"]').value = ""; // the person picks the date
    card.querySelector('[data-field="releaseType"]').value = "Full Release";
    card.querySelector('[data-field="hotfix"]').value = "No";
    card.querySelector('[data-field="crossSite"]').value = "";
    RRP_PACKAGES.forEach(pkg => {
      const sel = card.querySelector(`[data-rrp="${pkg.key}"]`);
      if (sel) sel.checked = false;
    });
    card.querySelectorAll(".auto-filled").forEach(el => el.classList.remove("auto-filled"));
  });

  Object.keys(SECTION_CONFIG).forEach(sec => {
    document.getElementById(`${sec}-rows`).innerHTML = "";
  });

  document.getElementById("migrationText").value = "";
  document.getElementById("e2eText").value = "";
  document.getElementById("appSettingsText").value = "";
  document.getElementById("webConfigText").value = "";
  initGrid();
  document.getElementById("pasteStatus").textContent = "";
  document.getElementById("statusMsg").textContent = "";
  document.getElementById("statusMsg").className = "status-msg";

  clearGeneratedFilesPanel();
  removeOwnDraft();
  updateAllSectionCollapseStates();
  renderSummary();
  validateForm();
  renderTsrTotalsPreview();
  showUndoToast("Release reset.", snapshot);
}

// ---------- Draft serialization (autosave + manual save/load) ----------

function serializeFormState() {
  const state = {
    sites: getSelectedSites(),
    siteDetails: {},
    sections: {},
    migrationText: document.getElementById("migrationText").value,
    e2eText: document.getElementById("e2eText").value,
    appSettingsText: document.getElementById("appSettingsText").value,
    webConfigText: document.getElementById("webConfigText").value,
    pasteGridRows: getGridRowsData(),
    crossSiteV: 2, // drafts saved before this had Cross-Site defaulted to "Yes"; don't restore those
  };
  SITES.forEach(site => {
    const card = document.querySelector(`[data-site-card][data-site="${site}"]`);
    if (!card) return;
    const v = getSiteFormValues(site);
    state.siteDetails[site] = { ...v, pasteText: card.querySelector("[data-paste-details]").value };
  });
  Object.keys(SECTION_CONFIG).forEach(sec => {
    state.sections[sec] = collectRows(sec).map(r => ({ ...r.data, sites: r.sites, parsedSites: r.parsedSites, gridRec: r.gridRec }));
  });
  return state;
}

function restoreFormState(state) {
  if (!state) return;
  document.querySelectorAll('input[name="site"]').forEach(cb => {
    cb.checked = (state.sites || []).includes(cb.value);
  });
  updateSiteDetailVisibility();

  SITES.forEach(site => {
    const d = state.siteDetails && state.siteDetails[site];
    const card = document.querySelector(`[data-site-card][data-site="${site}"]`);
    if (!d || !card) return;
    card.querySelector("[data-paste-details]").value = d.pasteText || "";
    card.querySelector('[data-field="cdVersion"]').value = d.cdVersionRaw || "";
    card.querySelector('[data-field="productVersion"]').value = d.productVersion || "";
    card.querySelector('[data-field="fxVersion"]').value = d.fxVersion || "";
    card.querySelector('[data-field="releaseDate"]').value = d.releaseDateIso || "";
    if (d.releaseType) card.querySelector('[data-field="releaseType"]').value = d.releaseType;
    if (d.hotfix) card.querySelector('[data-field="hotfix"]').value = d.hotfix;
    card.querySelector('[data-field="crossSite"]').value = (state.crossSiteV === 2 && d.crossSite) ? d.crossSite : "";
    RRP_PACKAGES.forEach(pkg => {
      const sel = card.querySelector(`[data-rrp="${pkg.key}"]`);
      if (sel) sel.checked = !!(d.rrp && d.rrp[pkg.key] === "Yes");
    });
    // Restored data is user-confirmed (from a save), not a fresh unverified parse
    card.querySelectorAll(".field.auto-filled, .rrp-field.auto-filled").forEach(el => el.classList.remove("auto-filled"));
  });

  Object.keys(SECTION_CONFIG).forEach(sec => {
    const container = document.getElementById(`${sec}-rows`);
    container.innerHTML = "";
    (state.sections && state.sections[sec] || []).forEach(rec => addRowWithData(sec, rec, false));
  });

  document.getElementById("migrationText").value = state.migrationText || "";
  document.getElementById("e2eText").value = state.e2eText || "";
  document.getElementById("appSettingsText").value = state.appSettingsText || "";
  document.getElementById("webConfigText").value = state.webConfigText || "";
  if (state.pasteGridRows) setGridRowsData(state.pasteGridRows);
  else initGrid();

  sortAllSectionsByPriority();
  updateAllSectionCollapseStates();
  renderSummary();
  validateForm();
  renderTsrTotalsPreview();
}

function onSaveDraft() {
  const state = serializeFormState();
  const firstSite = state.sites[0];
  const version = sanitizeForFilename((firstSite && state.siteDetails[firstSite] && state.siteDetails[firstSite].cdVersionRaw) || "draft");
  const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
  saveAs(blob, `Release Notes Draft ${version}.json`);
}

async function onLoadDraftFile(e) {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const state = JSON.parse(text);
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("not a draft");
    if (window.frngRoomActive && !confirm("A shared sheet is open. Loading a draft replaces the grid for everyone in it. Continue?")) return;
    const snapshot = serializeFormState();
    try { restoreFormState(state); } catch (restoreErr) { restoreFormState(snapshot); throw restoreErr; }
    const statusEl = document.getElementById("statusMsg");
    statusEl.className = "status-msg ok";
    statusEl.textContent = `Loaded draft from ${file.name}.`;
  } catch (err) {
    console.error(err);
    alert("Couldn't read that draft file — is it a JSON file saved from this app?");
  } finally {
    e.target.value = "";
  }
}

// ---------- Live summary ----------

function renderSummary() {
  const panel = document.getElementById("summaryPanel");
  if (!panel) return;
  const sites = getSelectedSites();
  if (sites.length === 0) {
    panel.innerHTML = `<p class="hint">Pick at least one site above to see a summary here.</p>`;
    return;
  }
  const sections = {
    bizconfig: collectRows("bizconfig"),
    req: collectRows("req"),
    tasks: collectRows("tasks"),
    cdd: collectRows("cdd"),
  };
  let html = "";
  sites.forEach(site => {
    const v = getSiteFormValues(site);
    const counts = {};
    Object.keys(sections).forEach(k => { counts[k] = sections[k].filter(r => r.sites.includes(site)).length; });
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    html += `
      <div class="summary-site">
        <div class="summary-site-name">${escapeHtml(site)}</div>
        <div class="summary-meta">${escapeHtml(v.cdVersionRaw || "no version yet")} &middot; ${escapeHtml(v.releaseDateIso || "no date yet")} &middot; ${escapeHtml(v.releaseType || "")} &middot; Hotfix ${escapeHtml(v.hotfix || "No")}</div>
        <div class="summary-counts">${counts.bizconfig} Business Config &middot; ${counts.req} Requirements &middot; ${counts.tasks} Tasks &middot; ${counts.cdd} Defects
          ${total === 0 ? '<span class="summary-empty-note">— no tickets</span>' : ""}
        </div>
      </div>`;
  });
  panel.innerHTML = html;
}
