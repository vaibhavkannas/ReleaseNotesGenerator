/* Excel mode for the ticket grid (opt-in).
 *
 * Off by default: with the "Excel mode" checkbox off, nothing in here does
 * anything and the grid behaves exactly as before. When it is switched on the
 * grid gets spreadsheet-style editing: click to select, drag to select a range,
 * arrow keys / Tab / Enter to move, type to replace, F2 to edit, copy / cut /
 * paste of ranges, fill down / right and a fill handle, undo / redo, dropdowns
 * for fixed-value columns, sort, filters, column resizing, frozen first
 * columns and a right-click row menu.
 *
 * It works on the same cells as the old grid (td[contenteditable] in
 * #pasteGridBody) and uses the same data functions from app.js
 * (getGridRowsData, setGridRowsData, addGridRow, createGridRow,
 * handleGridPaste, scheduleFormChangeHandlers), so everything downstream
 * (Parse, Copy grid, Jira import, needs-input highlight) is untouched.
 */
(function () {
  "use strict";

  var LS_MODE = "frng_xl_mode";
  var LS_SEEN = "frng_xl_seen";
  var NCOLS = GRID_COLUMNS.length;
  var DEFAULT_WIDTHS = {
    issueType: 120, key: 110, summary: 340, priority: 100, targetSection: 190, subType: 130,
    datafix: 90, sites: 150, numTestCases: 105, testCasesPassed: 90, testCasesFailed: 90,
    comments: 240, baSpoc: 150
  };
  var ACTION_W = 34;

  // Fixed-value columns get a dropdown (typing a different value is still allowed).
  var LISTS = {
    issueType: { opts: ["Requirement", "Task", "Bug", "Change Request"] },
    priority: { opts: ["Critical", "Highest", "High", "Medium", "Low", "Lowest"] },
    targetSection: { opts: Object.keys(SECTION_LABELS).map(function (k) { return SECTION_LABELS[k]; }) },
    subType: { opts: ["RBS", "EBC", "Portfolio Config", "User Config"] },
    datafix: { opts: ["Yes", "No"] },
    sites: { multi: true, opts: ["Core", "PP", "CP"] }
  };

  var on = false;
  var table, body, scroller, bar, toggle, helpBtn, help, filterRow, colgroup, widths = [];
  var act = { r: 0, c: 0 };   // active cell (has the keyboard focus)
  var ext = { r: 0, c: 0 };   // other corner of the selected range
  var editing = false, origText = "";
  var dragging = false, fillDrag = null;
  var hist = [], hi = -1;
  var sortState = { col: "", dir: 1 };
  var filters = {}, search = "";
  var pop = null;

  // ---------- small helpers ----------
  function rows() { return Array.prototype.slice.call(body.children); }
  function visible(tr) { return !tr.classList.contains("xl-hidden"); }
  function cellAt(r, c) { var tr = rows()[r]; return tr ? tr.children[c] || null : null; }
  function dataCell(el) {
    var td = el && el.closest ? el.closest("td[data-col]") : null;
    return td && td.parentNode && td.parentNode.parentNode === body ? td : null;
  }
  function posOf(td) {
    var tr = td.parentNode;
    return { r: rows().indexOf(tr), c: Array.prototype.indexOf.call(tr.children, td) };
  }
  function rect() {
    return {
      r1: Math.min(act.r, ext.r), r2: Math.max(act.r, ext.r),
      c1: Math.min(act.c, ext.c), c2: Math.max(act.c, ext.c)
    };
  }
  function hasRange() { return act.r !== ext.r || act.c !== ext.c; }
  function clamp() {
    var n = rows().length;
    [act, ext].forEach(function (p) {
      p.r = Math.max(0, Math.min(p.r, n - 1));
      p.c = Math.max(0, Math.min(p.c, NCOLS - 1));
    });
  }
  function eachCell(fn) {
    var rs = rows(), rc = rect();
    for (var r = rc.r1; r <= rc.r2; r++) {
      var tr = rs[r];
      if (!tr || !visible(tr)) continue;
      for (var c = rc.c1; c <= rc.c2; c++) {
        var td = tr.children[c];
        if (td && td.hasAttribute("contenteditable")) fn(td, r, c);
      }
    }
  }
  function cleanText(s) { return String(s).replace(/[\t\r\n]+/g, " "); }
  function changed() { commit(); scheduleFormChangeHandlers(); }

  // ---------- history (undo / redo) ----------
  function snap() { return JSON.stringify(getGridRowsData()); }
  function commit() {
    if (!on) return;
    var s = snap();
    if (hi >= 0 && hist[hi] === s) return;
    hist.length = hi + 1;
    hist.push(s);
    if (hist.length > 100) hist.shift();
    hi = hist.length - 1;
    updateBar();
  }
  function restore(i) {
    if (i < 0 || i >= hist.length) return;
    if (window.frngRoomActive) return; // undo rebuilds every row, which would disturb everyone in a shared room
    finishEdit(false);
    hi = i;
    setGridRowsData(JSON.parse(hist[i]));
    applyFilters();
    render();
    scheduleFormChangeHandlers();
    var td = cellAt(act.r, act.c);
    if (td) focusCell(td);
    updateBar();
  }
  function undo() { restore(hi - 1); }
  function redo() { restore(hi + 1); }

  // ---------- selection rendering ----------
  function render() {
    if (!on) return;
    Array.prototype.forEach.call(table.querySelectorAll(".xl-sel,.xl-active,.xl-br,.xl-list"), function (n) {
      n.classList.remove("xl-sel", "xl-active", "xl-br", "xl-list");
    });
    var rs = rows();
    if (!rs.length) return;
    clamp();
    var rc = rect(), lastVisible = -1;
    for (var r = rc.r1; r <= rc.r2; r++) {
      var tr = rs[r];
      if (!tr || !visible(tr)) continue;
      lastVisible = r;
      for (var c = rc.c1; c <= rc.c2; c++) {
        if (tr.children[c]) tr.children[c].classList.add("xl-sel");
      }
    }
    var a = cellAt(act.r, act.c);
    if (a) {
      a.classList.add("xl-active");
      if (LISTS[a.dataset.col]) a.classList.add("xl-list");
    }
    if (lastVisible >= 0) {
      var br = rs[lastVisible].children[rc.c2];
      if (br) br.classList.add("xl-br");
    }
    updateBar();
  }
  function focusCell(td) {
    if (!td) return;
    if (document.activeElement !== td) td.focus({ preventScroll: true });
    var sel = window.getSelection(), rg = document.createRange();
    rg.selectNodeContents(td);
    sel.removeAllRanges();
    sel.addRange(rg);
    if (td.scrollIntoView) td.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  function goTo(r, c, extend) {
    var p = { r: r, c: c };
    if (extend) ext = p; else { act = p; ext = { r: r, c: c }; }
    render();
    if (!extend) focusCell(cellAt(act.r, act.c));
    else if (cellAt(ext.r, ext.c) && cellAt(ext.r, ext.c).scrollIntoView) cellAt(ext.r, ext.c).scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  function nextVisible(r, step) {
    var rs = rows(), n = r + step;
    while (n >= 0 && n < rs.length && !visible(rs[n])) n += step;
    return n;
  }
  function move(dr, dc, extend, allowAdd) {
    var base = extend ? ext : act, r = base.r, c = base.c + dc;
    c = Math.max(0, Math.min(c, NCOLS - 1));
    var steps = Math.abs(dr), step = dr > 0 ? 1 : -1;
    while (steps-- > 0) {
      var n = nextVisible(r, step);
      if (n < 0) break;
      if (n >= rows().length) {
        if (!allowAdd) break;
        addGridRow(false);
        n = rows().length - 1;
      }
      r = n;
    }
    goTo(r, c, extend);
  }
  function tabMove(back) {
    var r = act.r, c = act.c;
    if (!back) {
      if (c < NCOLS - 1) { goTo(r, c + 1, false); return; }
      var n = nextVisible(r, 1);
      if (n >= rows().length) { addGridRow(false); n = rows().length - 1; }
      goTo(n, 0, false);
    } else {
      if (c > 0) { goTo(r, c - 1, false); return; }
      var p = nextVisible(r, -1);
      if (p < 0) return;
      goTo(p, NCOLS - 1, false);
    }
  }

  // ---------- editing ----------
  function beginEdit(caretAtEnd) {
    if (editing) return;
    var td = cellAt(act.r, act.c);
    if (!td) return;
    editing = true;
    origText = td.textContent;
    td.classList.add("xl-editing");
    closePop();
    if (caretAtEnd) {
      var sel = window.getSelection(), rg = document.createRange();
      rg.selectNodeContents(td);
      rg.collapse(false);
      sel.removeAllRanges();
      sel.addRange(rg);
    }
  }
  function finishEdit(keep) {
    if (!editing) return;
    editing = false;
    var td = cellAt(act.r, act.c);
    if (!td) return;
    td.classList.remove("xl-editing");
    if (keep) {
      var t = cleanText(td.textContent).trim();
      if (td.textContent !== t) td.textContent = t;
      changed();
    } else if (td.textContent !== origText) {
      td.textContent = origText;
      scheduleFormChangeHandlers();
    }
  }

  // ---------- range operations ----------
  function rangeText() {
    var lines = [], rs = rows(), rc = rect();
    for (var r = rc.r1; r <= rc.r2; r++) {
      if (!visible(rs[r])) continue;
      var cells = [];
      for (var c = rc.c1; c <= rc.c2; c++) cells.push(cleanText(rs[r].children[c].textContent).trim());
      lines.push(cells.join("\t"));
    }
    return lines.join("\r\n");
  }
  function clearRange() {
    if (window.frngRoomActive) {
      // clearing many filled cells in a shared sheet empties them for everyone, with no undo
      var filled = 0;
      eachCell(function (td) { if ((td.textContent || "").trim()) filled++; });
      if (filled > 5 && !window.confirm("Clear " + filled + " cells that have data? This also clears them for everyone in the shared sheet, and it cannot be undone.")) return;
    }
    eachCell(function (td) { td.textContent = ""; });
    changed();
  }
  function fillDown() {
    var rs = rows(), rc = rect();
    if (rc.r1 === rc.r2) {
      var above = nextVisible(rc.r1, -1);
      if (above < 0) return;
      for (var c = rc.c1; c <= rc.c2; c++) rs[rc.r1].children[c].textContent = rs[above].children[c].textContent;
    } else {
      var fr = rc.r1;
      while (fr <= rc.r2 && !visible(rs[fr])) fr++; // source row must be one the user can see
      if (fr > rc.r2) return;
      var first = rs[fr];
      for (var r = fr + 1; r <= rc.r2; r++) {
        if (!visible(rs[r])) continue;
        for (var c2 = rc.c1; c2 <= rc.c2; c2++) rs[r].children[c2].textContent = first.children[c2].textContent;
      }
    }
    changed();
  }
  function fillRight() {
    var rs = rows(), rc = rect();
    var srcC = rc.c1 === rc.c2 ? rc.c1 - 1 : rc.c1;
    if (srcC < 0) return;
    for (var r = rc.r1; r <= rc.r2; r++) {
      if (!visible(rs[r])) continue;
      for (var c = (rc.c1 === rc.c2 ? rc.c1 : rc.c1 + 1); c <= rc.c2; c++) rs[r].children[c].textContent = rs[r].children[srcC].textContent;
    }
    changed();
  }
  function applyFill(src, to) {
    var rs = rows(), srcRows = [], r, c;
    for (r = src.r1; r <= src.r2; r++) if (rs[r] && visible(rs[r])) srcRows.push(rs[r]);
    if (!srcRows.length || to < 0 || to >= rs.length) return;
    var i = 0;
    if (to > src.r2) {
      for (r = src.r2 + 1; r <= to; r++) {
        if (!visible(rs[r])) continue;
        var s = srcRows[i % srcRows.length];
        for (c = src.c1; c <= src.c2; c++) rs[r].children[c].textContent = s.children[c].textContent;
        i++;
      }
    } else if (to < src.r1) {
      for (r = src.r1 - 1; r >= to; r--) {
        if (!visible(rs[r])) continue;
        var s2 = srcRows[srcRows.length - 1 - (i % srcRows.length)];
        for (c = src.c1; c <= src.c2; c++) rs[r].children[c].textContent = s2.children[c].textContent;
        i++;
      }
    }
    changed();
  }
  function insertRow(above) {
    var rs = rows(), rc = rect();
    var tr = createGridRow();
    var ref = above ? rs[rc.r1] : rs[rc.r2 + 1] || null;
    body.insertBefore(tr, ref);
    var idx = rows().indexOf(tr);
    act = { r: idx, c: act.c }; ext = { r: idx, c: act.c };
    render();
    focusCell(cellAt(act.r, act.c));
    changed();
  }
  function deleteRows() {
    var rs = rows(), rc = rect(), removed = 0;
    if (window.frngRoomActive) {
      var withData = 0;
      for (var q = rc.r1; q <= rc.r2; q++) if (rs[q] && visible(rs[q]) && Array.prototype.some.call(rs[q].children, function (td) { return td.isContentEditable && (td.textContent || "").trim(); })) withData++;
      if (withData && !window.confirm("Delete " + withData + " row" + (withData === 1 ? "" : "s") + " with data? This also removes " + (withData === 1 ? "it" : "them") + " for everyone in the shared sheet. It cannot be undone.")) return 0;
    }
    for (var r = rc.r1; r <= rc.r2; r++) if (rs[r] && visible(rs[r])) { rs[r].remove(); removed++; }
    while (body.children.length < GRID_MIN_ROWS) addGridRow(false);
    var n = Math.min(rc.r1, body.children.length - 1);
    act = { r: n, c: act.c }; ext = { r: n, c: act.c };
    render();
    focusCell(cellAt(act.r, act.c));
    changed();
    return removed;
  }

  // ---------- sort / filter ----------
  function sortBy(col) {
    var ci = GRID_COLUMNS.indexOf(col);
    if (ci < 0 || window.frngRoomGuest) return; // sorting in a shared sheet would reorder it for everyone
    sortState.dir = sortState.col === col ? -sortState.dir : 1;
    sortState.col = col;
    var activeTr = cellAt(act.r, act.c) ? cellAt(act.r, act.c).parentNode : null;
    var keyed = rows().map(function (tr, i) { return { tr: tr, i: i, v: (tr.children[ci].textContent || "").trim() }; });
    keyed.sort(function (a, b) {
      if (!a.v !== !b.v) return a.v ? -1 : 1;           // blanks always last
      if (!a.v) return a.i - b.i;
      var cmp = col === "priority"
        ? priorityRank(a.v) - priorityRank(b.v)
        : a.v.localeCompare(b.v, undefined, { numeric: true, sensitivity: "base" });
      return cmp ? cmp * sortState.dir : a.i - b.i;
    });
    keyed.forEach(function (k) { body.appendChild(k.tr); });
    if (activeTr) {
      var idx = rows().indexOf(activeTr);
      act = { r: idx, c: act.c }; ext = { r: idx, c: act.c };
      render();
      focusCell(cellAt(act.r, act.c));
    }
    markSort();
    changed();
  }
  function markSort() {
    Array.prototype.forEach.call(table.querySelectorAll("thead tr:first-child th"), function (th) {
      if (th.dataset.col === sortState.col) th.dataset.sort = String(sortState.dir);
      else th.removeAttribute("data-sort");
    });
  }
  function applyFilters() {
    var q = search.trim().toLowerCase(), shown = 0, all = 0;
    rows().forEach(function (tr) {
      all++;
      var ok = true;
      if (on) {
        GRID_COLUMNS.forEach(function (col, i) {
          var f = (filters[col] || "").trim().toLowerCase();
          if (f && tr.children[i].textContent.toLowerCase().indexOf(f) < 0) ok = false;
        });
        if (ok && q) {
          var all2 = GRID_COLUMNS.map(function (col, i) { return tr.children[i].textContent; }).join(" ").toLowerCase();
          if (all2.indexOf(q) < 0) ok = false;
        }
      }
      // the shared sheet can hide rows that are not this guest's (see shared-room.js)
      if (ok && typeof window.frngRowHidden === "function" && window.frngRowHidden(tr)) ok = false;
      tr.classList.toggle("xl-hidden", !ok);
      if (ok) shown++;
    });
    updateBar(shown, all);
  }
  window.frngRefilter = function () {
    if (on) { applyFilters(); render(); return; }
    // plain mode: still hide rows that are not this guest's
    rows().forEach(function (tr) { tr.classList.toggle("xl-hidden", typeof window.frngRowHidden === "function" && !!window.frngRowHidden(tr)); });
  };
  function clearFilters() {
    filters = {}; search = "";
    if (filterRow) Array.prototype.forEach.call(filterRow.querySelectorAll("input"), function (i) { i.value = ""; });
    var s = bar && bar.querySelector(".xl-search");
    if (s) s.value = "";
    applyFilters();
    render();
  }

  // ---------- pop-up menus (dropdown lists + right-click menu) ----------
  function closePop() { if (pop) { pop.remove(); pop = null; } }
  function placePop(x, y) {
    document.body.appendChild(pop);
    var w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.left = Math.max(4, Math.min(x, window.innerWidth - w - 8)) + "px";
    var top = y + h > window.innerHeight - 8 ? Math.max(4, y - h - 24) : y;
    pop.style.top = top + "px";
  }
  function newPop() {
    closePop();
    pop = document.createElement("div");
    pop.className = "xl-pop";
    pop.addEventListener("mousedown", function (e) { e.preventDefault(); });
    return pop;
  }
  function showMenu(x, y, items) {
    newPop();
    items.forEach(function (it) {
      if (it === "-") { var hr = document.createElement("div"); hr.className = "xl-pop-sep"; pop.appendChild(hr); return; }
      var b = document.createElement("button");
      b.type = "button"; b.textContent = it.label;
      b.addEventListener("click", function () { closePop(); it.fn(); });
      pop.appendChild(b);
    });
    placePop(x, y);
  }
  function setCellValue(td, v) {
    td.textContent = v;
    closePop();
    changed();
    render();
    focusCell(td);
  }
  function openList(td) {
    var def = LISTS[td.dataset.col];
    if (!def) return;
    var rc = td.getBoundingClientRect();
    newPop();
    if (!def.multi) {
      def.opts.forEach(function (o) {
        var b = document.createElement("button");
        b.type = "button"; b.textContent = o;
        if (td.textContent.trim().toLowerCase() === o.toLowerCase()) b.className = "xl-pop-on";
        b.addEventListener("click", function () { setCellValue(td, o); });
        pop.appendChild(b);
      });
      var clr = document.createElement("button");
      clr.type = "button"; clr.textContent = "(clear)"; clr.className = "xl-pop-clear";
      clr.addEventListener("click", function () { setCellValue(td, ""); });
      pop.appendChild(clr);
    } else {
      var cur = parseSitesToken(td.textContent).map(function (s) { return s === "Partner Portal" ? "PP" : s === "Customer Portal" ? "CP" : "Core"; });
      var boxes = def.opts.map(function (o) {
        var lab = document.createElement("label");
        var cb = document.createElement("input");
        cb.type = "checkbox"; cb.checked = cur.indexOf(o) >= 0; cb.value = o;
        lab.appendChild(cb);
        lab.appendChild(document.createTextNode(" " + (o === "PP" ? "Partner Portal (PP)" : o === "CP" ? "Customer Portal (CP)" : "Core")));
        pop.appendChild(lab);
        return cb;
      });
      var ok = document.createElement("button");
      ok.type = "button"; ok.textContent = "Apply"; ok.className = "xl-pop-apply";
      ok.addEventListener("click", function () {
        setCellValue(td, boxes.filter(function (b) { return b.checked; }).map(function (b) { return b.value; }).join(", "));
      });
      pop.appendChild(ok);
    }
    placePop(rc.left, rc.bottom + 2);
  }

  // ---------- toolbar / headers ----------
  function updateBar(shown, all) {
    if (!bar) return;
    var u = bar.querySelector('[data-act="undo"]'), r = bar.querySelector('[data-act="redo"]');
    if (u) u.disabled = hi <= 0;
    if (r) r.disabled = hi >= hist.length - 1;
    var cnt = bar.querySelector(".xl-count");
    if (cnt) {
      if (shown === undefined) {
        var rs = rows(); all = rs.length; shown = rs.filter(visible).length;
      }
      cnt.textContent = shown < all ? "Showing " + shown + " of " + all + " rows" : "";
    }
  }
  function buildBar() {
    bar = document.createElement("div");
    bar.className = "xl-bar";
    bar.hidden = true;
    bar.innerHTML =
      '<button type="button" data-act="undo" title="Undo (Ctrl+Z)">↶ Undo</button>' +
      '<button type="button" data-act="redo" title="Redo (Ctrl+Y)">↷ Redo</button>' +
      '<span class="xl-sep"></span>' +
      '<button type="button" data-act="insert" title="Insert a row below the selection">+ Insert row</button>' +
      '<button type="button" data-act="delete" title="Delete the selected rows">Delete row(s)</button>' +
      '<button type="button" data-act="fill" title="Copy the top cell down (Ctrl+D)">Fill down</button>' +
      '<span class="xl-sep"></span>' +
      '<input type="search" class="xl-search" placeholder="Search all columns…" aria-label="Search all columns">' +
      '<button type="button" data-act="clearfilters">Clear filters</button>' +
      '<span class="xl-count"></span>';
    scroller.parentNode.insertBefore(bar, scroller);
    bar.addEventListener("mousedown", function (e) { if (e.target.tagName === "BUTTON") e.preventDefault(); });
    bar.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-act]");
      if (!b || b.disabled) return;
      var a = b.dataset.act;
      if (a === "undo") undo();
      else if (a === "redo") redo();
      else if (a === "insert") insertRow(false);
      else if (a === "delete") deleteRows();
      else if (a === "fill") fillDown();
      else if (a === "clearfilters") clearFilters();
    });
    bar.querySelector(".xl-search").addEventListener("input", function (e) {
      search = e.target.value;
      applyFilters();
    });
  }
  function buildFilterRow() {
    var headRow = table.querySelector("thead tr");
    filterRow = document.createElement("tr");
    filterRow.className = "xl-filter-row";
    GRID_COLUMNS.forEach(function (col) {
      var th = document.createElement("th");
      var inp = document.createElement("input");
      inp.type = "text"; inp.placeholder = "filter"; inp.setAttribute("aria-label", "Filter " + col);
      inp.addEventListener("input", function () { filters[col] = inp.value; applyFilters(); });
      th.appendChild(inp);
      filterRow.appendChild(th);
    });
    filterRow.appendChild(document.createElement("th"));
    headRow.parentNode.appendChild(filterRow);
  }
  function setHeadHeight() {
    var th = table.querySelector("thead tr:first-child th");
    if (th) table.style.setProperty("--xl-head-h", th.offsetHeight + "px");
  }
  function setWidths() {
    var total = widths.reduce(function (a, b) { return a + b; }, 0);
    table.style.width = total + "px";
    table.style.minWidth = "0";
    table.style.setProperty("--xl-w0", widths[0] + "px");
    if (colgroup) Array.prototype.forEach.call(colgroup.children, function (col, i) { col.style.width = widths[i] + "px"; });
  }
  function buildCols() {
    widths = GRID_COLUMNS.map(function (c) { return DEFAULT_WIDTHS[c] || 110; });
    widths.push(ACTION_W);
    colgroup = document.createElement("colgroup");
    widths.forEach(function () { colgroup.appendChild(document.createElement("col")); });
    table.insertBefore(colgroup, table.firstChild);
    table.style.tableLayout = "fixed";
    setWidths();
    var ths = table.querySelectorAll("thead tr:first-child th");
    Array.prototype.forEach.call(ths, function (th, i) {
      if (i >= NCOLS || th.querySelector(".xl-rs")) return;
      var h = document.createElement("span");
      h.className = "xl-rs"; h.dataset.i = i;
      th.appendChild(h);
    });
    setHeadHeight();
  }
  function dropCols() {
    if (colgroup) { colgroup.remove(); colgroup = null; }
    table.style.tableLayout = ""; table.style.width = ""; table.style.minWidth = "";
    table.style.removeProperty("--xl-w0"); table.style.removeProperty("--xl-head-h");
    Array.prototype.forEach.call(table.querySelectorAll(".xl-rs"), function (h) { h.remove(); });
  }

  // ---------- mode switch ----------
  function setMode(v) {
    if (v === on) return;
    if (!v) {
      finishEdit(true);
      closePop();
    }
    on = v;
    table.classList.toggle("xl-on", v);
    scroller.classList.toggle("xl-on", v);
    bar.hidden = !v;
    helpBtn.hidden = !v;
    if (!v) {
      help.hidden = true;
      dropCols();
      Array.prototype.forEach.call(table.querySelectorAll(".xl-sel,.xl-active,.xl-br,.xl-list,.xl-editing"), function (n) {
        n.classList.remove("xl-sel", "xl-active", "xl-br", "xl-list", "xl-editing");
      });
      rows().forEach(function (tr) { tr.classList.remove("xl-hidden"); });
      sortState = { col: "", dir: 1 };
      markSort();
      return;
    }
    buildCols();
    hist = []; hi = -1;
    commit();
    act = { r: 0, c: 0 }; ext = { r: 0, c: 0 };
    applyFilters();
    render();
    var seen = false;
    try { seen = localStorage.getItem(LS_SEEN) === "1"; localStorage.setItem(LS_SEEN, "1"); } catch (e) {}
  }

  // ---------- keyboard ----------
  function onKeyDown(e) {
    if (!on) return;
    var td = dataCell(e.target);
    if (!td) return;
    var ctrl = e.ctrlKey || e.metaKey, k = e.key;

    if (editing) {
      if (k === "Enter") { e.preventDefault(); finishEdit(true); move(e.shiftKey ? -1 : 1, 0, false, true); }
      else if (k === "Tab") { e.preventDefault(); finishEdit(true); tabMove(e.shiftKey); }
      else if (k === "Escape") { e.preventDefault(); finishEdit(false); focusCell(td); }
      else if (k === "ArrowDown" && !e.altKey) { e.preventDefault(); finishEdit(true); move(1, 0, false, false); }
      else if (k === "ArrowUp") { e.preventDefault(); finishEdit(true); move(-1, 0, false, false); }
      else if (k === "ArrowDown" && e.altKey && LISTS[td.dataset.col]) { e.preventDefault(); finishEdit(true); openList(td); }
      else if (ctrl && (k === "z" || k === "Z")) { e.preventDefault(); finishEdit(false); focusCell(td); }
      else if (ctrl && (k === "b" || k === "i" || k === "u" || k === "B" || k === "I" || k === "U")) e.preventDefault();
      return;
    }

    // Ready mode (cell selected, not being typed in)
    if (ctrl && !e.altKey) {
      var lk = k.toLowerCase();
      if (lk === "z") { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
      if (lk === "y") { e.preventDefault(); redo(); return; }
      if (lk === "d") { e.preventDefault(); fillDown(); return; }
      if (lk === "r") { e.preventDefault(); fillRight(); return; }
      if (lk === "a") { e.preventDefault(); act = { r: 0, c: 0 }; ext = { r: rows().length - 1, c: NCOLS - 1 }; render(); focusCell(cellAt(0, 0)); return; }
      if (lk === "b" || lk === "i" || lk === "u") { e.preventDefault(); return; }
      if (lk === "c" || lk === "x" || lk === "v") return; // clipboard events handle these
      if (k === "Home") { e.preventDefault(); goTo(0, 0, e.shiftKey); return; }
      if (k === "End") { e.preventDefault(); goTo(rows().length - 1, NCOLS - 1, e.shiftKey); return; }
      if (k === "ArrowUp") { e.preventDefault(); goTo(0, (e.shiftKey ? ext : act).c, e.shiftKey); return; }
      if (k === "ArrowDown") { e.preventDefault(); goTo(rows().length - 1, (e.shiftKey ? ext : act).c, e.shiftKey); return; }
      if (k === "ArrowLeft") { e.preventDefault(); goTo((e.shiftKey ? ext : act).r, 0, e.shiftKey); return; }
      if (k === "ArrowRight") { e.preventDefault(); goTo((e.shiftKey ? ext : act).r, NCOLS - 1, e.shiftKey); return; }
      return;
    }
    switch (k) {
      case "ArrowUp": e.preventDefault(); move(-1, 0, e.shiftKey, false); return;
      case "ArrowDown":
        e.preventDefault();
        if (e.altKey && LISTS[td.dataset.col]) openList(td); else move(1, 0, e.shiftKey, false);
        return;
      case "ArrowLeft": e.preventDefault(); move(0, -1, e.shiftKey, false); return;
      case "ArrowRight": e.preventDefault(); move(0, 1, e.shiftKey, false); return;
      case "Tab": e.preventDefault(); tabMove(e.shiftKey); return;
      case "Enter": e.preventDefault(); move(e.shiftKey ? -1 : 1, 0, false, true); return;
      case "Home": e.preventDefault(); goTo(act.r, 0, e.shiftKey); return;
      case "End": e.preventDefault(); goTo(act.r, NCOLS - 1, e.shiftKey); return;
      case "PageDown": e.preventDefault(); move(10, 0, e.shiftKey, false); return;
      case "PageUp": e.preventDefault(); move(-10, 0, e.shiftKey, false); return;
      case "Delete":
      case "Backspace": e.preventDefault(); clearRange(); return;
      case "F2": e.preventDefault(); beginEdit(true); return;
      case "F4": if (LISTS[td.dataset.col]) { e.preventDefault(); openList(td); } return;
      case "Escape": e.preventDefault(); closePop(); ext = { r: act.r, c: act.c }; render(); return;
      default:
        if (k.length === 1 && !e.altKey) {
          if (hasRange()) { ext = { r: act.r, c: act.c }; render(); } // typing replaces the active cell only
          beginEdit(false); // the browser then replaces the selected text with the typed key
        }
    }
  }

  // ---------- init ----------
  function init() {
    table = document.getElementById("pasteGrid");
    body = document.getElementById("pasteGridBody");
    toggle = document.getElementById("xlModeToggle");
    helpBtn = document.getElementById("xlHelpBtn");
    help = document.getElementById("xlHelp");
    if (!table || !body || !toggle || !helpBtn || !help) return;
    scroller = table.parentNode;
    buildBar();
    buildFilterRow();

    body.addEventListener("keydown", onKeyDown);

    body.addEventListener("mousedown", function (e) {
      if (!on || e.button !== 0) return;
      var td = dataCell(e.target);
      if (!td) return;
      var cur = cellAt(act.r, act.c);
      if (editing && cur === td) return; // let the caret be placed inside the cell being edited
      if (editing) finishEdit(true);
      e.preventDefault();
      var box = td.getBoundingClientRect();
      if (td.classList.contains("xl-br") && e.clientX > box.right - 11 && e.clientY > box.bottom - 11) {
        var rc = rect();
        fillDrag = { src: rc, to: rc.r2 };
        closePop();
        return;
      }
      if (cur === td && !hasRange() && LISTS[td.dataset.col] && e.clientX > box.right - 24) {
        if (pop) closePop(); else openList(td);
        return;
      }
      closePop();
      var p = posOf(td);
      if (e.shiftKey) ext = p; else { act = p; ext = { r: p.r, c: p.c }; }
      dragging = true;
      render();
      if (!e.shiftKey || cur !== cellAt(act.r, act.c)) focusCell(cellAt(act.r, act.c));
    });
    document.addEventListener("mousemove", function (e) {
      if (!on || (!dragging && !fillDrag)) return;
      var td = dataCell(e.target);
      if (!td) return;
      var p = posOf(td);
      if (fillDrag) {
        fillDrag.to = p.r;
        var s = fillDrag.src;
        act = { r: s.r1, c: s.c1 };
        ext = { r: Math.max(s.r2, p.r), c: s.c2 };
        if (p.r < s.r1) act = { r: p.r, c: s.c1 };
        render();
      } else if (p.r !== ext.r || p.c !== ext.c) {
        ext = p;
        render();
      }
    });
    document.addEventListener("mouseup", function () {
      dragging = false;
      if (fillDrag) {
        var f = fillDrag; fillDrag = null;
        applyFill(f.src, f.to);
        act = { r: f.src.r1, c: f.src.c1 };
        ext = { r: Math.max(f.src.r2, f.to), c: f.src.c2 };
        if (f.to < f.src.r1) { act = { r: f.to, c: f.src.c1 }; ext = { r: f.src.r2, c: f.src.c2 }; }
        render();
        focusCell(cellAt(act.r, act.c));
      }
    });
    body.addEventListener("dblclick", function (e) {
      if (!on) return;
      var td = dataCell(e.target);
      if (!td) return;
      e.preventDefault();
      beginEdit(true);
    });
    body.addEventListener("contextmenu", function (e) {
      if (!on) return;
      var td = dataCell(e.target);
      if (!td) return;
      e.preventDefault();
      finishEdit(true);
      var p = posOf(td), rc = rect();
      if (p.r < rc.r1 || p.r > rc.r2 || p.c < rc.c1 || p.c > rc.c2) {
        act = p; ext = { r: p.r, c: p.c };
        render();
        focusCell(td);
      }
      showMenu(e.clientX, e.clientY, [
        { label: "Insert row above", fn: function () { insertRow(true); } },
        { label: "Insert row below", fn: function () { insertRow(false); } },
        { label: "Delete row(s)", fn: deleteRows },
        "-",
        { label: "Fill down (Ctrl+D)", fn: fillDown },
        { label: "Clear cells", fn: clearRange },
        "-",
        { label: "Undo", fn: undo },
        { label: "Redo", fn: redo }
      ]);
    });
    body.addEventListener("focusin", function (e) {
      if (!on) return;
      var td = dataCell(e.target);
      if (!td || td === cellAt(act.r, act.c)) return;
      var p = posOf(td);
      act = p; ext = { r: p.r, c: p.c };
      render();
      focusCell(td);
    });
    body.addEventListener("focusout", function (e) {
      if (!on || !editing) return;
      var next = e.relatedTarget;
      if (next && next === cellAt(act.r, act.c)) return;
      finishEdit(true);
    });

    body.addEventListener("copy", function (e) {
      if (!on) return;
      if (editing && window.getSelection().toString() !== "") return; // normal text copy inside a cell
      e.preventDefault();
      e.clipboardData.setData("text/plain", rangeText());
    });
    body.addEventListener("cut", function (e) {
      if (!on) return;
      if (editing && window.getSelection().toString() !== "") return;
      e.preventDefault();
      e.clipboardData.setData("text/plain", rangeText());
      clearRange();
    });
    // Capture phase so this runs before the old paste handler in app.js.
    body.addEventListener("paste", function (e) {
      if (!on) return;
      var td = dataCell(e.target);
      var cb = e.clipboardData || window.clipboardData;
      var text = cb ? cb.getData("text/plain") : "";
      if (!td || !text) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      var rc = rect(), multi = hasRange();
      var one = text.replace(/\r?\n$/, "");
      if (multi && !editing && one.indexOf("\t") < 0 && one.indexOf("\n") < 0) {
        eachCell(function (c) { c.textContent = cleanCell(one); });
      } else {
        var start = editing || !multi ? td : cellAt(rc.r1, rc.c1);
        handleGridPaste({ target: start, clipboardData: { getData: function () { return text; } }, preventDefault: function () {} });
      }
      editing = false;
      Array.prototype.forEach.call(table.querySelectorAll(".xl-editing"), function (n) { n.classList.remove("xl-editing"); });
      changed();
      render();
      focusCell(cellAt(act.r, act.c));
    }, true);

    // headers: click = sort, drag edge = resize
    var headRow = table.querySelector("thead tr");
    headRow.addEventListener("click", function (e) {
      if (!on || e.target.classList.contains("xl-rs")) return;
      var th = e.target.closest("th[data-col]");
      if (th) sortBy(th.dataset.col);
    });
    headRow.addEventListener("mousedown", function (e) {
      if (!on || !e.target.classList.contains("xl-rs")) return;
      e.preventDefault();
      var i = +e.target.dataset.i, startX = e.clientX, startW = widths[i];
      function mv(ev) { widths[i] = Math.max(50, startW + ev.clientX - startX); setWidths(); }
      function up() { document.removeEventListener("mousemove", mv); document.removeEventListener("mouseup", up); setHeadHeight(); }
      document.addEventListener("mousemove", mv);
      document.addEventListener("mouseup", up);
    });

    document.addEventListener("mousedown", function (e) {
      if (pop && !pop.contains(e.target)) closePop();
    }, true);
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && pop) closePop(); });
    scroller.addEventListener("scroll", closePop);
    window.addEventListener("resize", function () { if (on) setHeadHeight(); });

    // Any change to the rows themselves (Jira import, Clear grid, example rows,
    // add / remove row) becomes one undo step.
    new MutationObserver(function () { if (on) { commit(); applyFilters(); render(); } }).observe(body, { childList: true });

    helpBtn.addEventListener("click", function () { help.hidden = !help.hidden; });
    var helpClose = help.querySelector("[data-xl-close]");
    if (helpClose) helpClose.addEventListener("click", function () { help.hidden = true; });
    toggle.addEventListener("change", function () {
      setMode(toggle.checked);
    });

    // Excel mode is always on. Adding ?plain=1 to the address opens the old plain grid
    // (a fallback if something misbehaves); nothing is remembered between visits.
    var saved = !/[?&]plain=1/.test(location.search);
    toggle.checked = saved;
    setMode(saved);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
