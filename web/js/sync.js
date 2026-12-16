/* Storage folder: keeps the log saved as real files in a folder you pick.
 *
 * The page writes the same five CSVs a backup download produces, plus the
 * `_meta.json` that data/store.py keeps, into one folder, automatically after every
 * change. Pick the repo's `userdata/` folder and the Python RatingLog reads and
 * appends to exactly the same files, with no import or export step.
 *
 * localStorage stays as the working copy. The folder is the durable one: it
 * survives clearing site data, and it is what Python sees.
 *
 * ── The target contract ──
 * Everything that touches the folder is one "target" object:
 *
 *   permission(ask) -> Promise<'granted' | 'prompt' | 'denied'>
 *   read()          -> Promise<[{ name, text | null, modified }]>   one per file
 *   stamps()        -> Promise<{ name: modified }>                  cheap change check
 *   write(files)    -> Promise                                      [{ name, text }]
 *
 * plus `kind` and `name` for display. `folderTarget()` is the only one today. A
 * database later is another object with these four methods over the same five
 * tables; the reconcile / conflict / auto-save logic below does not change.
 *
 * Needs the File System Access API (Chrome, Edge). Elsewhere the page says so
 * and the download / upload backup is the way to keep a copy.
 *
 * Exposed as window.Sillage.Sync.
 */
