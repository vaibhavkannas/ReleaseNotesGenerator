/* Shared live room for the ticket grid (opt-in).
 *
 * Nothing here runs, and nothing is sent anywhere, until someone clicks
 * "Share live" or opens a link that contains #room=<id>. The Firebase scripts
 * are only loaded at that moment.
 *
 * Data lives in Firebase Realtime Database under rooms/<roomId>/rows/<rowId>,
 * one child per grid row: { o: <order>, <column>: <text>, ... }.
 * The database rules only allow access to rooms whose id is 20+ characters,
 * so the long random id in the link is the only key. Anyone with the link can
 * read and edit that room.
 *
 * Local edits are found by comparing the grid with the last synced copy every
 * half second, so every editing path (typing, paste, fill, Jira import)
 * is picked up without touching the other code.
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
var body, roomId = null, rowsRef = null, roomRef = null, db = null, timer = null;
var metaRef = null, metaTimer = null, metaHandler = null;
var clientId = null, meRef = null, presRef = null, lastPres = {}, pcolor = "";
  var last = {};        // rowId -> { o, v: [..values] } as last synced
  var listeners = [];
  var firstLoadDone = false;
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
  var copiedNote = false;
  function status(msg, bad) {
    if (!statusEl) return;
    statusEl.textContent = msg + (copiedNote && !bad && msg ? " · link copied, send it to your team" : "");
    statusEl.classList.toggle("is-bad", !!bad);
  }
  function shareUrl() {
    return location.origin + location.pathname + "#room=" + roomId;
  }

  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement("script");
      s.src = src; s.onload = res;
      s.onerror = function () { rej(new Error("Could not load " + src)); };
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
  function onAdded(snap) {
    var id = snap.key, v = snap.val() || {};
    if (trById(id)) return;
    var vals = valsFromSnap(v), o = orderOf(v);
    var tr = createGridRow(vals);
    tr.dataset.rid = id;
    var before = null;
    rows().some(function (r) {
      var ro = last[r.dataset.rid] ? last[r.dataset.rid].o : Infinity;
      if (ro > o || (ro === o && r.dataset.rid > id)) { before = r; return true; }
      return false;
    });
    body.insertBefore(tr, before);
    last[id] = { o: o, v: vals.slice() };
    afterRemote();
  }
  function onChanged(snap) {
    var id = snap.key, v = snap.val() || {}, tr = trById(id);
    if (!tr) return onAdded(snap);
    var vals = valsFromSnap(v), o = orderOf(v);
    vals.forEach(function (val, i) {
      var td = tr.children[i];
      if (td === document.activeElement && td.classList.contains("xl-editing")) return; // never overwrite a cell being typed in
      if ((td.textContent || "").trim() !== val) td.textContent = val;
    });
    var prev = last[id];
    last[id] = { o: o, v: vals.slice() };
    if (!prev || prev.o !== o) {
      var before = null;
      rows().some(function (r) {
        if (r === tr) return false;
        var ro = last[r.dataset.rid] ? last[r.dataset.rid].o : Infinity;
        if (ro > o || (ro === o && r.dataset.rid > id)) { before = r; return true; }
        return false;
      });
      if (tr.nextSibling !== before) body.insertBefore(tr, before);
    }
    afterRemote();
  }
  function onRemoved(snap) {
    var tr = trById(snap.key);
    delete last[snap.key];
    if (tr) tr.remove();
    afterRemote();
  }
  function afterRemote() {
    if (presRef) renderPresence();
    if (typeof refreshGridNeedsInput === "function") refreshGridNeedsInput();
    if (typeof scheduleFormChangeHandlers === "function") scheduleFormChangeHandlers();
  }

  // ---- pushing local changes ----
  function pushChanges() {
    if (!rowsRef || !firstLoadDone) return;
    var trs = rows(), updates = {}, n = 0, i;

    trs.forEach(function (tr) { if (!tr.dataset.rid) tr.dataset.rid = "r" + rnd(9); });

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
        var id = tr.dataset.rid;
        if (last[id]) { orders[id] = last[id].o; return; }
        var lo = 0, hi = null, a;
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
      status("Live · saved " + new Date().toLocaleTimeString());
    }, function (e) {
      status("Could not save: " + (e && e.message ? e.message : e), true);
    });
  }

  // ---- join / leave ----
  function attach(id, isCreator) {
    roomId = id;
    window.frngRoomActive = true;
    return loadFirebase().then(function () {
      var app = window.firebase.apps.length ? window.firebase.app() : window.firebase.initializeApp(FIREBASE_CONFIG);
      db = app.database();
      roomRef = db.ref("rooms/" + roomId);
      rowsRef = roomRef.child("rows");
      return Promise.all([rowsRef.once("value"), roomRef.child("created").once("value")]);
    }).then(function (res) {
      var snap = res[0], created = res[1].val(), existing = snap.val();
      if (!isCreator && !existing && created == null) { return fail("This shared room does not exist. It was deleted or has expired."); }
      if (created != null && Date.now() - created > MAX_AGE) {
        var gone = roomRef;
        return gone.remove().then(function () { fail("This shared room is older than 30 days, so it was deleted."); }, function () { fail("This shared room is older than 30 days."); });
      }
      if (created == null) roomRef.child("created").set(Date.now());
      last = {};
      if (existing) {
        // joining a room that already has data: show the room's data
        body.innerHTML = "";
      } else if (!isCreator) {
        body.innerHTML = "";
      }
      var ev = [
        ["child_added", onAdded], ["child_changed", onChanged], ["child_removed", onRemoved]
      ];
      ev.forEach(function (p) { rowsRef.on(p[0], p[1]); listeners.push(p); });
      firstLoadDone = true;
      if (!body.children.length && !existing) addGridRow(false);
      timer = setInterval(pushChanges, 500);
      startPresence();
      startMeta(isCreator);
      body.addEventListener("input", pushSoon);
      showBar(true);
      status("Live · connected");
      pushChanges();
    }).catch(function (e) {
      status("Could not connect: " + (e && e.message ? e.message : e), true);
      detach(true);
    });
  }
  var soonT = null;
  function pushSoon() { clearTimeout(soonT); soonT = setTimeout(pushChanges, 250); }

  function fail(msg) {
    detach(false);
    var st = $("pasteStatus");
    if (st) st.textContent = msg;
  }

  // ---- who is here ----
  function startPresence() {
    clientId = rnd(10);
    pcolor = "hsl(" + Math.floor(Math.random() * 360) + ",70%,45%)";
    presRef = roomRef.child("presence");
    meRef = presRef.child(clientId);
    meRef.onDisconnect().remove();
    meRef.set({ k: pcolor, t: Date.now() });
    presRef.on("value", function (s) { lastPres = s.val() || {}; renderPresence(); });
    body.addEventListener("focusin", onFocusPres);
  }
  function onFocusPres(e) {
    var td = e.target.closest ? e.target.closest("td[data-col]") : null;
    if (!td || !meRef || !td.parentNode.dataset.rid) return;
    meRef.update({ r: td.parentNode.dataset.rid, c: td.dataset.col, t: Date.now() });
  }
  function renderPresence() {
    Array.prototype.forEach.call(body.querySelectorAll("td.pres-other"), function (td) { td.classList.remove("pres-other"); td.style.removeProperty("--pres"); });
    var ids = Object.keys(lastPres), el = $("roomOnline");
    if (el) el.textContent = ids.length > 1 ? ids.length + " people here" : "";
    ids.forEach(function (id) {
      if (id === clientId) return;
      var p = lastPres[id] || {};
      var tr = p.r ? trById(p.r) : null, i = GRID_COLUMNS.indexOf(p.c);
      if (!tr || i < 0) return;
      tr.children[i].classList.add("pres-other");
      tr.children[i].style.setProperty("--pres", /^hsl\(/.test(p.k || "") ? p.k : "#d9822b");
    });
  }

  // ---- release info shown to people who join ----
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
    var sites = (val && val.sites) || [];
    sites.forEach(function (s) {
      if (!s || typeof s.n !== "string") return;
      var line = document.createElement("div");
      var parts = [String(s.n)];
      if (s.v) parts.push("version " + s.v);
      if (s.d) parts.push("release date " + s.d);
      line.textContent = parts.join(" · ");
      el.appendChild(line);
    });
  }
  function startMeta(isCreator) {
    metaRef = roomRef.child("meta");
    if (isCreator) {
      pushMeta();
      metaHandler = metaSoon;
      ["siteDetailCards"].forEach(function (id) { var e = $(id); if (e) { e.addEventListener("input", metaHandler); e.addEventListener("change", metaHandler); } });
      Array.prototype.forEach.call(document.querySelectorAll("input[name=site]"), function (cb) { cb.addEventListener("change", metaHandler); });
    } else {
      metaRef.on("value", function (s) { renderMeta(s.val()); });
    }
  }

  function detach(keepUi) {
    clearTimeout(metaTimer);
    if (metaHandler) {
      var sc = $("siteDetailCards"); if (sc) { sc.removeEventListener("input", metaHandler); sc.removeEventListener("change", metaHandler); }
      Array.prototype.forEach.call(document.querySelectorAll("input[name=site]"), function (cb) { cb.removeEventListener("change", metaHandler); });
      metaHandler = null;
    }
    if (metaRef) { try { metaRef.off(); } catch (e) {} metaRef = null; }
    if (presRef) { try { presRef.off(); } catch (e) {} }
    if (meRef) { try { meRef.remove(); } catch (e) {} }
    body.removeEventListener("focusin", onFocusPres);
    meRef = null; presRef = null; lastPres = {};
    var oe = $("roomOnline"); if (oe) oe.textContent = "";
    if (rowsRef) listeners.forEach(function (p) { rowsRef.off(p[0], p[1]); });
    listeners = [];
    clearInterval(timer); timer = null;
    body.removeEventListener("input", pushSoon);
    rowsRef = null; roomId = null; firstLoadDone = false; last = {};
    window.frngRoomActive = false;
    if (!keepUi) showBar(false);
    if (location.hash.indexOf("room=") >= 0) history.replaceState(null, "", location.pathname + location.search);
    setGuest(false);
  }
  // A person who opens someone else's link only gets the shared grid, not the rest of the app.
  function setGuest(on) {
    document.body.classList.toggle("room-guest", !!on);
    var n = $("guestNote"); if (n) n.hidden = !on;
  }

  function showBar(on) {
    bar.hidden = !on;
    shareBtn.hidden = on;
    if (on) linkBox.value = shareUrl();
  }

  function startShare() {
    var ok = window.confirm(
      "Share this grid live?\n\n" +
      "• The ticket keys, summaries and details in the grid are stored on Google Firebase (not on this website).\n" +
      "• Anyone who has the link can see and edit every ticket in it.\n" +
      "• Use Delete room when the release notes are done.\n\nContinue?");
    if (!ok) return;
    var id = rnd(24);
    try { localStorage.setItem("frng_owner_" + id, "1"); } catch (e) {}
    history.replaceState(null, "", location.pathname + location.search + "#room=" + id);
    status("Connecting…");
    roomId = id;
    showBar(true);
    linkBox.value = location.href;
    copyLink();
    attach(id, true);
  }
  // Copies the room link; says so in the room bar (or asks to use Copy link if the browser refuses).
  function copyLink() {
    var txt = linkBox.value, done = function () { copiedNote = true; status("Connecting…"); setTimeout(function () { copiedNote = false; }, 8000); };
    var old = function () { try { linkBox.select(); if (document.execCommand("copy")) done(); else status("Press Copy link to copy it."); } catch (e) { status("Press Copy link to copy it."); } };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(done, old); else old();
  }
  function leave() {
    detach(false);
    status("");
  }
  function deleteRoom() {
    if (!rowsRef) return;
    if (!window.confirm("Delete this room for everyone? The shared copy is removed from Firebase. Your grid here stays as it is.")) return;
    var ref = rowsRef.parent;
    ref.remove().then(function () { try { localStorage.removeItem("frng_owner_" + roomId); } catch (e) {} leave(); }, function (e) { status("Could not delete: " + (e && e.message ? e.message : e), true); });
  }

  function init() {
    body = $("pasteGridBody");
    bar = $("roomBar"); linkBox = $("roomLink"); statusEl = $("roomStatus"); shareBtn = $("shareLiveBtn");
    if (!body || !bar || !shareBtn) return;
    shareBtn.addEventListener("click", startShare);
    $("roomCopyBtn").addEventListener("click", function () {
      copyLink();
    });
    $("roomLeaveBtn").addEventListener("click", leave);
    $("roomDeleteBtn").addEventListener("click", deleteRoom);

    var m = location.hash.match(/room=([A-Za-z0-9]{20,64})/);
    if (m) {
      var owner = false;
      try { owner = localStorage.getItem("frng_owner_" + m[1]) === "1"; } catch (e) {}
      setGuest(!owner);
      showBar(true);
      linkBox.value = location.href;
      status("Connecting…");
      roomId = m[1];
      attach(m[1], false);
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
