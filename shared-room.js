/* Shared live sheet for the ticket grid (opt-in).
 *
 * Nothing here runs, and nothing is sent anywhere, until someone clicks
 * "Share live" or opens a link that contains #room=<id>. The Firebase scripts
 * are only loaded at that moment.
 *
 * Two kinds of people use a room:
 *   - the OWNER: the person who clicked "Share live". They keep the whole
 *     generator and see every change the others make.
 *   - GUESTS: everyone who opens the link. They get a small page with only the
 *     ticket grid, the release version/date and their name.
 *
 * Data lives in Firebase Realtime Database under rooms/<roomId>:
 *   rows/<rowId>      one child per grid row: { o: <order>, <column>: <text>, ... }
 *   meta              release version/date shown to guests
 *   presence/<id>     who is here: { k: colour, n: name, o: 1 if owner, r, c, t }
 *   created, closed   timestamps (closed is set when the owner stops sharing; the room is then
 *                     kept 7 days so the owner can restore it, and deleted after that)
 * The database rules only allow access to rooms whose id is 20+ characters, so
 * the long random id in the link is the only key. Anyone with the link can read
 * and edit that room. Hiding buttons for guests is a convenience, not security.
 *
 * Local edits are found by comparing the grid with the last synced copy every
 * half second, so every editing path (typing, paste, fill, Jira import) is
 * picked up without touching the other code.
 */
