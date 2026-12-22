/* Extra helpers around the ticket grid. Plain buttons; none of this changes
 * how the grid or Parse works unless the person clicks it.
 *   - Download / Upload Excel (.xlsx) for the grid
 *   - "Missing details" report grouped by BA SPOC
 *   - checks before Parse (duplicate keys, unknown priority, unreadable Applies To)
 */
(function () {
  "use strict";

  var PRIORITIES = ["critical", "highest", "high", "medium", "low", "lowest"];

  function $(id) { return document.getElementById(id); }
  function status(msg, bad) {
    var el = $("pasteStatus");
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle("is-warn", !!bad);
  }
  function xmlEsc(s) {
    return String(s == null ? "" : s)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function colName(i) {
    var s = "";
    i++;
    while (i > 0) { var m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); }
    return s;
  }
  function dataRows() {
    return getGridRowsData().filter(function (r) { return r.some(function (c) { return (c || "").trim() !== ""; }); });
  }
  function idx(col) { return GRID_COLUMNS.indexOf(col); }

  // ---------- Download Excel ----------
  function buildSheetXml(rows) {
    var widths = [14, 14, 60, 11, 24, 16, 9, 22, 11, 9, 9, 40, 22];
    var cols = widths.map(function (w, i) { return '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>'; }).join("");
    var out = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
      '<cols>' + cols + '</cols><sheetData>';
    rows.forEach(function (row, r) {
      out += '<row r="' + (r + 1) + '">';
      row.forEach(function (v, c) {
        if (v === "" || v == null) return;
        out += '<c r="' + colName(c) + (r + 1) + '" t="inlineStr"' + (r === 0 ? ' s="1"' : "") + '><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>';
      });
      out += '</row>';
    });
    return out + '</sheetData></worksheet>';
  }
  function downloadExcel() {
    if (typeof JSZip === "undefined") { status("Excel export is not available (a script did not load). Use Copy grid instead.", true); return; }
    var rows = [GRID_HEADER_ROW.slice()].concat(getGridRowsData().filter(function (r) { return r.some(function (c) { return (c || "").trim() !== ""; }); }));
    if (rows.length < 2) { status("The grid is empty, nothing to download.", true); return; }
    var zip = new JSZip();
    zip.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
    zip.file("_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
    zip.file("xl/workbook.xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Tickets" sheetId="1" r:id="rId1"/></sheets></workbook>');
    zip.file("xl/_rels/workbook.xml.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
    zip.file("xl/styles.xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs></styleSheet>');
    zip.file("xl/worksheets/sheet1.xml", buildSheetXml(rows));
    zip.generateAsync({ type: "blob", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }).then(function (blob) {
      var d = new Date(), pad = function (n) { return (n < 10 ? "0" : "") + n; };
      var name = "Release_Notes_Tickets_" + d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + ".xlsx";
      if (typeof saveAs === "function") saveAs(blob, name);
      else {
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob); a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
      }
      status("Downloaded " + (rows.length - 1) + " ticket(s) as " + name + ".");
    }, function (e) { status("Could not create the Excel file: " + e.message, true); });
  }

  // ---------- Upload Excel ----------
  function xmlDoc(t) { return new DOMParser().parseFromString(t, "text/xml"); }
  function colIdx(ref) {
    var m = /^([A-Z]+)/.exec(ref || "");
    if (!m) return -1;
    var n = 0;
    for (var i = 0; i < m[1].length; i++) n = n * 26 + m[1].charCodeAt(i) - 64;
    return n - 1;
  }
  function readSheetRows(doc, shared) {
    var out = [], rs = doc.getElementsByTagName("row");
    for (var r = 0; r < rs.length; r++) {
      var cells = [], cs = rs[r].getElementsByTagName("c");
      for (var k = 0; k < cs.length; k++) {
        var c = cs[k], t = c.getAttribute("t"), ix = colIdx(c.getAttribute("r")), val = "";
        if (ix < 0) ix = cells.length;
        if (t === "inlineStr") {
          var ts = c.getElementsByTagName("t");
          for (var j = 0; j < ts.length; j++) val += ts[j].textContent;
        } else {
          var ve = c.getElementsByTagName("v")[0];
          val = ve ? ve.textContent : "";
          if (t === "s") val = shared[+val] || "";
        }
        cells[ix] = String(val).trim();
      }
      for (var f = 0; f < cells.length; f++) if (cells[f] === undefined) cells[f] = "";
      out.push(cells);
    }
    return out;
  }
  function readXlsx(buf) {
    return JSZip.loadAsync(buf).then(function (zip) {
      var get = function (p) { var f = zip.file(p); return f ? f.async("string") : Promise.resolve(null); };
      return Promise.all([get("xl/workbook.xml"), get("xl/_rels/workbook.xml.rels"), get("xl/sharedStrings.xml")]).then(function (r) {
        if (!r[0]) throw new Error("this is not an Excel (.xlsx) file");
        var rel = {}, shared = [], i, j;
        if (r[1]) { var rl = xmlDoc(r[1]).getElementsByTagName("Relationship"); for (i = 0; i < rl.length; i++) rel[rl[i].getAttribute("Id")] = rl[i].getAttribute("Target"); }
        if (r[2]) {
          var sis = xmlDoc(r[2]).getElementsByTagName("si");
          for (i = 0; i < sis.length; i++) { var ts = sis[i].getElementsByTagName("t"), s = ""; for (j = 0; j < ts.length; j++) s += ts[j].textContent; shared.push(s); }
        }
        var sheets = xmlDoc(r[0]).getElementsByTagName("sheet");
        if (!sheets.length) throw new Error("the file has no sheets");
        var target = rel[sheets[0].getAttribute("r:id")] || "worksheets/sheet1.xml";
        var path = target.charAt(0) === "/" ? target.slice(1) : "xl/" + target;
        return get(path).then(function (t) {
          if (!t) throw new Error("could not find the first sheet");
          return readSheetRows(xmlDoc(t), shared);
        });
      });
    });
  }
  function q(s) { return '"' + String(s == null ? "" : s).replace(/"/g, '""') + '"'; }
  function uploadExcel(file) {
    if (!file) return;
    if (typeof JSZip === "undefined") { status("Excel upload is not available (a script did not load).", true); return; }
    file.arrayBuffer().then(readXlsx).then(function (rows) {
      var width = rows.reduce(function (m, r) { return Math.max(m, r.length); }, 0);
      var text = rows.map(function (r) {
        var cells = [];
        for (var i = 0; i < width; i++) cells.push(q(r[i] || ""));
        return cells.join("\t");
      }).join("\n");
      var ok = importTsvIntoGrid(text, "the Excel file", "", { raw: true });
      if (ok === false) {
        if (!rows.length || !looksLikeHeader(rows[0].map(cleanCell))) status("Could not find the column headings in the first row of that file. Use a file saved with Download Excel.", true);
        else status("Upload cancelled.");
      }
    }).catch(function (e) { status("Could not read that file: " + (e && e.message ? e.message : e), true); });
  }

  // ---------- Missing details report ----------
  function trunc(s, n) { s = String(s || ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; }
  function buildMissingReport() {
    refreshGridNeedsInput();
    var trs = Array.prototype.slice.call($("pasteGridBody").children);
    var groups = {}, order = [], total = 0;
    trs.forEach(function (tr) {
      var missing = [];
      GRID_COLUMNS.forEach(function (c, i) { if (tr.children[i].classList.contains("needs-input")) missing.push(GRID_HEADER_ROW[i]); });
      if (!missing.length) return;
      var get = function (c) { return (tr.children[idx(c)].textContent || "").trim(); };
      var who = get("baSpoc") || "No BA SPOC assigned";
      if (!groups[who]) { groups[who] = []; order.push(who); }
      groups[who].push("- " + (get("key") || "(no key)") + (get("summary") ? " (" + trunc(get("summary"), 70) + ")" : "") + ": " + missing.join(", "));
      total++;
    });
    if (!total) return "Nothing is missing. All required cells are filled.";
    order.sort(function (a, b) {
      if (a === "No BA SPOC assigned") return 1;
      if (b === "No BA SPOC assigned") return -1;
      return a.localeCompare(b);
    });
    var out = "Release notes: details still needed (" + total + " ticket" + (total === 1 ? "" : "s") + ")\n";
    order.forEach(function (who) { out += "\n" + who + "\n" + groups[who].join("\n") + "\n"; });
    return out.trim();
  }
  function showModal(title, text) {
    var old = $("frngModal");
    if (old) old.remove();
    var wrap = document.createElement("div");
    wrap.id = "frngModal";
    wrap.className = "frng-modal";
    wrap.innerHTML = '<div class="frng-modal-box" role="dialog" aria-modal="true"><b></b><textarea readonly></textarea>' +
      '<div class="frng-modal-actions"><button type="button" class="btn btn-primary btn-sm" data-copy>Copy</button> <button type="button" class="btn btn-secondary btn-sm" data-close>Close</button></div></div>';
    wrap.querySelector("b").textContent = title;
    var ta = wrap.querySelector("textarea");
    ta.value = text;
    wrap.querySelector("[data-close]").addEventListener("click", function () { wrap.remove(); });
    wrap.addEventListener("mousedown", function (e) { if (e.target === wrap) wrap.remove(); });
    wrap.querySelector("[data-copy]").addEventListener("click", function (e) {
      ta.select();
      var btn = e.target;
      var done = function () { btn.textContent = "Copied"; };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { document.execCommand("copy"); done(); });
      else { document.execCommand("copy"); done(); }
    });
    document.body.appendChild(wrap);
    ta.focus();
  }

  // ---------- checks before Parse ----------
  function parseProblems() {
    var rows = dataRows(), problems = [], seen = {}, dup = {};
    var ki = idx("key"), pi = idx("priority"), si = idx("sites");
    var badPrio = [], badSites = [];
    rows.forEach(function (r) {
      var k = (r[ki] || "").trim().toUpperCase();
      if (k) { if (seen[k]) dup[k] = true; seen[k] = true; }
      var p = (r[pi] || "").trim();
      if (p && PRIORITIES.indexOf(p.toLowerCase()) < 0) badPrio.push((r[ki] || "(no key)") + " = " + p);
      var s = (r[si] || "").trim();
      if (s && !parseSitesToken(s).length) badSites.push((r[ki] || "(no key)") + " = " + s);
    });
    var d = Object.keys(dup);
    if (d.length) problems.push("Ticket key appears more than once: " + d.slice(0, 6).join(", ") + (d.length > 6 ? " …" : ""));
    if (badPrio.length) problems.push("Priority not recognised (use Critical, Highest, High, Medium, Low or Lowest): " + badPrio.slice(0, 4).join("; ") + (badPrio.length > 4 ? " …" : ""));
    if (badSites.length) problems.push("Applies To not understood (use Core, PP, CP): " + badSites.slice(0, 4).join("; ") + (badSites.length > 4 ? " …" : ""));
    return problems;
  }

  function init() {
    var dl = $("downloadGridBtn"), up = $("uploadGridBtn"), inp = $("uploadGridInput"), mr = $("missingReportBtn"), pb = $("parseBtn");
    if (!dl || !up || !inp || !mr || !pb) return;
    dl.addEventListener("click", downloadExcel);
    up.addEventListener("click", function () { inp.value = ""; inp.click(); });
    inp.addEventListener("change", function () { uploadExcel(inp.files && inp.files[0]); });
    var mm = $("moreMenu");
    if (mm) {
      mm.addEventListener("click", function (e) { if (e.target.closest("button")) mm.open = false; });
      document.addEventListener("click", function (e) { if (mm.open && !mm.contains(e.target)) mm.open = false; });
    }
    mr.addEventListener("click", function () { showModal("Details still needed", buildMissingReport()); });
    // Capture phase on the button itself runs before the Parse handler in app.js.
    pb.addEventListener("click", function (e) {
      var problems = parseProblems();
      if (!problems.length) return;
      if (!window.confirm("Please check before parsing:\n\n• " + problems.join("\n• ") + "\n\nParse anyway?")) {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    }, true);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
