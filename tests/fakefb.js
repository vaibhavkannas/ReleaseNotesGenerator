(function () {
  var KEY = "fakefb_data";
  var root = {}; try { root = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch (e) { root = {}; }
  root[".info"] = { connected: true };
  var L = [];
  // pages of the same browser share this fake database through BroadcastChannel (tests only)
  var BC = typeof BroadcastChannel === "function" ? new BroadcastChannel("fakefb") : null, applying = false;
  function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }
  function parts(p) { return p.split("/").filter(Boolean); }
  function getAt(p) { var o = root; var ks = parts(p); for (var i = 0; i < ks.length; i++) { if (o == null || typeof o !== "object") return undefined; o = o[ks[i]]; } return o; }
  function setAt(p, v) {
    var ks = parts(p), o = root;
    for (var i = 0; i < ks.length - 1; i++) { if (o[ks[i]] == null || typeof o[ks[i]] !== "object") o[ks[i]] = {}; o = o[ks[i]]; }
    var k = ks[ks.length - 1];
    if (v == null) delete o[k]; else o[k] = clone(v);
    for (var n = ks.length - 1; n >= 1; n--) { var par = getAt(ks.slice(0, n).join("/")); if (par && typeof par === "object" && !Object.keys(par).length) { var gp = getAt(ks.slice(0, n - 1).join("/")) || root; delete gp[ks[n - 1]]; } }
    try { var c = clone(root); delete c[".info"]; localStorage.setItem(KEY, JSON.stringify(c)); } catch (e) {}
    sched();
    if (BC && !applying) { try { BC.postMessage({ p: p, v: v == null ? null : clone(v) }); } catch (e) {} }
  }
  if (BC) BC.onmessage = function (m) { applying = true; try { setAt(m.data.p, m.data.v); } finally { applying = false; } };
  function Snap(key, v) { this.key = key; this._v = v; }
  Snap.prototype.val = function () { return this._v === undefined ? null : clone(this._v); };
  Snap.prototype.exists = function () { return this._v != null; };
  var pending = false;
  function sched() { if (pending) return; pending = true; setTimeout(function () { pending = false; fire(); }, 0); }
  function keyOf(p) { var k = parts(p); return k.length ? k[k.length - 1] : null; }
  function fire() {
    L.slice().forEach(function (l) {
      var cur = getAt(l.path), s = JSON.stringify(cur === undefined ? null : cur);
      if (l.type === "value") { if (s !== l.prev) { l.prev = s; l.cb(new Snap(keyOf(l.path), clone(cur))); } return; }
      var prevObj = l.prev ? JSON.parse(l.prev) : {}, curObj = (cur && typeof cur === "object") ? cur : {};
      Object.keys(curObj).forEach(function (k) {
        if (!(k in prevObj)) { if (l.type === "child_added") l.cb(new Snap(k, clone(curObj[k]))); }
        else if (JSON.stringify(prevObj[k]) !== JSON.stringify(curObj[k]) && l.type === "child_changed") l.cb(new Snap(k, clone(curObj[k])));
      });
      Object.keys(prevObj).forEach(function (k) { if (!(k in curObj) && l.type === "child_removed") l.cb(new Snap(k, prevObj[k])); });
      l.prev = JSON.stringify(curObj);
    });
  }
  function Ref(path) { this.path = parts(path).join("/"); this.key = keyOf(this.path); }
  Ref.prototype.child = function (k) { return new Ref(this.path + "/" + k); };
  Object.defineProperty(Ref.prototype, "parent", { get: function () { var k = parts(this.path); k.pop(); return new Ref(k.join("/")); } });
  Ref.prototype.once = function (t) { var p = this.path; return Promise.resolve(new Snap(keyOf(p), clone(getAt(p)))); };
  Ref.prototype.set = function (v) { setAt(this.path, v); return Promise.resolve(); };
  Ref.prototype.remove = function () { setAt(this.path, null); return Promise.resolve(); };
  Ref.prototype.update = function (m) { var b = this.path; Object.keys(m).forEach(function (k) { setAt(b + "/" + k, m[k]); }); return Promise.resolve(); };
  Ref.prototype.onDisconnect = function () { return { remove: function () {} }; };
  Ref.prototype.on = function (type, cb) {
    var cur = getAt(this.path), l = { path: this.path, type: type, cb: cb, ref: this };
    l.prev = type === "value" ? undefined : (type === "child_added" ? "{}" : JSON.stringify(cur && typeof cur === "object" ? cur : {}));
    L.push(l); sched();
  };
  Ref.prototype.off = function (type, cb) { var p = this.path; L = L.filter(function (l) { return !(l.path === p && (!type || l.type === type) && (!cb || l.cb === cb)); }); };
  var app = { database: function () { return { ref: function (p) { return new Ref(p); } }; } };
  window.firebase = { apps: [app], app: function () { return app; }, initializeApp: function () { return app; }, database: function () {} };
  window.__fakefb = { root: function () { return clone(root); }, getAt: function (p) { return clone(getAt(p)); }, setAt: setAt, reset: function () { localStorage.removeItem(KEY); } };
})();
