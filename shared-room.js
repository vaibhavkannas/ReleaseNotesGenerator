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
      var cur = (td.textContent || "").trim();
      if (prev && cur !== prev.v[i] && cur !== val) {
        // This person changed the cell but it is not saved yet (it saves a quarter second later).
        // A teammate changing another cell of the same row must not wipe it: keep the local text
        // and the old baseline, so the next save sends it.
        keep[i] = prev.v[i];
        return;
      }
      if (cur !== val) td.textContent = val;
    });
    last[id] = { o: o, v: keep };
    if (!prev || prev.o !== o) {
      if (typingIn(tr)) {
        movePend[id] = 1; // a row being typed in stays put; it moves when the person leaves it
      } else {
        var before = placeBefore(tr, id, o);
        if (tr.nextSibling !== before) body.insertBefore(tr, before);
      }
    }
    if (differs) noteRemote(id, vals);
    afterRemote();
  }
  // After leaving a cell that got a teammate's change meanwhile: if this person did not
  // change the cell, show the teammate's value; if they did, their text wins.
  var movePend = {};
  // true only while a cell of this row is being typed in (a merely selected cell does not count)
  function typingIn(tr) { var a = document.activeElement; return !!(a && a.classList && a.classList.contains("xl-editing") && tr.contains(a)); }
  function flushMoves() {
    Object.keys(movePend).forEach(function (id) {
      var tr = trById(id);
      if (!tr || !last[id] || typingIn(tr)) return;
      delete movePend[id];
      var before = placeBefore(tr, id, last[id].o);
      if (tr.nextSibling !== before) body.insertBefore(tr, before);
    });
  }
  function onCellLeft(e) {
    setTimeout(flushMoves, 0);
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
    if (tr && typingIn(tr)) {
      // Someone deleted a row this person is typing in: keep what they are typing as a new row.
      delete tr.dataset.rid;
      mine[snap.key] = 0;
      pushSoon();
      afterRemote();
      return;
    }
    if (tr) { tr.remove(); if (isOwner && initialDone) { changedIds[snap.key] = 1; renderChangeNote(); } }
    if (initialDone && !body.children.length) addGridRow(false);
    afterRemote();
  }
  function afterRemote() {
    renderPresence();
    if (isGuest) { renderWho(); refilter(); } else renderOwner();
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
  var viewMode = "my", doneRef = null, doneMap = {}, ownerSig = "", changingName = false, askingOther = false, whoSig = "";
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
  function explicitMine(tr) {
    var names = spocNames(spocCell(tr) ? spocCell(tr).textContent : ""), me = myName.toLowerCase();
    return names.some(function (n) { return n.toLowerCase() === me; });
  }
  function rowBlank(tr) { return !spocNames(spocCell(tr) ? spocCell(tr).textContent : "").length; }
  function rowNeeds(tr) { return !!tr.querySelector("td.needs-input"); }
  window.frngRowHidden = function (tr) {
    if (!isGuest || !myName || viewMode === "all") return false;
    if (tr.contains(document.activeElement)) return false; // never hide the row being edited
    if (viewMode === "blank") return !rowBlank(tr);
    return !rowIsMine(tr);
  };
  function nameKey(n) { return String(n || "").toLowerCase().replace(/\s+/g, " ").trim().replace(/[.#$\[\]\/]/g, "_"); }
  function stats() {
    var s = { total: 0, mine: 0, blank: 0, pTotal: 0, pDone: 0 };
    rows().forEach(function (tr) {
      if (!hasContent(tr)) return;
      s.total++;
      if (rowBlank(tr)) s.blank++;
      if (myName && explicitMine(tr)) { s.mine++; s.pTotal++; if (!rowNeeds(tr)) s.pDone++; }
    });
    return s;
  }
  function nextTargets() {
    return rows().filter(function (tr) {
      return hasContent(tr) && rowNeeds(tr) && (viewMode === "all" || (viewMode === "blank" ? rowBlank(tr) : explicitMine(tr)));
    });
  }
  var lastJump = null;
  function jumpNext() {
    var list = nextTargets();
    if (!list.length) return;
    var all = rows(), from = lastJump ? all.indexOf(lastJump) : -1, pick = null;
    for (var i = 0; i < list.length; i++) if (all.indexOf(list[i]) > from) { pick = list[i]; break; }
    if (!pick) pick = list[0];
    lastJump = pick;
    var td = pick.querySelector("td.needs-input");
    if (td) { td.focus(); try { td.scrollIntoView({ block: "center", behavior: "smooth" }); } catch (e) { td.scrollIntoView(); } }
  }
  function startDone() {
    doneRef = roomRef.child("done");
    doneRef.on("value", function (s) { doneMap = s.val() || {}; whoSig = ""; ownerSig = ""; renderWho(); renderOwner(); });
  }
  function toggleDone(on, st) {
    if (!doneRef || !myName) return;
    if (on && st.pTotal > st.pDone && !window.confirm((st.pTotal - st.pDone) + " of your tickets still have missing details. If test case details do not apply to a ticket, type N/A in the cell. Mark yourself done anyway?")) return;
    var ref = doneRef.child(nameKey(myName));
    if (on) ref.set({ n: myName, t: Date.now() }); else ref.remove();
  }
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
    if (!isGuest || !active) { box.hidden = true; box.textContent = ""; whoSig = ""; document.body.classList.remove("gw-locked"); modalInert(false); return; }
    var list = spocList();
    var picking = !myName || changingName;
    var st = stats(), nextN = picking ? 0 : nextTargets().length, isDone = !!(myName && doneMap[nameKey(myName)]);
    var sig = [picking, askingOther, myName, viewMode, isDone, picking ? list.map(function (x) { return x.name + ":" + x.count; }).join("|") : [st.total, st.mine, st.blank, st.pDone, st.pTotal, nextN].join("/")].join("#");
    if (sig === whoSig) return;
    var ae = document.activeElement;
    if (askingOther && ae && ae.tagName === "INPUT" && ae.type === "text" && box.contains(ae)) return; // do not disturb typing
    var hadModal = box.classList.contains("gw-modal") && !box.hidden;
    var fk = ae && box.contains(ae) ? ae.getAttribute("data-k") : null;
    var typed = box.querySelector("input") ? box.querySelector("input").value : "";
    whoSig = sig;
    box.textContent = "";
    box.hidden = false;
    box.className = "guest-who" + (picking ? " gw-modal" : "");
    document.body.classList.toggle("gw-locked", picking);
    if (picking) {
      var t = document.createElement("div"); t.className = "gw-title";
      t.innerHTML = "Who are you? <span>Click your name to open the sheet and see your tickets.</span>";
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
      var card = document.createElement("div"); card.className = "gw-card"; card.setAttribute("role", "dialog"); card.setAttribute("aria-modal", "true"); card.setAttribute("aria-label", "Choose your name");
      while (box.firstChild) card.appendChild(box.firstChild);
      box.appendChild(card);
      modalInert(true, box);
      if (!askingOther && !hadModal) { var fb = card.querySelector(".gw-btn"); if (fb) fb.focus(); }
    } else {
      modalInert(false);
      var me = document.createElement("div"); me.className = "gw-me";
      var who = document.createElement("span"); who.className = "gw-who";
      var nmt = document.createElement("span"); nmt.textContent = myName;
      who.appendChild(avatar(myName)); who.appendChild(nmt);
      var ch = document.createElement("button"); ch.type = "button"; ch.className = "link-btn"; ch.textContent = "Not you? Change"; ch.setAttribute("data-k", "ch");
      ch.addEventListener("click", function () { changingName = true; whoSig = ""; renderWho(); });
      var tabs = document.createElement("div"); tabs.className = "gw-tabs"; tabs.setAttribute("role", "group"); tabs.setAttribute("aria-label", "Which tickets to show");
      [["my", "My tickets", st.mine, "Your tickets, plus tickets with no BA SPOC"], ["all", "All", st.total, "Every ticket"], ["blank", "No BA SPOC", st.blank, "Only tickets nobody owns yet"]].forEach(function (t) {
        var tb = document.createElement("button"); tb.type = "button"; tb.className = "gw-tab"; tb.title = t[3];
        tb.setAttribute("aria-pressed", viewMode === t[0] ? "true" : "false"); tb.setAttribute("data-k", "tab" + t[0]);
        tb.textContent = t[1] + " (" + t[2] + ")";
        tb.addEventListener("click", function () { viewMode = t[0]; lsSet(LS_MYROWS, viewMode === "all" ? "all" : "my"); whoSig = ""; renderWho(); refilter(); });
        tabs.appendChild(tb);
      });
      var cnt = document.createElement("span"); cnt.className = "gw-count"; cnt.setAttribute("aria-live", "polite");
      cnt.textContent = st.pTotal ? st.pDone + " of " + st.pTotal + " of your tickets are complete" : "No tickets assigned to " + myName + " yet";
      var nx = document.createElement("button"); nx.type = "button"; nx.className = "btn btn-secondary btn-sm"; nx.setAttribute("data-k", "next");
      nx.textContent = nextN ? "Next missing detail ▸" : "Nothing missing ✓"; nx.disabled = !nextN; nx.hidden = !st.pTotal;
      nx.addEventListener("click", jumpNext);
      var dn = document.createElement("button"); dn.type = "button"; dn.className = "btn btn-sm " + (isDone ? "btn-secondary" : "btn-primary"); dn.setAttribute("data-k", "done");
      dn.textContent = isDone ? "✓ Marked done (undo)" : "I am done";
      dn.addEventListener("click", function () { toggleDone(!isDone, st); });
      me.appendChild(who); me.appendChild(ch); me.appendChild(tabs); me.appendChild(cnt); me.appendChild(nx); me.appendChild(dn);
      box.appendChild(me);
    }
    if (fk) { var nf = box.querySelector('[data-k="' + fk + '"]'); if (nf) nf.focus(); }
  }

  // ---- owner: progress per BA, done marks, spelling check ----
  function lev(a, b) {
    var m = a.length, n = b.length, d = [], i, j;
    for (i = 0; i <= m; i++) { d[i] = [i]; }
    for (j = 1; j <= n; j++) d[0][j] = j;
    for (i = 1; i <= m; i++) for (j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
    return d[m][n];
  }
  function renderOwner() {
    var box = $("roomBAs");
    if (!box) return;
    if (!isOwner || isGuest || !active) { box.hidden = true; box.textContent = ""; ownerSig = ""; return; }
    var list = spocList(), per = {}, blank = 0;
    rows().forEach(function (tr) {
      if (!hasContent(tr)) return;
      var names = spocNames(spocCell(tr) ? spocCell(tr).textContent : "");
      if (!names.length) { blank++; return; }
      names.forEach(function (n) { var k = n.toLowerCase(); var p = per[k] || (per[k] = { t: 0, d: 0 }); p.t++; if (!rowNeeds(tr)) p.d++; });
    });
    var warns = [];
    for (var i = 0; i < list.length; i++) for (var j = 0; j < list.length; j++) {
      if (i === j) continue;
      var a = list[i], b = list[j], la = a.name.toLowerCase(), lb = b.name.toLowerCase();
      if (la === lb || Math.min(la.length, lb.length) < 4) continue;
      if (a.count < b.count || (a.count === b.count && i < j)) { if (lev(la, lb) <= (Math.max(la.length, lb.length) > 8 ? 2 : 1)) warns.push({ bad: a, good: b }); }
    }
    var baOpen = !!window.frngBAOpen, doneN = 0;
    list.forEach(function (x) { var p = per[x.name.toLowerCase()] || { t: 0, d: 0 }; if (doneMap[nameKey(x.name)] && p.t > 0) doneN++; });
    var sig = list.map(function (x) { var p = per[x.name.toLowerCase()] || {}; return x.name + ":" + p.t + "/" + p.d + (doneMap[nameKey(x.name)] ? "!" : ""); }).join("|") + "#" + blank + "#" + warns.map(function (w) { return w.bad.name + ">" + w.good.name; }).join(",") + "#" + histOpen + "#" + baOpen;
    if (sig === ownerSig) return;
    ownerSig = sig; box.textContent = ""; box.hidden = !list.length && !blank;
    if (box.hidden) return;
    var t = document.createElement("div"); t.className = "ba-title";
    t.textContent = "BA progress" + (list.length ? " · " + doneN + " of " + list.length + " done" : "");
    if (list.length && doneN === list.length && !blank) t.textContent += " — all done, ready to Parse";
    var hb = document.createElement("button"); hb.type = "button"; hb.className = "link-btn"; hb.style.marginLeft = "12px";
    hb.textContent = histOpen ? "Hide history" : "Recent changes";
    hb.addEventListener("click", function () { histOpen = !histOpen; ownerSig = ""; renderOwner(); renderHistory(); });
    var lb = document.createElement("button"); lb.type = "button"; lb.className = "link-btn"; lb.style.marginLeft = "12px";
    lb.textContent = baOpen ? "Hide BA list" : "Show BA list"; lb.title = "Per-BA progress";
    lb.addEventListener("click", function () { window.frngBAOpen = !window.frngBAOpen; ownerSig = ""; renderOwner(); });
    t.appendChild(lb); t.appendChild(hb); box.appendChild(t);
    var wrap = document.createElement("div"); wrap.className = "ba-list";
    list.forEach(function (x) {
      var p = per[x.name.toLowerCase()] || { t: 0, d: 0 }, dn = !!doneMap[nameKey(x.name)];
      var c = document.createElement("span"); c.className = "ba-chip" + (p.t && p.d === p.t ? " ba-full" : "");
      var full = p.t > 0 && p.d === p.t;
      c.textContent = (dn ? "✓ " : "") + x.name + ": " + p.d + "/" + p.t + (dn ? (full ? " · done" : " · done, " + (p.t - p.d) + " without full details") : "");
      wrap.appendChild(c);
    });
    if (blank) { var bc = document.createElement("span"); bc.className = "ba-chip ba-none"; bc.textContent = "No BA SPOC: " + blank; wrap.appendChild(bc); }
    if (baOpen) box.appendChild(wrap);
    warns.slice(0, 5).forEach(function (w) {
      var d = document.createElement("div"); d.className = "ba-warn";
      d.appendChild(document.createTextNode("Check spelling: \"" + w.bad.name + "\" (" + w.bad.count + ") looks like \"" + w.good.name + "\" (" + w.good.count + "). Tickets with a different spelling will not show under the same name."));
      var rb = document.createElement("button"); rb.type = "button"; rb.className = "btn btn-secondary btn-sm"; rb.style.marginLeft = "8px";
      rb.textContent = "Rename to \"" + w.good.name + "\"";
      rb.addEventListener("click", function () {
        if (!window.confirm("Change \"" + w.bad.name + "\" to \"" + w.good.name + "\" in every ticket?")) return;
        renameBA(w.bad.name, w.good.name);
      });
      d.appendChild(rb);
      box.appendChild(d);
    });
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
      if (!l || movePend[tr.dataset.rid]) return; // a row waiting to move is not out of order
      if (l.o <= prevO) needRenumber = true;
      prevO = l.o;
    });
    var orders = {};
    if (needRenumber) {
      trs.forEach(function (tr, k) { var id0 = tr.dataset.rid; orders[id0] = movePend[id0] && last[id0] ? last[id0].o : (k + 1) * 1000; });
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

    var seen = {}, edits = [];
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
          edits.push({ id: id, c: c, o: l.v[j], v: vals[j], k: vals[GRID_COLUMNS.indexOf("key")] });
          l.v[j] = vals[j];
          n++;
        }
      });
    });
    Object.keys(last).forEach(function (id) {
      if (!seen[id]) { updates["rows/" + id] = null; delete last[id]; n++; }
    });
    if (!n) return;
    var logUp = logEdits(edits);
    if (Object.keys(logUp).length) { try { rowsRef.parent.update(logUp).catch(function () {}); } catch (x) {} } // separate write: a refused log never blocks saving rows
    rowsRef.parent.update(updates).then(function () {
      if (!offline) status("Live · saved " + new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
    }, function (e) {
      status("Could not save: " + (e && e.message ? e.message : e), true);
    });
  }
  // ---- edit history: who changed which cell (owner can undo) ----
  var logKeys = {}, histOpen = false, LOG_KEEP = 300, LOG_SHOW = 60;
  function cut(t) { t = String(t == null ? "" : t); return t.length > 500 ? t.slice(0, 500) : t; }
  function logEdits(edits) {
    var up = {};
    if (!edits.length) return up;
    var who = myName || (isOwner ? "Owner" : "Guest"), now = Date.now();
    if (edits.length > 40) { up["log/" + rnd(12)] = { n: who, t: now, c: "*", v: edits.length + " cells changed at once" }; logKeys = {}; return up; }
    edits.forEach(function (e) {
      var key = e.id + "|" + e.c, p = logKeys[key], k;
      if (p && now - p.t < 60000 && p.v === e.o) { // same person still typing in one cell: one entry; only value and time change
        p.t = now; p.v = e.v;
        up["log/" + p.k + "/v"] = cut(e.v); up["log/" + p.k + "/t"] = now;
      } else {
        k = rnd(12); logKeys[key] = { k: k, t: now, v: e.v };
        up["log/" + k] = { n: who, t: now, i: e.id, k: cut(e.k), c: e.c, o: cut(e.o), v: cut(e.v) };
      }
    });
    return up;
  }
  function colLabel(c) {
    var s = String(c).replace(/([A-Z])/g, " $1").toLowerCase();
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function shortText(t) { t = String(t == null ? "" : t); return t.length > 40 ? t.slice(0, 40) + "…" : t; }
  function renderHistory() {
    var box = $("roomHist");
    if (!box) return;
    if (!histOpen || !isOwner || isGuest || !active || !roomRef) { box.hidden = true; box.textContent = ""; return; }
    roomRef.child("log").once("value").then(function (s) {
      var v = s.val() || {}, ids = Object.keys(v).sort(function (a, b) { return (v[b].t || 0) - (v[a].t || 0); });
      ids.slice(LOG_KEEP).forEach(function (id) { try { roomRef.child("log").child(id).remove(); } catch (e) {} });
      box.textContent = ""; box.hidden = false;
      var h = document.createElement("div"); h.className = "ba-title"; h.textContent = "Recent changes";
      var rf = document.createElement("button"); rf.type = "button"; rf.className = "link-btn"; rf.textContent = "Refresh"; rf.style.marginLeft = "10px";
      rf.addEventListener("click", renderHistory);
      h.appendChild(rf); box.appendChild(h);
      if (!ids.length) { var em = document.createElement("div"); em.className = "ba-warn"; em.style.background = "#eef4f9"; em.style.color = "#123b57"; em.style.borderColor = "#c3dcee"; em.textContent = "No changes recorded yet."; box.appendChild(em); return; }
      ids.slice(0, LOG_SHOW).forEach(function (id) {
        var e = v[id], row = document.createElement("div"); row.className = "hist-row";
        var when = new Date(e.t || 0).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        var txt = document.createElement("span");
        txt.textContent = e.c === "*" ? when + " · " + (e.n || "Someone") + " · " + e.v
          : when + " · " + (e.n || "Someone") + " · " + (e.k || "row") + " · " + colLabel(e.c) + ": \"" + shortText(e.o) + "\" → \"" + shortText(e.v) + "\"" + (e.u ? " (undone)" : "");
        row.appendChild(txt);
        if (e.c !== "*" && !e.u && e.i) {
          var ub = document.createElement("button"); ub.type = "button"; ub.className = "link-btn"; ub.textContent = "Undo"; ub.style.marginLeft = "8px";
          ub.addEventListener("click", function () { undoEdit(id, e); });
          row.appendChild(ub);
        }
        box.appendChild(row);
      });
    });
  }
  function undoEdit(id, e) {
    var tr = trById(e.i), ci = GRID_COLUMNS.indexOf(e.c);
    if (!tr || ci < 0) { window.alert("That ticket is no longer in the sheet."); return; }
    var td = tr.children[ci], cur = (td.textContent || "").trim();
    if (cur !== String(e.v == null ? "" : e.v).trim() && !window.confirm("This cell was changed again since (now \"" + shortText(cur) + "\"). Restore \"" + shortText(e.o) + "\" anyway?")) return;
    td.textContent = e.o == null ? "" : e.o;
    td.dispatchEvent(new Event("input", { bubbles: true }));
    try { roomRef.child("log").child(id).update({ u: 1 }); } catch (x) {}
    delete logKeys[e.i + "|" + e.c];
    setTimeout(renderHistory, 600);
  }

  // ---- owner: fix a misspelt BA SPOC name in every ticket ----
  function renameBA(bad, good) {
    var si = GRID_COLUMNS.indexOf("baSpoc"), parts = bad.trim().split(/\s+/).map(function (w) { return w.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"); });
    var re = new RegExp("(^|[,;/&]\\s*|\\band\\s+)" + parts.join("\\s+") + "(?=\\s*([,;/&]|\\band\\b|$))", "ig"), n = 0;
    rows().forEach(function (tr) {
      var td = tr.children[si], t = td.textContent || "", nt = t.replace(re, function (m, pre) { return pre + good; });
      if (nt !== t) { td.textContent = nt; td.dispatchEvent(new Event("input", { bubbles: true })); n++; }
    });
    ownerSig = ""; renderOwner();
    return n;
  }
  // ---- tell people when a newer version of this page has been published ----
  var verTimer = null;
  function loadedVersion() {
    var s = document.querySelector('script[src*="shared-room.js"]'), m = s && /[?&]v=(\d+)/.exec(s.getAttribute("src") || "");
    return m ? +m[1] : 0;
  }
  function checkVersion() {
    var mine = loadedVersion();
    if (!mine || !/^https?:/.test(location.protocol) || !window.fetch) return;
    fetch(location.pathname + "?vc=" + Date.now(), { cache: "no-store" }).then(function (r) { return r.ok ? r.text() : ""; }).then(function (t) {
      var m = /shared-room\.js\?v=(\d+)/.exec(t || ""), now = m ? +m[1] : 0;
      if (now > mine) showUpdate();
    }).catch(function () {});
  }
  function showUpdate() {
    if ($("frngUpdate")) return;
    var b = document.createElement("div"); b.id = "frngUpdate"; b.className = "update-banner"; b.setAttribute("role", "status");
    b.appendChild(document.createTextNode("A newer version of this page is available. "));
    var rb = document.createElement("button"); rb.type = "button"; rb.className = "btn btn-primary btn-sm"; rb.textContent = "Refresh now";
    rb.addEventListener("click", function () {
      var u = location.pathname + "?r=" + Date.now() + location.hash; location.replace(u);
    });
    b.appendChild(rb); document.body.appendChild(b);
  }
  function startVersionCheck() { clearInterval(verTimer); checkVersion(); verTimer = setInterval(checkVersion, 5 * 60 * 1000); }
  var soonT = null;
  function pushSoon() { clearTimeout(soonT); soonT = setTimeout(pushChanges, 250); }
  function tick() { pushChanges(); renderCount(); if (isOwner && !isGuest) renderOwner(); else if (isGuest) renderWho(); }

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
    if (isGuest) { var vm = lsGet(LS_MYROWS); viewMode = vm === "all" || vm === "0" ? "all" : "my"; changingName = false; askingOther = false; }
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
  function modalInert(on, box) {
    var marked = document.querySelectorAll("[data-gw-inert]");
    Array.prototype.forEach.call(marked, function (el) { el.removeAttribute("inert"); el.removeAttribute("data-gw-inert"); });
    if (!on || !box) return;
    for (var node = box; node && node !== document.body; node = node.parentNode) {
      Array.prototype.forEach.call(node.parentNode.children, function (sib) {
        if (sib !== node && sib.tagName !== "SCRIPT") { sib.setAttribute("inert", ""); sib.setAttribute("data-gw-inert", "1"); }
      });
    }
  }
  function guestState(kind, title, text, actions) {
    // the sheet is gone or closed: the name popup must not sit on top of that message
    var gwBox = $("guestWho");
    if (gwBox) { gwBox.hidden = true; gwBox.textContent = ""; }
    whoSig = ""; modalInert(false); document.body.classList.remove("gw-locked");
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
      if (!opts.fresh && !opts.owner && !existing && created == null && (opts.tries || 0) < 8) {
        // The owner may still be writing the first rows: wait a little before saying the sheet is missing.
        status("Waiting for the sheet to be shared…");
        return new Promise(function (r) { setTimeout(r, 1500); }).then(function () {
          if (!active || roomId !== id) return;
          var o2 = {}; for (var k in opts) o2[k] = opts[k]; o2.tries = (opts.tries || 0) + 1;
          return attach(id, o2);
        });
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
      startDone();
      startVersionCheck();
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
    if (doneRef) { try { doneRef.off(); } catch (e) {} doneRef = null; }
    doneMap = {}; ownerSig = ""; logKeys = {}; histOpen = false; clearInterval(verTimer); renderHistory();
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