(function () {
  "use strict";

  var FIREBASE_CONFIG = {
    apiKey: "AIzaSyDlwHS9FAhsv1ZZrgXELpPLVHI9JxhhxLk",
    authDomain: "odessa-releasenotesgenerator.firebaseapp.com",
    databaseURL: "https://odessa-releasenotesgenerator-default-rtdb.asia-southeast1.firebasedatabase.app",
    projectId: "odessa-releasenotesgenerator",
    appId: "1:729844379240:web:bc45241f5dcb0b1b23d5dd"
  };
  var SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
  var ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  var MAX_AGE = 30 * 24 * 3600 * 1000; // rooms older than this are deleted when someone opens them
  var ARCHIVE_AGE = 7 * 24 * 3600 * 1000; // a stopped room is kept this long, so the owner can restore it
  var LS_STOP = "frng_stopped_room";      // the owner's stopped rooms: [{ id, t }], newest last
  var LS_NAME = "frng_name";           // the guest's name
  var LS_MYROWS = "frng_myrows";       // "0" = the guest turned "only my tickets" off
  var LS_MY = "frng_my_room";          // the owner's last room, so it can be reconnected
  var LS_OWN = "frng_owner_";          // + room id: this browser created that room

  var body, roomId = null, rowsRef = null, roomRef = null, db = null, timer = null;
  var metaRef = null, metaTimer = null, metaHandler = null, closedRef = null, createdRef = null, connRef = null;
  var clientId = null, meRef = null, presRef = null, lastPres = {}, pcolor = "";
  var last = {};            // rowId -> { o, v: [..values] } as last synced
  var pend = {};            // "rowId:col" -> teammate's newer value for a cell being edited
  var listeners = [];
  var firstLoadDone = false, initialDone = false, sawCreated = false;
  var isOwner = false, isGuest = false, myName = "", offline = false, active = false;
  var mine = {};            // rowIds created in this tab (used to put the guest's name in BA SPOC)
  var changedIds = {};      // rowIds other people changed since the owner last clicked Parse
  var bar, linkBox, statusEl, shareBtn;

  function $(id) { return document.getElementById(id); }
  function rnd(n) {
    var a = new Uint8Array(n), s = "";
    crypto.getRandomValues(a);
    for (var i = 0; i < n; i++) s += ALNUM[a[i] % ALNUM.length];
    return s;
  }
  function rows() { return Array.prototype.slice.call(body.children); }
  function valuesOf(tr) {
    return GRID_COLUMNS.map(function (c, i) { return (tr.children[i].textContent || "").trim(); });
  }
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) {} }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
  function shareUrl() { return location.origin + location.pathname + "#room=" + roomId; }

  // ---- status line (owner card + guest card) ----
  var copiedNote = false;
  function status(msg, bad) {
    var plain = msg;
    if (statusEl) {
      statusEl.textContent = msg + (copiedNote && !bad && msg && !isGuest ? " · link copied, send it to your team" : "");
      statusEl.classList.toggle("is-bad", !!bad);
    }
    var g = $("guestStatus");
    if (g) { g.textContent = plain; g.classList.toggle("is-bad", !!bad); }
    Array.prototype.forEach.call(document.querySelectorAll(".room-dot"), function (d) { d.classList.toggle("is-off", !!bad); });
  }
  function notice(msg, info) {
    var n = $("roomNotice");
    if (!n) return;
    n.textContent = msg || "";
    n.classList.toggle("is-info", !!info);
    n.hidden = !msg;
    if (msg) { try { n.scrollIntoView({ block: "nearest" }); } catch (e) {} }
  }

  // ---- a simple confirm dialog (a real page dialog, so the wording can be clear) ----
  function ask(title, lines, okText, cancelText, danger) {
    return new Promise(function (resolve) {
      var old = $("frngAsk");
      if (old) old.remove();
      var wrap = document.createElement("div");
      wrap.id = "frngAsk";
      wrap.className = "frng-modal";
      var box = document.createElement("div");
      box.className = "frng-modal-box";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-modal", "true");
      var h = document.createElement("b"); h.textContent = title; h.className = "ask-title";
      var ul = document.createElement("ul"); ul.className = "ask-list";
      lines.forEach(function (t) { var li = document.createElement("li"); li.textContent = t; ul.appendChild(li); });
      var act = document.createElement("div"); act.className = "frng-modal-actions";
      var ok = document.createElement("button"); ok.type = "button"; ok.textContent = okText;
      ok.className = "btn btn-sm " + (danger ? "btn-danger" : "btn-primary");
      var no = document.createElement("button"); no.type = "button"; no.textContent = cancelText || "Cancel"; no.className = "btn btn-secondary btn-sm";
      act.appendChild(ok); act.appendChild(no);
      box.appendChild(h); box.appendChild(ul); box.appendChild(act); wrap.appendChild(box);
      function done(v) { document.removeEventListener("keydown", onKey, true); wrap.remove(); resolve(v); }
      function onKey(e) { if (e.key === "Escape") { e.preventDefault(); done(false); } }
      ok.addEventListener("click", function () { done(true); });
      no.addEventListener("click", function () { done(false); });
      wrap.addEventListener("mousedown", function (e) { if (e.target === wrap) done(false); });
      document.addEventListener("keydown", onKey, true);
      document.body.appendChild(wrap);
      ok.focus();
    });
  }

  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement("script");
      s.src = src; s.onload = res;
      s.onerror = function () { rej(new Error("Could not load the sharing service. Check your internet connection.")); };
      document.head.appendChild(s);
    });
  }
  function loadFirebase() {
    if (window.firebase && window.firebase.database) return Promise.resolve();
    return loadScript(SDK + "firebase-app-compat.js").then(function () {
      return loadScript(SDK + "firebase-database-compat.js");
    });
  }

  // ---- applying remote data to the grid ----
  function orderOf(snapVal) { return typeof snapVal.o === "number" ? snapVal.o : 0; }
  function valsFromSnap(v) { return GRID_COLUMNS.map(function (c) { return v[c] == null ? "" : String(v[c]); }); }
  function trById(id) {
    for (var i = 0; i < body.children.length; i++) if (body.children[i].dataset.rid === id) return body.children[i];
    return null;
  }
  function placeBefore(tr, id, o) {
    var before = null;
    rows().some(function (r) {
      if (r === tr) return false;
      var ro = last[r.dataset.rid] ? last[r.dataset.rid].o : Infinity;
      if (ro > o || (ro === o && r.dataset.rid > id)) { before = r; return true; }
      return false;
    });
    return before;
  }
  function isBlank(vals) { return !vals.some(function (v) { return v !== ""; }); }
  function noteRemote(id, vals) {
    // only tickets that really have content count as "the team changed something"
    if (!isOwner || !initialDone || (vals && isBlank(vals))) return;
    changedIds[id] = 1;
    renderChangeNote();
  }
  function onAdded(snap) {
    var id = snap.key, v = snap.val() || {};
    if (trById(id)) return;
    var vals = valsFromSnap(v), o = orderOf(v);
    var tr = createGridRow(vals);
    tr.dataset.rid = id;
    body.insertBefore(tr, placeBefore(tr, id, o));
    last[id] = { o: o, v: vals.slice() };
    noteRemote(id, vals);
    afterRemote();
  }
  function onChanged(snap) {
    var id = snap.key, v = snap.val() || {}, tr = trById(id);
    if (!tr) return onAdded(snap);
    var vals = valsFromSnap(v), o = orderOf(v), prev = last[id], differs = false;
    var keep = vals.slice();
    vals.forEach(function (val, i) {
      var td = tr.children[i];
      if (prev && prev.v[i] !== val) differs = true;
      if (td === document.activeElement && td.classList.contains("xl-editing")) {
        // Never overwrite a cell being typed in. Remember the newer remote value and
        // keep the old local one as the baseline, so finishing the edit cannot push the
        // old text back over the teammate's change.
        if (prev && prev.v[i] !== val) { pend[id + ":" + i] = { remote: val, base: prev.v[i] }; keep[i] = prev.v[i]; }
        return;
      }
      if ((td.textContent || "").trim() !== val) td.textContent = val;
    });
    last[id] = { o: o, v: keep };
    if (!prev || prev.o !== o) {
      var before = placeBefore(tr, id, o);
      if (tr.nextSibling !== before) body.insertBefore(tr, before);
    }
    if (differs) noteRemote(id, vals);
    afterRemote();
  }
  // After leaving a cell that got a teammate's change meanwhile: if this person did not
  // change the cell, show the teammate's value; if they did, their text wins.
  function onCellLeft(e) {
    var td = e.target && e.target.closest ? e.target.closest("td") : null, tr = td && td.closest("tr");
    if (!td || !tr || !tr.dataset.rid) return;
    var id = tr.dataset.rid, i = Array.prototype.indexOf.call(tr.children, td), p = pend[id + ":" + i];
    if (!p) return;
    delete pend[id + ":" + i];
    if ((td.textContent || "").trim() === (p.base || "").trim()) {
      td.textContent = p.remote;
      if (last[id]) last[id].v[i] = p.remote;
    }
  }
  function onRemoved(snap) {
    var tr = trById(snap.key);
    delete last[snap.key];
    delete mine[snap.key];
    if (tr) { tr.remove(); if (isOwner && initialDone) { changedIds[snap.key] = 1; renderChangeNote(); } }
    if (initialDone && !body.children.length) addGridRow(false);
    afterRemote();
  }
  function afterRemote() {
    renderPresence();
    if (isGuest) { renderWho(); refilter(); }
    if (typeof refreshGridNeedsInput === "function") refreshGridNeedsInput();
    if (typeof scheduleFormChangeHandlers === "function") scheduleFormChangeHandlers();
  }

  // ---- notes for the owner: "the team changed N tickets since you parsed" ----
  function renderChangeNote() {
    var el = $("roomChangeNote");
    if (!el) return;
    var n = Object.keys(changedIds).length;
    if (!active || !isOwner || !n) { el.hidden = true; el.textContent = ""; return; }
    el.textContent = "👥 Your team changed " + n + " ticket" + (n === 1 ? "" : "s") + ". Click Parse to refresh the sections below.";
    el.hidden = false;
  }

  // ---- the guest's name goes into BA SPOC on the tickets they add ----
  function autoSpoc() {
    // Off: a guest only fills details of existing tickets. Writing their name into a blank
    // BA SPOC would hide that ticket from everyone else (blank = visible to all).
    return;
    if (!isGuest || !myName) return;
    var si = GRID_COLUMNS.indexOf("baSpoc"), ki = GRID_COLUMNS.indexOf("key"), mi = GRID_COLUMNS.indexOf("summary");
    rows().forEach(function (tr) {
      var id = tr.dataset.rid;
      if (!id || !mine[id] || tr.dataset.spoc) return;
      var key = (tr.children[ki].textContent || "").trim(), sum = (tr.children[mi].textContent || "").trim();
      if (!key && !sum) return;
      var td = tr.children[si];
      if (td === document.activeElement) return; // do not touch the cell being typed in
      if (!(td.textContent || "").trim()) td.textContent = myName;
      tr.dataset.spoc = "1";
    });
  }

  // rows this person typed in count as theirs (their name goes into BA SPOC)
  function markMine(e) {
    var tr = e.target && e.target.closest ? e.target.closest("tr") : null;
    if (tr && tr.dataset.rid) mine[tr.dataset.rid] = 1;
  }

  // ---- guest: pick your name (BA SPOC values), show only your tickets ----
  var myRowsOnly = true, changingName = false, askingOther = false, whoSig = "";
  var AV_COLORS = ["#0b6aa6", "#1d9a5a", "#b4580f", "#7b4bb0", "#c0392b", "#00796b", "#5d6d7e", "#a3366b"];
  function initialsOf(n) {
    var p = String(n || "").trim().split(/\s+/).filter(Boolean);
    if (!p.length) return "?";
    if (p.length === 1) return p[0].slice(0, 2).toUpperCase();
    return (p[0].charAt(0) + p[p.length - 1].charAt(0)).toUpperCase();
  }
  function avColor(n) {
    var h = 0, s = String(n || "").toLowerCase();
    for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AV_COLORS[h % AV_COLORS.length];
  }
  function spocNames(text) {
    var PLACE = /^(tbd|tba|n\/?a|na|none|nil|null|unassigned|not assigned|-+|\?+|\.+)$/i;
    return String(text || "").split(/\s*(?:[,;\/&]|\band\b)\s*/i).map(function (x) { return x.replace(/\s+/g, " ").trim(); }).filter(function (x) { return x && !PLACE.test(x); });
  }
  function spocCell(tr) { return tr.children[GRID_COLUMNS.indexOf("baSpoc")]; }
  // a real ticket has a key or a summary (empty padding rows may carry default values)
  function hasContent(tr) {
    var k = tr.children[GRID_COLUMNS.indexOf("key")], m = tr.children[GRID_COLUMNS.indexOf("summary")];
    return !!((k && (k.textContent || "").trim()) || (m && (m.textContent || "").trim()));
  }
  // tickets with no BA SPOC stay visible to everyone, so nothing gets left out
  function rowIsMine(tr) {
    var names = spocNames(spocCell(tr) ? spocCell(tr).textContent : "");
    if (!names.length) return true;
    var me = myName.toLowerCase();
    return names.some(function (n) { return n.toLowerCase() === me; });
  }
  window.frngRowHidden = function (tr) {
    if (!isGuest || !myName || !myRowsOnly) return false;
    if (tr.contains(document.activeElement)) return false; // never hide the row being edited
    return !rowIsMine(tr);
  };
  function refilter() { if (typeof window.frngRefilter === "function") window.frngRefilter(); }
  var whoTimer = null;
  function whoInput() { if (isGuest) whoSoon(); }
  function whoFocusOut() { if (isGuest) setTimeout(function () { refilter(); renderWho(); }, 0); }
  function whoSoon() { clearTimeout(whoTimer); whoTimer = setTimeout(renderWho, 250); }
  function spocList() {
    var map = {};
    rows().forEach(function (tr) {
      spocNames(spocCell(tr) ? spocCell(tr).textContent : "").forEach(function (n) {
        var k = n.toLowerCase();
        if (!map[k]) map[k] = { name: n, count: 0 };
        map[k].count++;
      });
    });
    return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) { return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }); });
  }
  function avatar(n) {
    var a = document.createElement("span");
    a.className = "gw-av"; a.textContent = initialsOf(n); a.style.background = avColor(n); a.setAttribute("aria-hidden", "true");
    return a;
  }
  function chooseName(n) {
    n = String(n || "").trim().slice(0, 40);
    if (!n) return;
    myName = n; changingName = false; askingOther = false;
    lsSet(LS_NAME, myName);
    if (meRef) meRef.update({ n: myName });
    whoSig = "";
    renderWho(); refilter();
  }
  function renderWho() {
    var box = $("guestWho");
    if (!box) return;
    if (!isGuest || !active) { box.hidden = true; box.textContent = ""; whoSig = ""; return; }
    var list = spocList(), total = 0, mineN = 0;
    rows().forEach(function (tr) { if (hasContent(tr)) { total++; if (myName && rowIsMine(tr)) mineN++; } });
    var picking = !myName || changingName;
    var sig = [picking, askingOther, myName, myRowsOnly, picking ? list.map(function (x) { return x.name + ":" + x.count; }).join("|") : mineN + "/" + total].join("#");
    if (sig === whoSig) return;
    var ae = document.activeElement;
    if (askingOther && ae && ae.tagName === "INPUT" && ae.type === "text" && box.contains(ae)) return; // do not disturb typing
    var fk = ae && box.contains(ae) ? ae.getAttribute("data-k") : null;
    var typed = box.querySelector("input") ? box.querySelector("input").value : "";
    whoSig = sig;
    box.textContent = "";
    box.hidden = false;
    if (picking) {
      var t = document.createElement("div"); t.className = "gw-title";
      t.innerHTML = "Who are you? <span>Click your name to see your tickets.</span>";
      box.appendChild(t);
      var grid = document.createElement("div"); grid.className = "gw-grid";
      list.forEach(function (x) {
        var b = document.createElement("button"); b.type = "button"; b.className = "gw-btn";
        var nm = document.createElement("span"); nm.className = "gw-name"; nm.textContent = x.name;
        var c = document.createElement("span"); c.className = "gw-n"; c.textContent = x.count;
        b.appendChild(avatar(x.name)); b.appendChild(nm); b.appendChild(c);
        b.addEventListener("click", function () { chooseName(x.name); });
        grid.appendChild(b);
      });
      var el = document.createElement("button"); el.type = "button"; el.className = "gw-btn gw-else";
      el.textContent = "Someone else…";
      el.addEventListener("click", function () { askingOther = true; whoSig = ""; renderWho(); var i = box.querySelector("input"); if (i) i.focus(); });
      grid.appendChild(el);
      box.appendChild(grid);
      if (askingOther) {
        var row = document.createElement("div"); row.className = "gw-other";
        var inp = document.createElement("input"); inp.type = "text"; inp.maxLength = 40; inp.placeholder = "Type your name"; inp.value = typed; inp.setAttribute("aria-label", "Your name");
        var ok = document.createElement("button"); ok.type = "button"; ok.className = "btn btn-primary btn-sm"; ok.textContent = "Continue";
        ok.addEventListener("click", function () { chooseName(inp.value); });
        inp.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); chooseName(inp.value); } });
        row.appendChild(inp); row.appendChild(ok);
        box.appendChild(row);
      }
      if (myName) {
        var cancel = document.createElement("button"); cancel.type = "button"; cancel.className = "link-btn"; cancel.textContent = "Cancel, I am " + myName;
        cancel.style.marginTop = "8px";
        cancel.addEventListener("click", function () { changingName = false; askingOther = false; whoSig = ""; renderWho(); });
        box.appendChild(cancel);
      }
    } else {
      var me = document.createElement("div"); me.className = "gw-me";
      var who = document.createElement("span"); who.className = "gw-who";
      var nmt = document.createElement("span"); nmt.textContent = myName;
      who.appendChild(avatar(myName)); who.appendChild(nmt);
      var ch = document.createElement("button"); ch.type = "button"; ch.className = "link-btn"; ch.textContent = "Not you? Change"; ch.setAttribute("data-k", "ch");
      ch.addEventListener("click", function () { changingName = true; whoSig = ""; renderWho(); });
      var lab = document.createElement("label");
      var cb = document.createElement("input"); cb.type = "checkbox"; cb.setAttribute("data-k", "cb"); cb.checked = myRowsOnly;
      cb.addEventListener("change", function () { myRowsOnly = cb.checked; lsSet(LS_MYROWS, myRowsOnly ? "1" : "0"); whoSig = ""; renderWho(); refilter(); });
      lab.appendChild(cb); lab.appendChild(document.createTextNode("Show only my tickets (tickets with no BA SPOC are always shown)"));
      var cnt = document.createElement("span"); cnt.className = "gw-count"; cnt.setAttribute("aria-live", "polite");
      cnt.textContent = mineN + " of " + total + " ticket" + (total === 1 ? "" : "s") + " are yours" + (!mineN && total ? " (none assigned to " + myName + " yet)" : "");
      me.appendChild(who); me.appendChild(ch); me.appendChild(lab); me.appendChild(cnt);
      box.appendChild(me);
    }
    if (fk) { var nf = box.querySelector('[data-k="' + fk + '"]'); if (nf) nf.focus(); }
  }

  // ---- pushing local changes ----
  function pushChanges() {
    if (!rowsRef || !firstLoadDone) return;
    var trs, updates = {}, n = 0;

    rows().forEach(function (tr) { if (!tr.dataset.rid) { tr.dataset.rid = "r" + rnd(9); mine[tr.dataset.rid] = 1; } });
    autoSpoc();
    trs = rows();

    // keep the stored order in step with what is on screen (new rows, inserts, sorting)
    var needRenumber = false, prevO = -Infinity;
    trs.forEach(function (tr) {
      var l = last[tr.dataset.rid];
      if (!l) return;
      if (l.o <= prevO) needRenumber = true;
      prevO = l.o;
    });
    var orders = {};
    if (needRenumber) {
      trs.forEach(function (tr, k) { orders[tr.dataset.rid] = (k + 1) * 1000; });
    } else {
      trs.forEach(function (tr, k) {
        var id = tr.dataset.rid, a;
        if (last[id]) { orders[id] = last[id].o; return; }
        var lo = 0, hi = null;
        for (a = k - 1; a >= 0; a--) { if (orders[trs[a].dataset.rid] != null) { lo = orders[trs[a].dataset.rid]; break; } }
        for (a = k + 1; a < trs.length; a++) { var lx = last[trs[a].dataset.rid]; if (lx) { hi = lx.o; break; } }
        orders[id] = hi == null ? lo + 1000 : (lo + hi) / 2;
      });
    }

    var seen = {};
    trs.forEach(function (tr) {
      var id = tr.dataset.rid, vals = valuesOf(tr), o = orders[id], l = last[id];
      seen[id] = true;
      if (!l) {
        updates["rows/" + id + "/o"] = o;
        GRID_COLUMNS.forEach(function (c, j) { if (vals[j] !== "") updates["rows/" + id + "/" + c] = vals[j]; });
        last[id] = { o: o, v: vals.slice() };
        n++;
        return;
      }
      if (l.o !== o) { updates["rows/" + id + "/o"] = o; l.o = o; n++; }
      GRID_COLUMNS.forEach(function (c, j) {
        if (vals[j] !== l.v[j]) {
          updates["rows/" + id + "/" + c] = vals[j] === "" ? null : vals[j];
          l.v[j] = vals[j];
          n++;
        }
      });
    });
    Object.keys(last).forEach(function (id) {
      if (!seen[id]) { updates["rows/" + id] = null; delete last[id]; n++; }
    });
    if (!n) return;
    rowsRef.parent.update(updates).then(function () {
      if (!offline) status("Live · saved " + new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    }, function (e) {
      status("Could not save: " + (e && e.message ? e.message : e), true);
    });
  }
  var soonT = null;
  function pushSoon() { clearTimeout(soonT); soonT = setTimeout(pushChanges, 250); }
  function tick() { pushChanges(); renderCount(); }

  // ---- counts and who is here ----
  function ticketCount() {
    var ki = GRID_COLUMNS.indexOf("key"), mi = GRID_COLUMNS.indexOf("summary"), n = 0;
    rows().forEach(function (tr) { if ((tr.children[ki].textContent || "").trim() || (tr.children[mi].textContent || "").trim()) n++; });
    return n;
  }
  function renderCount() {
    var n = ticketCount(), t = n ? n + " ticket" + (n === 1 ? "" : "s") + " in this sheet" : "No tickets yet";
    ["roomCount", "guestCount"].forEach(function (id) { var e = $(id); if (e && e.textContent !== t) e.textContent = t; });
  }
  function displayName(p, isMe) {
    var nm = (p && p.n) || (p && p.o ? "Owner" : "Guest");
    return isMe ? nm + " (you)" : nm;
  }
  function colorOf(p) { return /^hsl\(/.test((p && p.k) || "") ? p.k : "#d9822b"; }
  function renderPeople() {
    var ids = Object.keys(lastPres);
    ids.sort(function (a, b) {
      var pa = lastPres[a] || {}, pb = lastPres[b] || {};
      if ((pa.o ? 1 : 0) !== (pb.o ? 1 : 0)) return pa.o ? -1 : 1;
      if ((a === clientId) !== (b === clientId)) return a === clientId ? -1 : 1;
      return (pa.t || 0) - (pb.t || 0);
    });
    ["roomPeople", "guestPeople"].forEach(function (cid) {
      var box = $(cid);
      if (!box) return;
      box.textContent = "";
      ids.slice(0, 12).forEach(function (id) {
        var p = lastPres[id] || {}, chip = document.createElement("span");
        chip.className = "who";
        var dot = document.createElement("i"); dot.style.setProperty("--c", colorOf(p));
        chip.appendChild(dot);
        chip.appendChild(document.createTextNode(displayName(p, id === clientId)));
        if (p.o && id !== clientId) { var em = document.createElement("em"); em.textContent = "owner"; chip.appendChild(em); }
        box.appendChild(chip);
      });
      if (ids.length > 12) { var more = document.createElement("span"); more.className = "who"; more.textContent = "+" + (ids.length - 12) + " more"; box.appendChild(more); }
    });
  }
  function renderPresence() {
    if (!body) return;
    Array.prototype.forEach.call(body.querySelectorAll("td.pres-other"), function (td) { td.classList.remove("pres-other"); td.style.removeProperty("--pres"); td.removeAttribute("title"); });
    Object.keys(lastPres).forEach(function (id) {
      if (id === clientId) return;
      var p = lastPres[id] || {};
      var tr = p.r ? trById(p.r) : null, i = GRID_COLUMNS.indexOf(p.c);
      if (!tr || i < 0) return;
      tr.children[i].classList.add("pres-other");
      tr.children[i].style.setProperty("--pres", colorOf(p));
      tr.children[i].title = displayName(p, false) + " is editing here";
    });
    renderPeople();
  }
  function markPresence() {
    if (!meRef) return;
    meRef.onDisconnect().remove();
    meRef.update({ k: pcolor, n: myName || null, o: isOwner ? 1 : 0, t: Date.now() });
  }
  function startPresence() {
    clientId = rnd(10);
    pcolor = "hsl(" + Math.floor(Math.random() * 360) + ",70%,45%)";
    presRef = roomRef.child("presence");
    meRef = presRef.child(clientId);
    markPresence();
    presRef.on("value", function (s) { lastPres = s.val() || {}; renderPresence(); });
    body.addEventListener("focusin", onFocusPres);
    body.addEventListener("focusout", onCellLeft);
  }
  function onFocusPres(e) {
    var td = e.target.closest ? e.target.closest("td[data-col]") : null;
    if (!td || !meRef || !td.parentNode.dataset.rid) return;
    meRef.update({ r: td.parentNode.dataset.rid, c: td.dataset.col, t: Date.now() });
  }

  // ---- connection state ----
  function watchConnection() {
    connRef = db.ref(".info/connected");
    connRef.on("value", function (s) {
      if (s.val() === true) {
        if (offline) { offline = false; status("Back online · syncing…"); }
        markPresence();
      } else if (firstLoadDone) {
        offline = true;
        status("Offline · your changes are kept and will sync when you are back online", true);
      }
    });
  }

  // ---- release info shown to guests ----
  function collectMeta() {
    var out = [];
    Array.prototype.forEach.call(document.querySelectorAll("input[name=site]:checked"), function (cb) {
      var card = document.querySelector("[data-site-card][data-site=\"" + cb.value + "\"]");
      if (!card) return;
      var f = function (n) { var e = card.querySelector("[data-field=\"" + n + "\"]"); return e ? String(e.value || "").trim().slice(0, 60) : ""; };
      out.push({ n: cb.value, v: f("cdVersion"), d: f("releaseDate") });
    });
    return out;
  }
  function pushMeta() { if (metaRef) metaRef.set({ sites: collectMeta() }).catch(function () {}); }
  function metaSoon() { clearTimeout(metaTimer); metaTimer = setTimeout(pushMeta, 600); }
  function renderMeta(val) {
    var el = $("guestRelease");
    if (!el) return;
    el.textContent = "";
    var sites = (val && val.sites) || [], title = [];
    // Release dates are normally identical: show the date once, and only each site's version.
    var dates = [];
    sites.forEach(function (s) { if (s && s.d && dates.indexOf(s.d) < 0) dates.push(s.d); });
    var sharedDate = sites.length > 1 && dates.length === 1 ? dates[0] : "";
    if (sharedDate) {
      var dc = document.createElement("span");
      dc.className = "guest-chip";
      var db = document.createElement("b"); db.textContent = "Release date"; dc.appendChild(db);
      dc.appendChild(document.createTextNode(sharedDate));
      el.appendChild(dc);
    }
    sites.forEach(function (s) {
      if (!s || typeof s.n !== "string") return;
      var parts = [];
      if (s.v) parts.push("version " + s.v);
      if (s.d && !sharedDate) parts.push("release date " + s.d);
      if (s.v) title.push(s.n + " " + s.v);
      if (sharedDate && !s.v) return;
      var chip = document.createElement("span");
      chip.className = "guest-chip";
      var b = document.createElement("b"); b.textContent = s.n; chip.appendChild(b);
      if (parts.length) chip.appendChild(document.createTextNode(parts.join(" · ")));
      el.appendChild(chip);
    });
    if (isGuest) document.title = "Release notes sheet" + (title.length ? " · " + title.join(", ") : "");
  }
  function startMeta() {
    metaRef = roomRef.child("meta");
    if (isOwner) {
      pushMeta();
      metaHandler = metaSoon;
      var sc = $("siteDetailCards");
      if (sc) { sc.addEventListener("input", metaHandler); sc.addEventListener("change", metaHandler); }
      Array.prototype.forEach.call(document.querySelectorAll("input[name=site]"), function (cb) { cb.addEventListener("change", metaHandler); });
    } else {
      metaRef.on("value", function (s) { renderMeta(s.val()); });
    }
  }

  // ---- page layout for owner / guest ----
  function setZone(on) {
    var pin = $("zonePin"), lab = $("zoneLabel");
    document.body.classList.toggle("room-live", !!on);
    if (pin) pin.textContent = on ? "LIVE" : "TICKETS";
    if (lab) lab.textContent = on ? (isGuest ? "Tickets" : "Shared ticket grid · you can still paste rows from Excel") : "Type here, or paste rows from Excel";
  }
  function setGuest(on) {
    isGuest = !!on;
    window.frngRoomGuest = isGuest;
    if (isGuest) { myRowsOnly = lsGet(LS_MYROWS) !== "0"; changingName = false; askingOther = false; }
    whoSig = "";
    setTimeout(function () { refilter(); renderWho(); }, 0);
    document.body.classList.toggle("room-guest", isGuest);
    var sub = document.querySelector(".app-header .subtitle");
    if (sub) {
      if (!sub.dataset.orig) sub.dataset.orig = sub.textContent;
      sub.textContent = isGuest ? "Shared sheet: fill in your ticket details" : sub.dataset.orig;
    }
    if (!isGuest) document.title = "FOCUS Release Notes Generator";
  }
  function showBar(on) {
    bar.hidden = !on || isGuest;
    var gb = $("guestBar"); if (gb) gb.hidden = !on || !isGuest;
    shareBtn.hidden = !!on;
    if (on && roomId) linkBox.value = shareUrl();
  }
  function guestState(kind, title, text, actions) {
    var st = $("guestState"), t = $("guestStateTitle"), p = $("guestStateText"), a = $("guestStateActions");
    if (!st) return;
    st.dataset.kind = kind;
    t.textContent = title; p.textContent = text; a.textContent = "";
    (actions || []).forEach(function (x) {
      var b = document.createElement("button");
      b.type = "button"; b.className = "btn btn-sm " + (x.primary ? "btn-primary" : "btn-secondary"); b.textContent = x.label;
      b.addEventListener("click", x.fn);
      a.appendChild(b);
    });
    st.hidden = false;
    document.body.classList.toggle("guest-blocked", kind !== "closed");
    try { st.scrollIntoView({ block: "nearest" }); } catch (e) {}
  }
  function openGenerator() { location.href = location.pathname + location.search; }

  // ---- join / leave ----
  // opts: { owner: this browser created the room, fresh: the room is being created now }
  function attach(id, opts) {
    opts = opts || {};
    roomId = id; isOwner = !!opts.owner; active = true;
    window.frngRoomActive = true;
    setZone(true);
    return loadFirebase().then(function () {
      var app = window.firebase.apps.length ? window.firebase.app() : window.firebase.initializeApp(FIREBASE_CONFIG);
      db = app.database();
      roomRef = db.ref("rooms/" + roomId);
      rowsRef = roomRef.child("rows");
      return Promise.all([rowsRef.once("value"), roomRef.child("created").once("value"), roomRef.child("closed").once("value")]);
    }).then(function (res) {
      var existing = res[0].val(), created = res[1].val(), closed = res[2].val();
      if (closed != null) {
        if (Date.now() - closed > ARCHIVE_AGE) {
          return roomRef.remove().then(function () { fail("The owner stopped sharing this sheet more than 7 days ago, so it was deleted."); }, function () { fail("The owner has stopped sharing this sheet."); });
        }
        return fail("The owner has stopped sharing this sheet.");
      }
      if (!opts.fresh && !existing && created == null) { return fail("This shared sheet does not exist. It was stopped by its owner or it expired."); }
      if (created != null && Date.now() - created > MAX_AGE) {
        var gone = roomRef;
        return gone.remove().then(function () { fail("This shared sheet is older than 30 days, so it was deleted."); }, function () { fail("This shared sheet is older than 30 days."); });
      }
      if (created == null && opts.fresh) roomRef.child("created").set(Date.now());
      last = {}; mine = {}; changedIds = {}; sawCreated = created != null;
      if (existing || !opts.owner) {
        // Reconnecting as owner replaces this page's grid with the room's data: confirm if it holds other work.
        if (opts.owner && existing && !opts.confirmed && typeof gridHasContent === "function" && gridHasContent() &&
            !confirm("Reconnecting shows the shared sheet's tickets and replaces what is on this page now. Continue?")) {
          return fail("Reconnect cancelled. Your grid was left as it is.");
        }
        body.innerHTML = ""; // joining or reconnecting: show the room's data
      }
      [["child_added", onAdded], ["child_changed", onChanged], ["child_removed", onRemoved]].forEach(function (p) {
        rowsRef.on(p[0], p[1]); listeners.push(p);
      });
      firstLoadDone = true; initialDone = false;
      rowsRef.once("value").then(function () {
        initialDone = true;
        if (!body.children.length) addGridRow(false);
        renderCount();
        if (isGuest) { renderWho(); refilter(); }
      });
      if (!body.children.length && !existing && opts.owner) addGridRow(false);
      timer = setInterval(tick, 500);
      startPresence();
      startMeta();
      watchConnection();
      if (!isOwner) watchClosed();
      body.addEventListener("input", pushSoon);
      body.addEventListener("input", markMine);
      body.addEventListener("input", whoInput);
      body.addEventListener("focusout", whoFocusOut);
      window.addEventListener("pagehide", pushChanges);
      showBar(true);
      status("Live · connected");
      pushChanges();
      if (isGuest) {
        var nm = $("guestName");
        if (nm && !nm.value) { try { nm.focus(); } catch (e) {} }
      }
    }).catch(function (e) {
      status("Could not connect: " + (e && e.message ? e.message : e), true);
      fail("Could not connect to the shared sheet. " + (e && e.message ? e.message : "") + " Check your internet connection and try again.");
    });
  }

  // A guest is told when the owner stops sharing, and keeps a copy of the tickets.
  function watchClosed() {
    closedRef = roomRef.child("closed");
    createdRef = roomRef.child("created");
    closedRef.on("value", function (s) { if (s.val() != null) ownerClosed(); });
    createdRef.on("value", function (s) {
      if (s.val() != null) sawCreated = true;
      else if (sawCreated) ownerClosed();
    });
  }
  function ownerClosed() {
    if (!active) return;
    stopSync(true);
    showBar(true);
    status("Closed by the owner", true);
    guestState("closed", "The owner stopped sharing this sheet",
      "Nothing you typed is lost: the tickets stay on this page. Download them before you close it. The link no longer works.",
      [{ label: "⬇ Download Excel", primary: true, fn: function () { var b = $("downloadGridBtn"); if (b) b.click(); } },
       { label: "Open the generator", fn: openGenerator }]);
  }

  function fail(msg) {
    var wasGuest = isGuest;
    stopSync(false);
    showBar(false);
    if (wasGuest) {
      guestState("error", "This shared sheet is not available", msg + " Ask the person who shared it for a new link.",
        [{ label: "Open the generator", primary: true, fn: openGenerator }]);
    } else {
      setGuest(false);
      history.replaceState(null, "", location.pathname + location.search);
      notice(msg);
    }
  }

  // Stops all syncing. keepLocal=true keeps this tab on the room page (for "closed" and "left").
  function stopSync(keepLocal) {
    clearTimeout(metaTimer); clearTimeout(soonT);
    if (metaHandler) {
      var sc = $("siteDetailCards"); if (sc) { sc.removeEventListener("input", metaHandler); sc.removeEventListener("change", metaHandler); }
      Array.prototype.forEach.call(document.querySelectorAll("input[name=site]"), function (cb) { cb.removeEventListener("change", metaHandler); });
      metaHandler = null;
    }
    [metaRef, presRef, closedRef, createdRef, connRef].forEach(function (r) { if (r) { try { r.off(); } catch (e) {} } });
    metaRef = presRef = closedRef = createdRef = connRef = null;
    if (meRef) { try { meRef.remove(); } catch (e) {} }
    body.removeEventListener("focusin", onFocusPres);
    body.removeEventListener("focusout", onCellLeft);
    pend = {};
    meRef = null; lastPres = {};
    if (rowsRef) listeners.forEach(function (p) { rowsRef.off(p[0], p[1]); });
    listeners = [];
    clearInterval(timer); timer = null;
    body.removeEventListener("input", pushSoon);
    body.removeEventListener("input", markMine);
    body.removeEventListener("input", whoInput);
    body.removeEventListener("focusout", whoFocusOut);
    window.removeEventListener("pagehide", pushChanges);
    rowsRef = null; roomRef = null; firstLoadDone = false; initialDone = false; last = {}; changedIds = {}; offline = false; active = false;
    window.frngRoomActive = false;
    renderPresence();
    renderChangeNote();
    if (!keepLocal) { setZone(false); }
  }

  // Back to the normal generator after the owner stops sharing.
  function backToNormal() {
    var id = roomId;
    stopSync(false);
    roomId = null;
    showBar(false);
    setGuest(false);
    $("guestState").hidden = true;
    document.body.classList.remove("guest-blocked");
    if (id) { lsDel(LS_OWN + id); }
    history.replaceState(null, "", location.pathname + location.search);
  }

  // ---- owner actions ----
  function copyLink() {
    var txt = linkBox.value, done = function () { copiedNote = true; status(statusEl ? statusEl.textContent.replace(/ · link copied.*/, "") || "Live · connected" : "Live · connected"); setTimeout(function () { copiedNote = false; status(statusEl ? statusEl.textContent.replace(/ · link copied.*/, "") : ""); }, 8000); };
    var old = function () { try { linkBox.select(); if (document.execCommand("copy")) done(); else notice("Press Ctrl+C to copy the link.", true); } catch (e) { notice("Press Ctrl+C to copy the link.", true); } };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, old); else old();
  }
  function startShare() {
    ask("Share this grid with other BAs?", [
      "They open your link and fill in their own tickets. You see every change here, instantly.",
      "Only the ticket grid and the release version and date are shared, not the rest of your release notes.",
      "The tickets are stored on Google Firebase until you click Stop sharing, or for 30 days at most. After Stop sharing they are kept 7 more days, so you can restore the link.",
      "Anyone who has the link can see and edit the tickets, so send it only to your team."
    ], "Start sharing and copy link", "Cancel").then(function (ok) {
      if (!ok) return;
      notice("");
      var id = rnd(24);
      lsSet(LS_OWN + id, "1");
      lsSet(LS_MY, JSON.stringify({ id: id, t: Date.now() }));
      history.replaceState(null, "", location.pathname + location.search + "#room=" + id);
      roomId = id;
      setGuest(false);
      $("roomResume").hidden = true;
      status("Connecting…");
      showBar(true);
      copyLink();
      attach(id, { owner: true, fresh: true });
    });
  }
  // Download an Excel copy of the tickets before anything is stopped, as a backup.
  function backupDownload() {
    try {
      var btn = $("downloadGridBtn");
      if (btn && typeof JSZip !== "undefined" && typeof gridHasContent === "function" && gridHasContent()) { btn.click(); return true; }
    } catch (e) {}
    return false;
  }
  var stopping = false;
  function stopSharing() {
    if (!rowsRef || !isOwner || stopping) return;
    ask("Stop sharing this grid?", [
      "The link stops working for everyone. People who are on the page keep their own copy.",
      "An Excel copy of the tickets downloads first, as a backup.",
      "Your grid here stays exactly as it is.",
      "The shared tickets stay on Google Firebase for 7 days, so you can restore the same link if this was a mistake. After that they are deleted."
    ], "Stop sharing", "Keep sharing", true).then(function (ok) {
      if (!ok || !roomRef || stopping) return;
      stopping = true;
      var ref = roomRef, id = roomId;
      status("Stopping…");
      var saved = backupDownload();
      // tell the guests first, so they keep their copy. The room is kept (not removed) for 7 days.
      ref.child("closed").set(Date.now()).then(function () {
        return new Promise(function (r) { setTimeout(r, 1500); });
      }).then(function () {
        stopSync(true); /* detach first, so the guests' updates do not touch this grid */
        lsDel(LS_MY);
        addStopped(id);
        stopping = false;
        backToNormal();
        notice("Sharing stopped" + (saved ? ". An Excel backup was downloaded" : "") + ". Your grid is still here and the link no longer works. You can restore the link for 7 days.", true);
        offerRestore();
      }, function (e) { stopping = false; status("Could not stop sharing: " + (e && e.message ? e.message : e), true); });
    });
  }
  function leave() {
    if (isOwner) return;
    var url = shareUrl();
    try { pushChanges(); } catch (e) {} // send the last edit before detaching
    stopSync(true);
    showBar(false);
    guestState("left", "You left the shared sheet",
      "Your changes were saved for everyone. The tickets stay on this page, but they no longer update.",
      [{ label: "Rejoin", primary: true, fn: function () { location.href = url; location.reload(); } },
       { label: "Open the generator", fn: openGenerator }]);
  }
  function guestPreview() {
    if (roomId) window.open(shareUrl() + "&as=guest", "_blank");
  }

  // ---- reconnecting to your own room after closing the page ----
  function offerReconnect() {
    var raw = lsGet(LS_MY), my = null;
    try { my = raw ? JSON.parse(raw) : null; } catch (e) { my = null; }
    if (!my || !/^[A-Za-z0-9]{20,64}$/.test(my.id || "") || Date.now() - (my.t || 0) > MAX_AGE) { if (raw) lsDel(LS_MY); return false; }
    var box = $("roomResume");
    if (!box) return false;
    // Opened from a Jira tab by the bookmark: fresh tickets are on the way, so
    // do not offer to reconnect (the live sheet keeps running in its own tab).
    try { if (/\.atlassian\.net$/.test(new URL(document.referrer).hostname)) return true; } catch (e) {}
    resumeText("Your shared sheet is still live.", "Reconnect", "Forget it");
    $("roomResumeInfo").textContent = "Started " + new Date(my.t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) + ". Reconnecting loads the tickets your team added.";
    box.hidden = false;
    $("roomResumeBtn").onclick = function () {
      box.hidden = true;
      history.replaceState(null, "", location.pathname + location.search + "#room=" + my.id);
      roomId = my.id; setGuest(false); status("Connecting…"); showBar(true);
      attach(my.id, { owner: true, fresh: false });
    };
    $("roomResumeForget").onclick = function () { lsDel(LS_MY); box.hidden = true; };
    return true;
  }

  // ---- restoring a room the owner stopped (kept for 7 days) ----
  function resumeText(head, okLabel, noLabel) {
    var h = $("roomResumeHead"); if (h) h.textContent = head;
    var b = $("roomResumeBtn"); if (b) b.textContent = okLabel;
    var f = $("roomResumeForget"); if (f) f.textContent = noLabel;
  }
  function stoppedList() {
    var raw = lsGet(LS_STOP), list = [];
    try { list = raw ? JSON.parse(raw) : []; } catch (e) { list = []; }
    if (!Array.isArray(list)) list = [];
    return list.filter(function (s) { return s && /^[A-Za-z0-9]{20,64}$/.test(s.id || "") && s.t > 0; });
  }
  function saveStopped(list) { if (list.length) lsSet(LS_STOP, JSON.stringify(list)); else lsDel(LS_STOP); }
  function addStopped(id) {
    var list = stoppedList().filter(function (s) { return s.id !== id; });
    list.push({ id: id, t: Date.now() });
    saveStopped(list);
  }
  function dropStopped(id) { saveStopped(stoppedList().filter(function (s) { return s.id !== id; })); }
  function stoppedInfo(id) {
    var list = stoppedList();
    if (id) return list.filter(function (s) { return s.id === id; })[0] || null;
    return list.length ? list[list.length - 1] : null;
  }
  function ensureDb() {
    return loadFirebase().then(function () {
      var app = window.firebase.apps.length ? window.firebase.app() : window.firebase.initializeApp(FIREBASE_CONFIG);
      db = app.database();
      return db;
    });
  }
  // Removes a stopped room, but only while it is still stopped (a restore in another tab keeps it).
  function purgeStopped(id) {
    return ensureDb().then(function () {
      var ref = db.ref("rooms/" + id);
      return ref.child("closed").once("value").then(function (c) {
        if (c.val() == null) { dropStopped(id); return false; } // restored or already gone
        return ref.remove().then(function () { dropStopped(id); return true; });
      });
    });
  }
  function offerRestore(entry) {
    var s = entry || stoppedInfo(), box = $("roomResume");
    if (!s || !box || Date.now() - s.t > ARCHIVE_AGE) return false;
    var until = new Date(s.t + ARCHIVE_AGE).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    resumeText("You stopped sharing.", "Restore the link", "Delete it now");
    $("roomResumeInfo").textContent = "The tickets are kept until " + until + ". Restoring brings back the same link for your team.";
    box.hidden = false;
    $("roomResumeBtn").onclick = function () {
      if (Date.now() - s.t > ARCHIVE_AGE) {
        box.hidden = true;
        purgeStopped(s.id).catch(function () {});
        notice("The 7 days are over, so the shared tickets were deleted. Start sharing again for a new link.", true);
        return;
      }
      // ask about replacing this page's grid BEFORE the room is reopened, so Cancel leaves the room stopped
      if (typeof gridHasContent === "function" && gridHasContent() &&
          !confirm("Restoring shows the shared sheet's tickets and replaces what is on this page now. Continue?")) return;
      box.hidden = true;
      status("Restoring…");
      ensureDb().then(function () {
        var ref = db.ref("rooms/" + s.id);
        return Promise.all([ref.child("created").once("value"), ref.child("rows").once("value"), ref.child("closed").once("value")]).then(function (r) {
          if (r[0].val() == null && r[1].val() == null) { dropStopped(s.id); notice("The shared tickets were already deleted. Start sharing again for a new link.", true); return; }
          if (r[2].val() == null) { dropStopped(s.id); notice("This link is already live again in another window.", true); return; }
          if (r[0].val() != null && Date.now() - r[0].val() > MAX_AGE) {
            return ref.remove().then(function () { dropStopped(s.id); notice("The shared tickets were older than 30 days, so they were deleted. Start sharing again for a new link.", true); });
          }
          return ref.child("closed").remove().then(function () {
            dropStopped(s.id);
            lsSet(LS_OWN + s.id, "1");
            lsSet(LS_MY, JSON.stringify({ id: s.id, t: Date.now() }));
            history.replaceState(null, "", location.pathname + location.search + "#room=" + s.id);
            roomId = s.id; setGuest(false); status("Connecting…"); showBar(true);
            attach(s.id, { owner: true, fresh: false, confirmed: true });
          });
        });
      }).catch(function (e) { box.hidden = false; notice("Could not restore the link: " + (e && e.message ? e.message : e), true); });
    };
    $("roomResumeForget").onclick = function () {
      ask("Delete the kept tickets now?", ["The shared tickets are removed from Google Firebase.", "The old link can then no longer be restored."], "Delete now", "Keep them", true).then(function (ok) {
        if (!ok) return;
        purgeStopped(s.id).then(function (removed) { box.hidden = true; notice(removed ? "The kept tickets were deleted." : "Nothing was deleted: the link was restored in another window.", true); }, function (e) { notice("Could not delete: " + (e && e.message ? e.message : e), true); });
      });
    };
    return true;
  }
  // A stopped room that is older than the keep time is deleted the next time the owner opens the app.
  function cleanStopped() {
    stoppedList().forEach(function (s) {
      if (Date.now() - s.t > ARCHIVE_AGE) purgeStopped(s.id).catch(function () {});
    });
  }
  function checkResume() {
    cleanStopped();
    if (offerReconnect()) return;
    offerRestore();
  }

  // ---- the guest's name ----
  function bindName() {
    myName = (lsGet(LS_NAME) || "").trim().slice(0, 40);
    var inp = $("guestName");
    if (!inp) return;
    inp.value = myName;
    inp.addEventListener("input", function () {
      myName = inp.value.trim().slice(0, 40);
      lsSet(LS_NAME, myName);
      if (meRef) meRef.update({ n: myName || null });
    });
  }

  function init() {
    body = $("pasteGridBody");
    bar = $("roomBar"); linkBox = $("roomLink"); statusEl = $("roomStatus"); shareBtn = $("shareLiveBtn");
    if (!body || !bar || !shareBtn) return;
    bindName();
    var moreBtn = $("roomMoreBtn");
    if (moreBtn) moreBtn.addEventListener("click", function () {
      var open = bar.classList.toggle("show-more");
      moreBtn.textContent = open ? "Less ▴" : "More ▾";
    });
    shareBtn.addEventListener("click", startShare);
    $("roomCopyBtn").addEventListener("click", copyLink);
    $("roomLeaveBtn").addEventListener("click", leave);
    $("roomDeleteBtn").addEventListener("click", stopSharing);
    $("roomGuestBtn").addEventListener("click", guestPreview);
    var pb = $("parseBtn");
    if (pb) pb.addEventListener("click", function () { changedIds = {}; renderChangeNote(); });

    var m = location.hash.match(/room=([A-Za-z0-9]{20,64})/);
    var stoppedHere = m ? stoppedInfo(m[1]) : null;
    if (m && stoppedHere && !/[#&]as=guest\b/.test(location.hash) && Date.now() - stoppedHere.t <= ARCHIVE_AGE) {
      // the owner opened the link of a sheet they stopped: offer Restore, not the guest error page
      history.replaceState(null, "", location.pathname + location.search);
      cleanStopped();
      offerRestore(stoppedHere);
    } else if (m) {
      var forceGuest = /[#&]as=guest\b/.test(location.hash);
      var owner = lsGet(LS_OWN + m[1]) === "1" && !forceGuest;
      roomId = m[1];
      setGuest(!owner);
      status("Connecting…");
      showBar(true);
      attach(m[1], { owner: owner, fresh: false });
    } else {
      checkResume();
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