(function (root) {
  'use strict';

  var Sillage = root.Sillage = root.Sillage || {};
  var Store = Sillage.Store;

  var META_FILE = '_meta.json';
  var DB_NAME = 'sillage-storage', DB_STORE = 'handles', HANDLE_KEY = 'folder';
  var WRITE_DELAY_MS = 250;

  /* off | unsupported | connecting | needs-permission | connected | conflict | error */
  var status = 'off';
  var target = null;
  var message = '';
  var conflict = null;      /* { reason, report, snap, folder, browser } */
  var lastSaved = null;
  var known = {};           /* file name -> lastModified after our own last read or write */
  var applying = false;     /* loading the folder into the store must not echo back out */
  var dirty = false;        /* a change is waiting to be written */
  var timer = null;
  var writing = null;
  var listeners = [];

  function notify(event) {
    listeners.forEach(function (fn) {
      try { fn(event || { type: 'status' }); } catch (err) { root.console.error(err); }
    });
  }

  function setStatus(next, text) {
    status = next;
    message = text || '';
    if (next !== 'conflict') conflict = null;
    notify({ type: 'status' });
  }

  function fail(err) {
    if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
      setStatus('needs-permission');
      return;
    }
    root.console.error('Sillage: storage folder', err);
    setStatus('error', (err && err.message) || String(err));
  }

  /* ── the folder target ─────────────────────────────────────────────────────── */

  function fileNames() {
    return Store.exportFiles().map(function (f) { return f.name; }).concat([META_FILE]);
  }

  function folderTarget(handle) {
    function readOne(name, withText) {
      return handle.getFileHandle(name)
        .then(function (fh) { return fh.getFile(); })
        .then(function (file) {
          if (!withText) return { name: name, text: null, modified: file.lastModified };
          return file.text().then(function (text) {
            return { name: name, text: text, modified: file.lastModified };
          });
        }, function (err) {
          if (err && (err.name === 'NotFoundError' || err.name === 'TypeMismatchError')) {
            return { name: name, text: null, modified: 0 };
          }
          throw err;
        });
    }

    return {
      kind: 'folder',
      name: handle.name,
      handle: handle,
      permission: function (ask) {
        var opts = { mode: 'readwrite' };
        if (typeof handle.queryPermission !== 'function') return Promise.resolve('granted');
        return handle.queryPermission(opts).then(function (state) {
          if (state === 'granted' || !ask) return state;
          return handle.requestPermission(opts);
        });
      },
      read: function () {
        return Promise.all(fileNames().map(function (n) { return readOne(n, true); }));
      },
      stamps: function () {
        return Promise.all(fileNames().map(function (n) { return readOne(n, false); }))
          .then(function (entries) {
            var out = {};
            entries.forEach(function (e) { out[e.name] = e.modified; });
            return out;
          });
      },
      /* One file at a time. createWritable() writes to a temporary file and swaps it
       * in on close(), so a crash mid-save leaves the previous file whole. */
      write: function (files) {
        return files.reduce(function (chain, f) {
          return chain.then(function () {
            return handle.getFileHandle(f.name, { create: true })
              .then(function (fh) { return fh.createWritable(); })
              .then(function (w) { return w.write(f.text).then(function () { return w.close(); }); });
          });
        }, Promise.resolve());
      }
    };
  }

  /* ── remembering the folder between visits ─────────────────────────────────
   * A folder handle can be kept in IndexedDB (not localStorage). The browser may
   * still ask again for permission on a later visit; that is its rule, not ours. */

  function idb(mode, work) {
    if (!root.indexedDB) return Promise.resolve(null);
    return new Promise(function (resolve) {
      var open;
      try { open = root.indexedDB.open(DB_NAME, 1); } catch (err) { resolve(null); return; }
      open.onupgradeneeded = function () { open.result.createObjectStore(DB_STORE); };
      open.onerror = function () { resolve(null); };
      open.onsuccess = function () {
        var db = open.result;
        try {
          var tx = db.transaction(DB_STORE, mode);
          var req = work(tx.objectStore(DB_STORE));
          tx.oncomplete = function () { db.close(); resolve(req ? req.result : null); };
          tx.onerror = tx.onabort = function () { db.close(); resolve(null); };
        } catch (err) { db.close(); resolve(null); }
      };
    });
  }
  function rememberHandle(h) { return idb('readwrite', function (s) { return s.put(h, HANDLE_KEY); }); }
  function recallHandle() { return idb('readonly', function (s) { return s.get(HANDLE_KEY); }); }
  function forgetHandle() { return idb('readwrite', function (s) { return s.delete(HANDLE_KEY); }); }

  /* ── reading what the folder holds ─────────────────────────────────────────── */

  function snapshotOf(entries) {
    var csvs = [], stamps = {}, meta = null, metaText = null;
    entries.forEach(function (e) {
      stamps[e.name] = e.modified;
      if (e.name === META_FILE) { metaText = e.text; return; }
      if (e.text !== null) csvs.push({ name: e.name, text: e.text });
    });
    if (metaText !== null) {
      try { meta = JSON.parse(metaText); } catch (err) { meta = { unreadable: true }; }
    }
    return { csvs: csvs, stamps: stamps, meta: meta, report: Store.prepareImport(csvs) };
  }

  /* null when the folder's schema is one this page can use, else why not. Mirrors
   * RatingLog._check_meta: same version or an upgradable older one. */
  function metaProblem(meta) {
    if (!meta) return null;
    if (meta.unreadable) return '_meta.json in that folder is not valid JSON.';
    var v = meta.schema_version;
    if (v === Store.SCHEMA_VERSION || Store.UPGRADABLE_FROM.indexOf(v) !== -1) return null;
    return 'That folder holds a log from schema v' + v + ', and this page speaks v' +
      Store.SCHEMA_VERSION + '. Update the page or the Python code before connecting.';
  }

  /* The meta data/store.py would write: same keys, same upgrade trail. */
  function nextMeta(meta) {
    var now = Store.nowStamp();
    if (!meta) return { schema_version: Store.SCHEMA_VERSION, created_at: now };
    var copy = JSON.parse(JSON.stringify(meta));
    if (copy.schema_version !== Store.SCHEMA_VERSION) {
      (copy.upgrades = copy.upgrades || []).push({ from: copy.schema_version, to: Store.SCHEMA_VERSION, at: now });
      copy.schema_version = Store.SCHEMA_VERSION;
    }
    return copy;
  }

  function countsOf(report) {
    function n(t) { return report.tables[t] ? report.tables[t].accepted : 0; }
    return { perfumes: n('perfumes'), ratings: n('ratings'), combinations: n('combinations'), preferences: n('preferences') };
  }

  function problemsIn(report) { return report.rejected + report.unrecognised.length; }

  function changedOutside(now) {
    return Object.keys(now).concat(Object.keys(known)).some(function (name) {
      return (now[name] || 0) !== (known[name] || 0);
    });
  }

  /* ── loading and writing ───────────────────────────────────────────────────── */

  function applyFolder(snap, why) {
    applying = true;
    try { Store.applyImport(snap.report); } finally { applying = false; }
    known = snap.stamps;
    notify({ type: 'loaded', reason: why, perfumes: Store.summary().perfumes });
  }

  function refreshStamps() {
    return target.stamps().then(function (s) { known = s; });
  }

  function writeLog(meta) {
    var files = Store.exportFiles().map(function (f) { return { name: f.name, text: f.text }; });
    if (meta) files.push({ name: META_FILE, text: JSON.stringify(meta, null, 2) + '\n' });
    return target.write(files).then(refreshStamps).then(function () {
      lastSaved = new Date();
    });
  }

  function writeMetaIfNeeded(meta) {
    var want = nextMeta(meta);
    if (meta && JSON.stringify(want) === JSON.stringify(meta)) return Promise.resolve();
    return target.write([{ name: META_FILE, text: JSON.stringify(want, null, 2) + '\n' }]).then(refreshStamps);
  }

  function setConflict(reason, snap) {
    conflict = {
      reason: reason,          /* differs | invalid | external */
      snap: snap,
      report: snap.report,
      folder: countsOf(snap.report),
      browser: Store.summary()
    };
    status = 'conflict';
    message = '';
    notify({ type: 'status' });
  }

  /* Decide what to do when a folder is (re)connected:
   *   folder empty                 -> save this browser's log into it
   *   folder == browser            -> nothing to do
   *   browser empty                -> load the folder
   *   folder has rows that fail    -> stop and show them; never overwrite silently
   *   both hold different logs     -> ask which one to keep */
  function reconcile(entries) {
    var snap = snapshotOf(entries);
    var problem = metaProblem(snap.meta);
    if (problem) { setStatus('error', problem); return null; }

    if (problemsIn(snap.report)) { setConflict('invalid', snap); return null; }

    /* Each branch below leaves browser and folder identical, so nothing is pending. */
    dirty = false;
    if (snap.report.accepted === 0) {
      return writeLog(nextMeta(snap.meta)).then(function () { setStatus('connected'); });
    }
    if (Store.matchesImport(snap.report)) {
      known = snap.stamps;
      return writeMetaIfNeeded(snap.meta).then(function () { setStatus('connected'); });
    }
    if (Store.isEmpty()) {
      applyFolder(snap, 'connect');
      return writeMetaIfNeeded(snap.meta).then(function () { setStatus('connected'); });
    }
    setConflict('differs', snap);
    return null;
  }

  function connect(t, ask) {
    target = t;
    setStatus('connecting');
    return t.permission(ask).then(function (state) {
      if (state !== 'granted') { setStatus('needs-permission'); return null; }
      return t.read().then(reconcile);
    }).catch(fail);
  }

  /* Write now if a change is waiting. Changes made while the folder is not
   * connected stay in localStorage; reconnecting compares and asks. */
  function flush() {
    if (timer) { root.clearTimeout(timer); timer = null; }
    if (writing) return writing.then(flush);
    if (!dirty || status !== 'connected') return Promise.resolve();
    dirty = false;
    writing = target.stamps().then(function (now) {
      if (!changedOutside(now)) return writeLog(null).then(function () { notify({ type: 'status' }); });
      /* Something else (Python, an editor) changed the files since we last looked.
       * Writing now would throw that away, so stop and ask instead. */
      dirty = true;
      return target.read().then(function (entries) { setConflict('external', snapshotOf(entries)); });
    }).catch(function (err) {
      dirty = true;
      fail(err);
    }).then(function () { writing = null; });
    return writing;
  }

  function schedule() {
    dirty = true;
    if (status !== 'connected') return;
    if (timer) root.clearTimeout(timer);
    timer = root.setTimeout ? root.setTimeout(flush, WRITE_DELAY_MS) : null;
    if (!timer) flush();
  }

  /* When you come back to the page, pick up anything Python wrote meanwhile. */
  function checkOutside() {
    if (status !== 'connected' || writing || dirty) return Promise.resolve(false);
    return target.stamps().then(function (now) {
      if (!changedOutside(now)) return false;
      return target.read().then(function (entries) {
        var snap = snapshotOf(entries);
        var problem = metaProblem(snap.meta);
        if (problem) { setStatus('error', problem); return true; }
        if (problemsIn(snap.report)) { setConflict('invalid', snap); return true; }
        if (Store.matchesImport(snap.report)) { known = snap.stamps; return true; }
        /* Files emptied or deleted outside the page: don't mirror that into the
         * browser without asking. */
        if (snap.report.accepted === 0 && !Store.isEmpty()) { setConflict('external', snap); return true; }
        applyFolder(snap, 'external');
        notify({ type: 'status' });
        return true;
      });
    }).catch(function (err) { fail(err); return false; });
  }

  /* ── public actions ────────────────────────────────────────────────────────── */

  function supported() { return typeof root.showDirectoryPicker === 'function'; }

  function choose() {
    if (!supported()) return Promise.resolve();
    return flush().then(function () {
      return root.showDirectoryPicker({ id: 'sillage-data', mode: 'readwrite' });
    }).then(function (handle) {
      return rememberHandle(handle).then(function () { return connect(folderTarget(handle), true); });
    }, function (err) {
      if (err && err.name === 'AbortError') return null;   /* closed the picker */
      return fail(err);
    });
  }

  function reconnect() {
    return target ? connect(target, true) : choose();
  }

  function disconnect() {
    return flush().then(function () {
      target = null;
      known = {};
      lastSaved = null;
      return forgetHandle();
    }).then(function () { setStatus('off'); });
  }

  /* Conflict answers. */
  function useFolder() {
    if (!conflict || problemsIn(conflict.report)) return Promise.resolve();
    var snap = conflict.snap;
    dirty = false;
    applyFolder(snap, 'chosen');
    return writeMetaIfNeeded(snap.meta).then(function () { setStatus('connected'); }).catch(fail);
  }

  function useBrowser() {
    if (!conflict) return Promise.resolve();
    var meta = conflict.snap.meta;
    if (metaProblem(meta)) meta = null;
    dirty = false;
    return writeLog(nextMeta(meta)).then(function () { setStatus('connected'); }).catch(fail);
  }

  function state() {
    return {
      status: status,
      supported: supported(),
      folder: target ? target.name : null,
      kind: target ? target.kind : null,
      message: message,
      lastSaved: lastSaved,
      pending: dirty,
      conflict: conflict && {
        reason: conflict.reason,
        folder: conflict.folder,
        browser: conflict.browser,
        rejected: conflict.report.tables,
        unrecognised: conflict.report.unrecognised,
        canUseFolder: problemsIn(conflict.report) === 0
      }
    };
  }

  function init() {
    Store.onSave(function () { if (!applying) schedule(); });
    if (!supported()) { setStatus('unsupported'); return Promise.resolve(); }

    if (root.addEventListener) {
      root.addEventListener('focus', checkOutside);
      root.addEventListener('pagehide', function () { flush(); });
    }
    if (root.document && root.document.addEventListener) {
      root.document.addEventListener('visibilitychange', function () {
        if (root.document.visibilityState === 'visible') checkOutside();
        else flush();
      });
    }
    return recallHandle().then(function (handle) {
      if (!handle) { setStatus('off'); return null; }
      return connect(folderTarget(handle), false);
    });
  }

  Sillage.Sync = {
    init: init,
    state: state,
    onChange: function (fn) { listeners.push(fn); },
    choose: choose,
    reconnect: reconnect,
    disconnect: disconnect,
    useFolder: useFolder,
    useBrowser: useBrowser,
    flush: flush,
    checkOutside: checkOutside,
    /* For tests and for a future database target: connect any object that meets
     * the target contract above. */
    connectTarget: function (t) { return connect(t, true); },
    folderTarget: folderTarget,
    META_FILE: META_FILE
  };
})(window);
