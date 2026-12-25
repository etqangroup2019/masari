(() => {
  'use strict';

  const B = window.MASARI_BRIDGE;
  if (!B) return;

  const $ = s => document.querySelector(s);
  const { toast, esc, fmt, tgSet } = B.ui;

  const SQLJS_BASE = 'https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.17.0/';
  const CHUNK_SIZE = 4194304; // 4 MB, matches index.html fetchStore

  const SETTING_LABELS = {
    theme: 'مظهر التطبيق',
    awake: 'إبقاء الشاشة مضاءة',
    amode: 'وضع الصوت في الخلفية',
    abases: 'خوادم وضع الصوت',
    an: 'الانتقال التلقائي للتالي',
    ri: 'سرعة التشغيل',
    rm: 'لون القراءة',
    rview: 'طريقة عرض الكتاب',
    rdir: 'اتجاه الكتاب',
    proxy: 'وسيط Cloudflare',
    dlpref: 'تفضيلات التنزيل',
    qfo: 'تصفية المفضلة',
    vwm: 'عرض الشبكة/القائمة',
    ctlOpen: 'توسيع أزرار المشغّل',
    rzmin: 'تصغير أزرار التكبير'
  };

  let sqlPromise = null;
  let activeDiff = null; // { sourceLabel, remoteSnap, diff }

  function loadSqlJs() {
    if (sqlPromise) return sqlPromise;
    sqlPromise = new Promise((res, rej) => {
      const done = () => {
        if (typeof window.initSqlJs !== 'function') {
          rej(new Error('تعذر تهيئة محرك SQLite'));
          return;
        }
        window.initSqlJs({ locateFile: f => SQLJS_BASE + f }).then(res, rej);
      };
      if (typeof window.initSqlJs === 'function') { done(); return; }
      const sc = document.createElement('script');
      sc.src = SQLJS_BASE + 'sql-wasm.min.js';
      sc.onload = done;
      sc.onerror = () => rej(new Error('تعذر تحميل مكتبة SQLite (تحقق من الاتصال)'));
      document.head.appendChild(sc);
    }).catch(e => { sqlPromise = null; throw e; });
    return sqlPromise;
  }

  function fmtSize(bytes) {
    if (!bytes) return '0 KB';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1048576).toFixed(1) + ' MB';
  }

  function fmtDate(ts) {
    if (!ts) return 'غير معروف';
    try {
      return new Date(ts).toLocaleString('ar', { dateStyle: 'medium', timeStyle: 'short' });
    } catch (e) {
      return new Date(ts).toISOString();
    }
  }

  function renderSyncUI() {
    const m = B.getMeta();
    if (m.includeMedia && m.includeBooks === undefined && m.includeVideos === undefined) {
      m.includeBooks = true;
      m.includeVideos = true;
      delete m.includeMedia;
      B.saveMeta();
    }
    tgSet('s-sbooks', !!m.includeBooks);
    tgSet('s-svids', !!m.includeVideos);
    const devLbl = $('#s-devlbl');
    if (devLbl) devLbl.textContent = m.deviceName || 'جهاز غير مسمّى';

    const st = $('#s-sqlstat');
    if (st) {
      const parts = [];
      if (m.lastExportAt) parts.push('آخر تصدير: ' + fmtDate(m.lastExportAt));
      if (m.lastImportAt) parts.push('آخر استيراد: ' + fmtDate(m.lastImportAt));
      st.textContent = parts.length
        ? parts.join(' • ')
        : 'تصدير ومشاركة كل الإعدادات والقوائم والكتب والتقدّم في ملف واحد أو استيراده ومقارنة التغييرات';
    }
  }

  // ---- IndexedDB helpers for SQLite packing/unpacking
  async function putChunkedMedia(key, u8, mime) {
    await B.idb.delMedia(key).catch(() => {});
    const total = u8.byteLength;
    let n = 0;
    for (let off = 0; off < total; off += CHUNK_SIZE) {
      const slice = u8.subarray(off, Math.min(off + CHUNK_SIZE, total));
      await B.idb.fput(key + ':' + n, new Blob([slice]));
      n++;
    }
    if (n === 0) {
      await B.idb.fput(key + ':0', new Blob([], { type: mime || '' }));
      n = 1;
    }
    await B.idb.fput(key + ':meta', { n, type: mime || '', size: total });
  }

  async function gatherLocalBlobs(state, { includeBooks, includeVideos, selectedBookIds, selectedVideoIds }) {
    const out = [];
    const seen = new Set();
    const enc = new TextEncoder();

    const addStrThumb = async (id, kind) => {
      if (seen.has(id)) return;
      const v = await B.idb.fget(id).catch(() => null);
      if (typeof v === 'string' && v) {
        const u8 = enc.encode(v);
        seen.add(id);
        out.push({ id, kind, mime: 'text/plain', size: u8.byteLength, data: u8, updatedAt: Date.now() });
      }
    };

    // Always include thumbnails (small JPEGs)
    for (const b of state.bks) await addStrThumb('t' + b.id, 'book_thumb');
    for (const p of state.pls) {
      if (p.local) {
        for (const vid of (p.vids || [])) await addStrThumb('lt:' + vid, 'loc_thumb');
      }
    }

    if (includeBooks) {
      for (const b of state.bks) {
        if (!b.off) continue;
        if (selectedBookIds && !selectedBookIds.has(b.id)) continue;
        const blob = await B.idb.fget(b.id).catch(() => null);
        if (blob && typeof blob.arrayBuffer === 'function') {
          const u8 = new Uint8Array(await blob.arrayBuffer());
          out.push({ id: b.id, kind: 'book_pdf', mime: blob.type || 'application/pdf', size: u8.byteLength, data: u8, updatedAt: b.updatedAt || Date.now() });
        }
      }
    }

    if (includeVideos) {
      const locIds = new Set();
      state.pls.forEach(p => { if (p.local) (p.vids || []).forEach(v => locIds.add(v)); });
      for (const k in state.dls) if (state.dls[k] && state.dls[k].fid) locIds.add(state.dls[k].fid);
      for (const lid of locIds) {
        if (selectedVideoIds && !selectedVideoIds.has(lid)) continue;
        for (const prefix of ['lf:', 'la:']) {
          const key = prefix + lid;
          const blob = await B.idb.getMedia(key).catch(() => null);
          if (blob) {
            const u8 = new Uint8Array(await blob.arrayBuffer());
            out.push({ id: key, kind: prefix === 'lf:' ? 'loc_video' : 'loc_audio', mime: blob.type || '', size: u8.byteLength, data: u8, updatedAt: Date.now() });
          }
        }
      }
    }
    return out;
  }

  // ---- Export current app state to genuine SQLite bytes
  async function exportToSqliteBytes(opts = {}) {
    const meta = B.getMeta();
    const includeBooks = opts.includeBooks !== undefined ? !!opts.includeBooks : (opts.includeMedia !== undefined ? !!opts.includeMedia : !!meta.includeBooks);
    const includeVideos = opts.includeVideos !== undefined ? !!opts.includeVideos : (opts.includeMedia !== undefined ? !!opts.includeMedia : !!meta.includeVideos);
    const selectedBookIds = opts.selectedBookIds ? new Set(opts.selectedBookIds) : null;
    const selectedVideoIds = opts.selectedVideoIds ? new Set(opts.selectedVideoIds) : null;
    const SQL = await loadSqlJs();
    const state = B.getState();
    const blobs = await gatherLocalBlobs(state, { includeBooks, includeVideos, selectedBookIds, selectedVideoIds });

    const db = new SQL.Database();
    try {
      db.run(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT, updated_at INTEGER);
        CREATE TABLE playlists (
          id TEXT PRIMARY KEY, type TEXT, title TEXT, thumb TEXT, idx INTEGER, t INTEGER,
          vid TEXT, vt TEXT, n INTEGER, d INTEGER, vids_json TEXT, done INTEGER,
          fav INTEGER, local INTEGER, updated_at INTEGER, deleted_at INTEGER, raw_json TEXT
        );
        CREATE TABLE video_meta (
          vid TEXT PRIMARY KEY, title TEXT, duration INTEGER, progress INTEGER, watched INTEGER, updated_at INTEGER
        );
        CREATE TABLE book_folders (
          id TEXT PRIMARY KEY, title TEXT, fav INTEGER, last_book TEXT, updated_at INTEGER, deleted_at INTEGER
        );
        CREATE TABLE books (
          id TEXT PRIMARY KEY, title TEXT, pages INTEGER, page INTEGER, y REAL, zoom REAL, pz REAL,
          off INTEGER, url TEXT, size INTEGER, fid TEXT, fav INTEGER, updated_at INTEGER, deleted_at INTEGER, raw_json TEXT
        );
        CREATE TABLE downloads (
          ytid TEXT PRIMARY KEY, fid TEXT, folder TEXT, in_place INTEGER, q TEXT, h INTEGER, kind TEXT, ts INTEGER, raw_json TEXT
        );
        CREATE TABLE blobs (
          id TEXT PRIMARY KEY, kind TEXT, mime TEXT, size INTEGER, data BLOB, updated_at INTEGER
        );
      `);

      const now = Date.now();
      const metaEntries = [
        ['schema_version', '1'],
        ['app', 'masari-pwa'],
        ['device_id', meta.deviceId || ''],
        ['device_name', meta.deviceName || ''],
        ['exported_at', String(now)],
        ['exported_iso', new Date(now).toISOString()],
        ['include_books', includeBooks ? '1' : '0'],
        ['include_videos', includeVideos ? '1' : '0'],
        ['include_media', (includeBooks || includeVideos) ? '1' : '0'],
        ['last_pl', state.lastPl || ''],
        ['last_bk', state.lastBk || '']
      ];
      const stMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
      metaEntries.forEach(([k, v]) => stMeta.run([k, String(v)]));
      stMeta.free();

      const stSet = db.prepare('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)');
      for (const k of B.SYNC_KEYS) {
        if (k in state.settings) {
          stSet.run([k, JSON.stringify(state.settings[k]), state.settingsTs[k] || 0]);
        }
      }
      stSet.free();

      const stPl = db.prepare(`INSERT OR REPLACE INTO playlists
        (id,type,title,thumb,idx,t,vid,vt,n,d,vids_json,done,fav,local,updated_at,deleted_at,raw_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      state.pls.forEach(p => {
        stPl.run([
          p.id, p.type || 'pl', p.title || '', p.thumb || '', p.idx | 0, p.t | 0,
          p.vid || '', p.vt || '', p.n | 0, p.d | 0, JSON.stringify(p.vids || []),
          p.done ? 1 : 0, p.fav ? 1 : 0, p.local ? 1 : 0, p.updatedAt || 0, 0, JSON.stringify(p)
        ]);
      });
      for (const id in (state.deleted.pls || {})) {
        const d = state.deleted.pls[id];
        if (!state.pls.some(x => x.id === id)) {
          stPl.run([id, '', d.title || '', '', 0, 0, '', '', 0, 0, '[]', 0, 0, 0, d.deletedAt || 0, d.deletedAt || 0, '{}']);
        }
      }
      stPl.free();

      const allVids = new Set([
        ...Object.keys(state.titles), ...Object.keys(state.durs),
        ...Object.keys(state.vprog), ...Object.keys(state.vwatched)
      ]);
      const stVm = db.prepare('INSERT INTO video_meta (vid,title,duration,progress,watched,updated_at) VALUES (?,?,?,?,?,?)');
      for (const vid of allVids) {
        stVm.run([
          vid, state.titles[vid] || '', state.durs[vid] | 0,
          state.vprog[vid] | 0, state.vwatched[vid] ? 1 : 0, state.vprogTs[vid] || 0
        ]);
      }
      stVm.free();

      const stBf = db.prepare('INSERT OR REPLACE INTO book_folders (id,title,fav,last_book,updated_at,deleted_at) VALUES (?,?,?,?,?,?)');
      state.bfs.forEach(f => {
        stBf.run([f.id, f.title || '', f.fav ? 1 : 0, f.last || '', f.updatedAt || 0, 0]);
      });
      for (const id in (state.deleted.bfs || {})) {
        const d = state.deleted.bfs[id];
        if (!state.bfs.some(x => x.id === id)) {
          stBf.run([id, d.title || '', 0, '', d.deletedAt || 0, d.deletedAt || 0]);
        }
      }
      stBf.free();

      const stBk = db.prepare(`INSERT OR REPLACE INTO books
        (id,title,pages,page,y,zoom,pz,off,url,size,fid,fav,updated_at,deleted_at,raw_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      state.bks.forEach(b => {
        stBk.run([
          b.id, b.title || '', b.pages | 0, b.page || 1, Number(b.y || 0), Number(b.zoom || 1),
          Number(b.pz || 1), b.off ? 1 : 0, b.url || '', b.size | 0, b.fid || '',
          b.fav ? 1 : 0, b.updatedAt || 0, 0, JSON.stringify(b)
        ]);
      });
      for (const id in (state.deleted.bks || {})) {
        const d = state.deleted.bks[id];
        if (!state.bks.some(x => x.id === id)) {
          stBk.run([id, d.title || '', 0, 1, 0, 1, 1, 0, '', 0, '', 0, d.deletedAt || 0, d.deletedAt || 0, '{}']);
        }
      }
      stBk.free();

      const stDl = db.prepare('INSERT INTO downloads (ytid,fid,folder,in_place,q,h,kind,ts,raw_json) VALUES (?,?,?,?,?,?,?,?,?)');
      for (const ytid in state.dls) {
        const e = state.dls[ytid];
        if (e) stDl.run([ytid, e.fid || '', e.folder || '', e.inPlace ? 1 : 0, String(e.q || ''), e.h | 0, e.kind || '', e.ts || 0, JSON.stringify(e)]);
      }
      stDl.free();

      const stBl = db.prepare('INSERT INTO blobs (id,kind,mime,size,data,updated_at) VALUES (?,?,?,?,?,?)');
      blobs.forEach(bl => {
        stBl.run([bl.id, bl.kind, bl.mime, bl.size, bl.data, bl.updatedAt]);
      });
      stBl.free();

      const bytes = db.export();
      const day = new Date(now).toISOString().slice(0, 10);
      return {
        bytes,
        filename: 'masari-backup-' + day + '.sqlite',
        stats: {
          pls: state.pls.length,
          bks: state.bks.length,
          blobs: blobs.length,
          size: bytes.byteLength,
          includeBooks,
          includeVideos
        }
      };
    } finally {
      db.close();
    }
  }

  function queryAll(db, sql) {
    const res = db.exec(sql);
    if (!res.length) return [];
    const { columns, values } = res[0];
    return values.map(row => {
      const o = {};
      columns.forEach((c, i) => { o[c] = row[i]; });
      return o;
    });
  }

  // ---- Parse SQLite bytes into a Snapshot
  async function readSqliteBytes(u8) {
    const SQL = await loadSqlJs();
    let db;
    try {
      db = new SQL.Database(u8);
      const tables = new Set(queryAll(db, "SELECT name FROM sqlite_master WHERE type='table'").map(r => r.name));
      if (!tables.has('meta') || !tables.has('playlists') || !tables.has('books')) {
        throw new Error('هذا الملف ليس قاعدة بيانات صالحة لتطبيق مسار');
      }

      const meta = {};
      queryAll(db, 'SELECT key, value FROM meta').forEach(r => { meta[r.key] = r.value; });

      const settings = {};
      const settingsTs = {};
      if (tables.has('settings')) {
        queryAll(db, 'SELECT key, value_json, updated_at FROM settings').forEach(r => {
          try { settings[r.key] = JSON.parse(r.value_json); } catch (e) {}
          settingsTs[r.key] = Number(r.updated_at || 0);
        });
      }

      const pls = [];
      const deleted = { pls: {}, bks: {}, bfs: {} };
      queryAll(db, 'SELECT * FROM playlists').forEach(r => {
        if (r.deleted_at && Number(r.deleted_at) > 0) {
          deleted.pls[r.id] = { id: r.id, title: r.title || '', deletedAt: Number(r.deleted_at) };
          return;
        }
        let item = {};
        try { item = JSON.parse(r.raw_json || '{}'); } catch (e) {}
        item.id = r.id;
        if (!item.type && r.type) item.type = r.type;
        item.title = r.title ?? item.title ?? '';
        item.thumb = r.thumb ?? item.thumb ?? '';
        item.idx = Number(r.idx ?? item.idx ?? 0);
        item.t = Number(r.t ?? item.t ?? 0);
        item.vid = r.vid ?? item.vid ?? '';
        item.vt = r.vt ?? item.vt ?? '';
        item.n = Number(r.n ?? item.n ?? 0);
        item.d = Number(r.d ?? item.d ?? 0);
        try { item.vids = JSON.parse(r.vids_json || '[]'); } catch (e) { item.vids = item.vids || []; }
        if (r.done) item.done = 1; else delete item.done;
        item.fav = !!r.fav;
        if (r.local) item.local = 1; else delete item.local;
        item.updatedAt = Number(r.updated_at || item.updatedAt || 0);
        pls.push(item);
      });

      const titles = {}, durs = {}, vprog = {}, vwatched = {}, vprogTs = {};
      if (tables.has('video_meta')) {
        queryAll(db, 'SELECT * FROM video_meta').forEach(r => {
          if (r.title) titles[r.vid] = r.title;
          if (r.duration > 0) durs[r.vid] = Number(r.duration);
          if (r.progress > 0) vprog[r.vid] = Number(r.progress);
          if (r.watched) vwatched[r.vid] = 1;
          if (r.updated_at) vprogTs[r.vid] = Number(r.updated_at);
        });
      }

      const bfs = [];
      if (tables.has('book_folders')) {
        queryAll(db, 'SELECT * FROM book_folders').forEach(r => {
          if (r.deleted_at && Number(r.deleted_at) > 0) {
            deleted.bfs[r.id] = { id: r.id, title: r.title || '', deletedAt: Number(r.deleted_at) };
            return;
          }
          bfs.push({
            id: r.id,
            title: r.title || '',
            fav: !!r.fav,
            last: r.last_book || null,
            updatedAt: Number(r.updated_at || 0)
          });
        });
      }

      const bks = [];
      queryAll(db, 'SELECT * FROM books').forEach(r => {
        if (r.deleted_at && Number(r.deleted_at) > 0) {
          deleted.bks[r.id] = { id: r.id, title: r.title || '', deletedAt: Number(r.deleted_at) };
          return;
        }
        let b = {};
        try { b = JSON.parse(r.raw_json || '{}'); } catch (e) {}
        b.id = r.id;
        b.title = r.title ?? b.title ?? '';
        b.pages = Number(r.pages ?? b.pages ?? 0);
        b.page = Number(r.page ?? b.page ?? 1);
        b.y = Number(r.y ?? b.y ?? 0);
        b.zoom = Number(r.zoom ?? b.zoom ?? 1);
        b.pz = Number(r.pz ?? b.pz ?? 1);
        b.off = !!r.off;
        b.url = r.url ?? b.url ?? '';
        b.size = Number(r.size ?? b.size ?? 0);
        if (r.fid) b.fid = r.fid; else delete b.fid;
        b.fav = !!r.fav;
        b.updatedAt = Number(r.updated_at || b.updatedAt || 0);
        bks.push(b);
      });

      const dls = {};
      if (tables.has('downloads')) {
        queryAll(db, 'SELECT * FROM downloads').forEach(r => {
          try { dls[r.ytid] = JSON.parse(r.raw_json || '{}'); } catch (e) {
            dls[r.ytid] = { fid: r.fid, folder: r.folder, inPlace: !!r.in_place, q: r.q, h: r.h, kind: r.kind, ts: r.ts };
          }
        });
      }

      const blobsInfo = [];
      const blobMap = new Map();
      if (tables.has('blobs')) {
        queryAll(db, 'SELECT id, kind, mime, size, data, updated_at FROM blobs').forEach(r => {
          const sz = Number(r.size || (r.data && r.data.byteLength) || 0);
          blobsInfo.push({ id: r.id, kind: r.kind, mime: r.mime || '', size: sz, updatedAt: Number(r.updated_at || 0) });
          if (r.data) blobMap.set(r.id, { kind: r.kind, mime: r.mime || '', data: r.data });
        });
      }

      return {
        meta, settings, settingsTs, pls, bks, bfs, titles, durs, vprog, vwatched, vprogTs, dls, deleted,
        lastPl: meta.last_pl || '', lastBk: meta.last_bk || '',
        blobsInfo, blobMap
      };
    } finally {
      if (db) db.close();
    }
  }

  function formatSettingVal(k, v) {
    if (v === undefined) return 'غير محدد';
    if (k === 'theme') return v === 'dark' ? 'داكن' : 'فاتح';
    if (k === 'rm') return { light: 'عادي', sepia: 'ورقي', dark: 'ليلي' }[v] || v;
    if (k === 'rview') return v === 'page' ? 'صفحات' : 'تمرير';
    if (k === 'rdir') return v === 'rtl' ? 'عربي' : 'أجنبي';
    if (k === 'ri') return ([1, 1.25, 1.5, 1.75, 2][v] || 1) + '×';
    if (typeof v === 'boolean') return v ? 'مفعّل' : 'متوقف';
    if (Array.isArray(v)) return v.length + ' عنصر';
    if (typeof v === 'object') return 'مخصص';
    return String(v);
  }

  // ---- Compare local snapshot vs imported snapshot
  function compareSnapshots(local, remote) {
    const settingsDiff = [];
    B.SYNC_KEYS.forEach(k => {
      const hasL = k in local.settings;
      const hasR = k in remote.settings;
      if (!hasL && !hasR) return;
      if (JSON.stringify(local.settings[k]) !== JSON.stringify(remote.settings[k])) {
        settingsDiff.push({
          key: k,
          label: SETTING_LABELS[k] || k,
          localVal: formatSettingVal(k, local.settings[k]),
          remoteVal: formatSettingVal(k, remote.settings[k]),
          localTs: local.settingsTs[k] || 0,
          remoteTs: remote.settingsTs[k] || 0
        });
      }
    });

    const diffList = (lArr, rArr, lDel, rDel, describeFn) => {
      const lMap = new Map(lArr.map(x => [x.id, x]));
      const rMap = new Map(rArr.map(x => [x.id, x]));
      const onlyRemote = [], onlyLocal = [], modified = [], deletedRemote = [], deletedLocal = [];

      rArr.forEach(r => {
        const l = lMap.get(r.id);
        if (!l) {
          const ld = lDel && lDel[r.id];
          if (ld && ld.deletedAt > (r.updatedAt || 0)) deletedLocal.push({ id: r.id, title: r.title || ld.title, item: r, deletedAt: ld.deletedAt });
          else onlyRemote.push(r);
        } else {
          const d = describeFn(l, r);
          if (d) modified.push({ id: r.id, title: r.title || l.title, detail: d, local: l, remote: r });
        }
      });

      lArr.forEach(l => {
        if (!rMap.has(l.id)) {
          const rd = rDel && rDel[l.id];
          if (rd && rd.deletedAt > (l.updatedAt || 0)) deletedRemote.push({ id: l.id, title: l.title || rd.title, item: l, deletedAt: rd.deletedAt });
          else onlyLocal.push(l);
        }
      });

      return { onlyRemote, onlyLocal, modified, deletedRemote, deletedLocal };
    };

    const plsDiff = diffList(local.pls, remote.pls, local.deleted.pls, remote.deleted.pls, (l, r) => {
      const parts = [];
      if (l.title !== r.title) parts.push(`الاسم: «${l.title}» ↔ «${r.title}»`);
      if (!!l.fav !== !!r.fav) parts.push('المفضلة مختلفة');
      const lv = (l.vids || []).length, rv = (r.vids || []).length;
      if (lv !== rv) parts.push(`عدد الفيديوهات: ${lv} ↔ ${rv}`);
      if ((l.idx | 0) !== (r.idx | 0) || Math.abs((l.t | 0) - (r.t | 0)) > 5 || !!l.done !== !!r.done) {
        const lp = l.done ? 'مكتمل' : (l.type === 'v' ? fmt(l.t) : `#${(l.idx | 0) + 1} (${fmt(l.t)})`);
        const rp = r.done ? 'مكتمل' : (r.type === 'v' ? fmt(r.t) : `#${(r.idx | 0) + 1} (${fmt(r.t)})`);
        parts.push(`التقدّم: ${lp} ↔ ${rp}`);
      }
      return parts.join(' • ');
    });

    const bksDiff = diffList(local.bks, remote.bks, local.deleted.bks, remote.deleted.bks, (l, r) => {
      const parts = [];
      if (l.title !== r.title) parts.push(`الاسم: «${l.title}» ↔ «${r.title}»`);
      if (!!l.fav !== !!r.fav) parts.push('المفضلة مختلفة');
      if (!!l.done !== !!r.done) parts.push('حالة القراءة مختلفة');
      if ((l.page || 1) !== (r.page || 1)) parts.push(`الصفحة: ${l.page || 1} ↔ ${r.page || 1}`);
      return parts.join(' • ');
    });

    const bfsDiff = diffList(local.bfs, remote.bfs, local.deleted.bfs, remote.deleted.bfs, (l, r) => {
      const parts = [];
      if (l.title !== r.title) parts.push(`الاسم: «${l.title}» ↔ «${r.title}»`);
      if (!!l.fav !== !!r.fav) parts.push('المفضلة مختلفة');
      return parts.join(' • ');
    });

    let vidProgChanges = 0;
    const allVids = new Set([...Object.keys(local.vprog), ...Object.keys(remote.vprog), ...Object.keys(local.vwatched), ...Object.keys(remote.vwatched)]);
    for (const v of allVids) {
      if (!!local.vwatched[v] !== !!remote.vwatched[v] || Math.abs((local.vprog[v] || 0) - (remote.vprog[v] || 0)) > 5) {
        vidProgChanges++;
      }
    }

    const bookBlobs = (remote.blobsInfo || []).filter(b => b.kind === 'book_pdf');
    const videoBlobs = (remote.blobsInfo || []).filter(b => b.kind === 'loc_video' || b.kind === 'loc_audio');
    const thumbBlobs = (remote.blobsInfo || []).filter(b => b.kind === 'book_thumb' || b.kind === 'loc_thumb');
    const bookBlobsBytes = bookBlobs.reduce((a, b) => a + (b.size || 0), 0);
    const videoBlobsBytes = videoBlobs.reduce((a, b) => a + (b.size || 0), 0);

    return {
      settingsDiff,
      plsDiff,
      bksDiff,
      bfsDiff,
      vidProgChanges,
      bookBlobsCount: bookBlobs.length,
      bookBlobsBytes,
      videoBlobsCount: videoBlobs.length,
      videoBlobsBytes,
      mediaBlobsCount: bookBlobs.length + videoBlobs.length,
      mediaBytes: bookBlobsBytes + videoBlobsBytes,
      thumbBlobsCount: thumbBlobs.length
    };
  }

  function mergeItems(localArr, remoteArr, localDel, remoteDel, policy, mergePairFn) {
    const rMap = new Map(remoteArr.map(x => [x.id, x]));
    const out = [];
    const seen = new Set();

    const mergedDel = { ...(localDel || {}) };
    for (const id in (remoteDel || {})) {
      const rd = remoteDel[id];
      if (!mergedDel[id] || rd.deletedAt > mergedDel[id].deletedAt) mergedDel[id] = rd;
    }

    for (const l of localArr) {
      seen.add(l.id);
      const r = rMap.get(l.id);
      if (!r) {
        const rd = remoteDel && remoteDel[l.id];
        if (rd && rd.deletedAt > (l.updatedAt || 0)) continue;
        out.push(l);
      } else {
        out.push(mergePairFn(l, r, policy));
      }
    }
    for (const r of remoteArr) {
      if (seen.has(r.id)) continue;
      const ld = localDel && localDel[r.id];
      if (ld && ld.deletedAt > (r.updatedAt || 0)) continue;
      out.push(r);
    }

    for (const it of out) delete mergedDel[it.id];
    return { items: out, deleted: mergedDel };
  }

  function mergePlaylistPair(l, r, policy) {
    const lTs = l.updatedAt || 0, rTs = r.updatedAt || 0;
    const newestIsRemote = rTs > lTs;
    const base = newestIsRemote ? { ...r } : { ...l };

    const lVids = l.vids || [], rVids = r.vids || [];
    if (lVids.length && !rVids.length) { base.vids = lVids; base.n = l.n || lVids.length; }
    else if (rVids.length && !lVids.length) { base.vids = rVids; base.n = r.n || rVids.length; }
    else if (rVids.length > lVids.length && !newestIsRemote) { base.vids = rVids; base.n = Math.max(l.n || 0, r.n || rVids.length); }

    if (!base.thumb) base.thumb = l.thumb || r.thumb || '';

    if (policy === 'furthest') {
      const lScore = l.done ? 1e9 : ((l.idx | 0) * 1e5 + (l.t | 0));
      const rScore = r.done ? 1e9 : ((r.idx | 0) * 1e5 + (r.t | 0));
      const pSrc = rScore > lScore ? r : l;
      base.idx = pSrc.idx | 0;
      base.t = pSrc.t | 0;
      base.vid = pSrc.vid || base.vid || '';
      base.vt = pSrc.vt || base.vt || '';
      if (pSrc.done) base.done = 1; else delete base.done;
    }

    base.updatedAt = Math.max(lTs, rTs);
    return base;
  }

  function mergeBookPair(l, r, policy) {
    const lTs = l.updatedAt || 0, rTs = r.updatedAt || 0;
    const newestIsRemote = rTs > lTs;
    const base = newestIsRemote ? { ...r } : { ...l };
    if (!base.pages) base.pages = l.pages || r.pages || 0;
    if (!base.size) base.size = l.size || r.size || 0;

    if (policy === 'furthest') {
      const lPos = (l.page || 1) + (l.y || 0);
      const rPos = (r.page || 1) + (r.y || 0);
      const pSrc = rPos > lPos ? r : l;
      base.page = pSrc.page || 1;
      base.y = pSrc.y || 0;
    }

    base.updatedAt = Math.max(lTs, rTs);
    return base;
  }

  async function applySyncMerge({ remoteSnap, mode, categories, conflictPolicy }) {
    const local = B.getState();
    const policy = conflictPolicy || 'newest';
    const isPull = mode === 'pull';

    const next = {
      settings: { ...local.settings },
      settingsTs: { ...local.settingsTs },
      pls: local.pls,
      bks: local.bks,
      bfs: local.bfs,
      titles: { ...local.titles },
      durs: { ...local.durs },
      vprog: { ...local.vprog },
      vwatched: { ...local.vwatched },
      vprogTs: { ...local.vprogTs },
      dls: { ...local.dls },
      deleted: JSON.parse(JSON.stringify(local.deleted))
    };

    if (categories.settings) {
      if (isPull) {
        next.settings = { ...remoteSnap.settings };
        next.settingsTs = { ...remoteSnap.settingsTs };
      } else {
        for (const k of B.SYNC_KEYS) {
          const hasR = k in remoteSnap.settings;
          const hasL = k in local.settings;
          if (!hasR) continue;
          const rTs = remoteSnap.settingsTs[k] || 0;
          const lTs = local.settingsTs[k] || 0;
          if (!hasL || rTs > lTs) {
            next.settings[k] = remoteSnap.settings[k];
            next.settingsTs[k] = rTs;
          }
        }
      }
    }

    if (categories.playlists) {
      if (isPull) {
        next.pls = remoteSnap.pls;
        next.deleted.pls = remoteSnap.deleted.pls || {};
        next.titles = { ...local.titles, ...remoteSnap.titles };
        next.durs = { ...local.durs, ...remoteSnap.durs };
        next.vprog = { ...remoteSnap.vprog };
        next.vwatched = { ...remoteSnap.vwatched };
        next.vprogTs = { ...remoteSnap.vprogTs };
        next.dls = { ...local.dls, ...remoteSnap.dls };
        if (remoteSnap.lastPl) next.lastPl = remoteSnap.lastPl;
      } else {
        const mp = mergeItems(local.pls, remoteSnap.pls, local.deleted.pls, remoteSnap.deleted.pls, policy, mergePlaylistPair);
        next.pls = mp.items;
        next.deleted.pls = mp.deleted;

        for (const k in remoteSnap.titles) if (remoteSnap.titles[k] && !next.titles[k]) next.titles[k] = remoteSnap.titles[k];
        for (const k in remoteSnap.durs) if (remoteSnap.durs[k] > 0 && !next.durs[k]) next.durs[k] = remoteSnap.durs[k];
        for (const k in remoteSnap.dls) if (!next.dls[k]) next.dls[k] = remoteSnap.dls[k];

        const allVids = new Set([
          ...Object.keys(local.vprog), ...Object.keys(remoteSnap.vprog),
          ...Object.keys(local.vwatched), ...Object.keys(remoteSnap.vwatched)
        ]);
        for (const vid of allVids) {
          const lTs = local.vprogTs[vid] || 0;
          const rTs = remoteSnap.vprogTs[vid] || 0;
          if (policy === 'furthest') {
            if (local.vwatched[vid] || remoteSnap.vwatched[vid]) {
              next.vwatched[vid] = 1;
              delete next.vprog[vid];
            } else {
              const p = Math.max(local.vprog[vid] || 0, remoteSnap.vprog[vid] || 0);
              if (p > 0) next.vprog[vid] = p;
            }
            next.vprogTs[vid] = Math.max(lTs, rTs);
          } else {
            const useRemote = rTs > lTs || (!(vid in local.vprog) && !(vid in local.vwatched) && ((vid in remoteSnap.vprog) || (vid in remoteSnap.vwatched)));
            if (useRemote) {
              if (remoteSnap.vwatched[vid]) { next.vwatched[vid] = 1; delete next.vprog[vid]; }
              else { delete next.vwatched[vid]; if (remoteSnap.vprog[vid]) next.vprog[vid] = remoteSnap.vprog[vid]; else delete next.vprog[vid]; }
              next.vprogTs[vid] = rTs;
            }
          }
        }
      }
    }

    if (categories.books) {
      if (isPull) {
        next.bfs = remoteSnap.bfs;
        next.bks = remoteSnap.bks;
        next.deleted.bfs = remoteSnap.deleted.bfs || {};
        next.deleted.bks = remoteSnap.deleted.bks || {};
        if (remoteSnap.lastBk) next.lastBk = remoteSnap.lastBk;
      } else {
        const mf = mergeItems(local.bfs, remoteSnap.bfs, local.deleted.bfs, remoteSnap.deleted.bfs, policy, (l, r) => (r.updatedAt || 0) > (l.updatedAt || 0) ? { ...r } : { ...l });
        const mb = mergeItems(local.bks, remoteSnap.bks, local.deleted.bks, remoteSnap.deleted.bks, policy, mergeBookPair);
        next.bfs = mf.items;
        next.deleted.bfs = mf.deleted;
        next.bks = mb.items;
        next.deleted.bks = mb.deleted;
      }
    }

    const wantBookFiles = categories.bookFiles !== undefined ? categories.bookFiles : !!categories.media;
    const wantVideoFiles = categories.videoFiles !== undefined ? categories.videoFiles : !!categories.media;
    const dec = new TextDecoder();
    let mediaRestored = 0;
    if (remoteSnap.blobMap && remoteSnap.blobMap.size) {
      for (const [id, bl] of remoteSnap.blobMap.entries()) {
        if (bl.kind === 'book_thumb' || bl.kind === 'loc_thumb') {
          const existing = await B.idb.fget(id).catch(() => null);
          if (!existing || isPull) {
            await B.idb.fput(id, dec.decode(bl.data)).catch(() => {});
          }
        } else if (bl.kind === 'book_pdf' && wantBookFiles) {
          const existing = await B.idb.fget(id).catch(() => null);
          if (!existing || isPull) {
            await B.idb.fput(id, new Blob([bl.data], { type: bl.mime || 'application/pdf' })).catch(() => {});
            mediaRestored++;
          }
        } else if ((bl.kind === 'loc_video' || bl.kind === 'loc_audio') && wantVideoFiles) {
          const existing = await B.idb.fget(id + ':meta').catch(() => null);
          if (!existing || isPull) {
            await putChunkedMedia(id, bl.data, bl.mime).catch(() => {});
            mediaRestored++;
          }
        }
      }
    }

    const m = B.getMeta();
    m.lastImportAt = Date.now();
    B.saveMeta();

    B.applyState(next);
    return { mediaRestored };
  }

  // ---- Comparison Dialog UI
  function openDiffModal({ sourceLabel, remoteSnap }) {
    const local = B.getState();
    const diff = compareSnapshots(local, remoteSnap);
    activeDiff = { sourceLabel, remoteSnap, diff };

    const rm = remoteSnap.meta || {};
    $('#sd-meta').innerHTML =
      `<div><b>الملف:</b> ${esc(sourceLabel)}</div>` +
      `<div><b>الجهاز المصدّر:</b> ${esc(rm.device_name || 'غير معروف')} • <b>التاريخ:</b> ${esc(fmtDate(Number(rm.exported_at || 0)))}</div>` +
      `<div><b>المحتوى في الملف:</b> ${remoteSnap.pls.length} قائمة/فيديو • ${remoteSnap.bks.length} كتاب • ${diff.mediaBlobsCount} ملف مرفق (${fmtSize(diff.mediaBytes)})</div>`;

    const plTotal = diff.plsDiff.onlyRemote.length + diff.plsDiff.onlyLocal.length + diff.plsDiff.modified.length + diff.plsDiff.deletedRemote.length + diff.plsDiff.deletedLocal.length;
    const bkTotal = diff.bksDiff.onlyRemote.length + diff.bksDiff.onlyLocal.length + diff.bksDiff.modified.length + diff.bksDiff.deletedRemote.length + diff.bksDiff.deletedLocal.length +
      diff.bfsDiff.onlyRemote.length + diff.bfsDiff.onlyLocal.length + diff.bfsDiff.modified.length;

    const mediaParts = [];
    if (diff.bookBlobsCount) mediaParts.push(diff.bookBlobsCount + ' كتاب (' + fmtSize(diff.bookBlobsBytes) + ')');
    if (diff.videoBlobsCount) mediaParts.push(diff.videoBlobsCount + ' فيديو/صوت (' + fmtSize(diff.videoBlobsBytes) + ')');

    $('#sd-grid').innerHTML = `
      <div class="sd-stat"><b>الإعدادات</b><small>${diff.settingsDiff.length ? diff.settingsDiff.length + ' اختلاف' : 'متطابقة'}</small></div>
      <div class="sd-stat"><b>القوائم والفيديوهات</b><small>${plTotal || diff.vidProgChanges ? `${plTotal} تغيير • ${diff.vidProgChanges} تقدّم فيديو` : 'متطابقة'}</small></div>
      <div class="sd-stat"><b>الكتب والمجلدات</b><small>${bkTotal ? bkTotal + ' تغيير' : 'متطابقة'}</small></div>
      <div class="sd-stat"><b>المرفقات (PDF/فيديو)</b><small>${mediaParts.length ? mediaParts.join(' • ') : 'غير مضمّنة'}</small></div>
    `;

    const rows = [];
    const pushRow = (tagCls, tagTxt, title, sub) => {
      rows.push(`<div class="sd-item"><div><b>${esc(title)}</b>${sub ? `<div class="sub" style="white-space:normal">${esc(sub)}</div>` : ''}</div><span class="sd-tag ${tagCls}">${tagTxt}</span></div>`);
    };

    diff.settingsDiff.forEach(s => pushRow('upd', 'إعداد', s.label, `محلي: ${s.localVal} ↔ الملف: ${s.remoteVal}`));
    diff.plsDiff.onlyRemote.forEach(p => pushRow('add', 'جديد (في الملف)', p.title || p.id, p.type === 'v' ? 'فيديو' : `قائمة (${p.n || (p.vids || []).length})`));
    diff.plsDiff.onlyLocal.forEach(p => pushRow('add', 'جديد (محلي)', p.title || p.id, 'موجود في هذا الجهاز فقط'));
    diff.plsDiff.modified.forEach(m => pushRow('upd', 'تحديث قائمة', m.title, m.detail));
    diff.plsDiff.deletedRemote.forEach(d => pushRow('del', 'حُذف (في الملف)', d.title || d.id, 'محذوف في قاعدة البيانات المستوردة'));
    diff.plsDiff.deletedLocal.forEach(d => pushRow('del', 'حُذف (محلي)', d.title || d.id, 'محذوف في هذا الجهاز'));

    diff.bfsDiff.onlyRemote.forEach(f => pushRow('add', 'مجلد (في الملف)', f.title, 'مجلد كتب'));
    diff.bfsDiff.onlyLocal.forEach(f => pushRow('add', 'مجلد (محلي)', f.title, 'مجلد كتب محلي'));
    diff.bfsDiff.modified.forEach(m => pushRow('upd', 'تحديث مجلد', m.title, m.detail));

    diff.bksDiff.onlyRemote.forEach(b => pushRow('add', 'كتاب (في الملف)', b.title || b.id, `صفحة ${b.page || 1} من ${b.pages || '?'}`));
    diff.bksDiff.onlyLocal.forEach(b => pushRow('add', 'كتاب (محلي)', b.title || b.id, 'موجود في هذا الجهاز فقط'));
    diff.bksDiff.modified.forEach(m => pushRow('upd', 'تحديث كتاب', m.title, m.detail));
    diff.bksDiff.deletedRemote.forEach(d => pushRow('del', 'حُذف (في الملف)', d.title || d.id, 'كتاب محذوف في قاعدة البيانات المستوردة'));
    diff.bksDiff.deletedLocal.forEach(d => pushRow('del', 'حُذف (محلي)', d.title || d.id, 'كتاب محذوف محليًا'));

    if (diff.vidProgChanges && !rows.length) {
      pushRow('upd', 'تقدّم', 'تقدّم الفيديوهات الفردية', diff.vidProgChanges + ' فيديو مختلف في التقدّم أو علامة المشاهدة');
    }

    $('#sd-list').innerHTML = rows.length
      ? rows.join('')
      : '<div class="sub" style="text-align:center;padding:18px;white-space:normal">لا توجد اختلافات — المحتوى متطابق مع هذا الجهاز.</div>';

    $('#sd-c-bpdf').disabled = diff.bookBlobsCount === 0;
    $('#sd-c-bpdf').checked = diff.bookBlobsCount > 0;
    $('#sd-c-vmed').disabled = diff.videoBlobsCount === 0;
    $('#sd-c-vmed').checked = diff.videoBlobsCount > 0;
    $('#syncdiff').showModal();
  }

  function readDiffOptions() {
    return {
      categories: {
        settings: $('#sd-c-set').checked,
        playlists: $('#sd-c-pl').checked,
        books: $('#sd-c-bk').checked,
        bookFiles: $('#sd-c-bpdf').checked,
        videoFiles: $('#sd-c-vmed').checked
      },
      conflictPolicy: $('#sd-policy').value
    };
  }

  $('#sd-close').onclick = () => $('#syncdiff').close();
  $('#sd-merge').onclick = async () => {
    if (!activeDiff) return;
    const opts = readDiffOptions();
    const { mediaRestored } = await applySyncMerge({ remoteSnap: activeDiff.remoteSnap, mode: 'merge', ...opts });
    $('#syncdiff').close();
    toast('تم دمج التغييرات بنجاح' + (mediaRestored ? ` (واستعادة ${mediaRestored} ملف)` : ''));
  };
  $('#sd-pull').onclick = async () => {
    if (!activeDiff) return;
    if (!confirm('سيتم استبدال الفئات المحددة في هذا الجهاز بما في ملف SQLite. هل تتابع؟')) return;
    const opts = readDiffOptions();
    const { mediaRestored } = await applySyncMerge({ remoteSnap: activeDiff.remoteSnap, mode: 'pull', ...opts });
    $('#syncdiff').close();
    toast('تم استيراد النسخة وتطبيقها' + (mediaRestored ? ` (واستعادة ${mediaRestored} ملف)` : ''));
  };

  // ---- SQLite Export / Share / Import
  let pendingExport = null; // { shareMode, bookItems, vidItems }

  async function runSqlExport(shareMode, exportOpts = {}) {
    try {
      toast('جارٍ إنشاء قاعدة بيانات SQLite…');
      const res = await exportToSqliteBytes(exportOpts);
      const m = B.getMeta();
      m.lastExportAt = Date.now();
      B.saveMeta();
      renderSyncUI();

      const blob = new Blob([res.bytes], { type: 'application/x-sqlite3' });
      if (shareMode && navigator.share) {
        const file = new File([blob], res.filename, { type: 'application/x-sqlite3' });
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title: 'نسخة مسار الاحتياطية (SQLite)' });
          toast('تمت مشاركة قاعدة البيانات (' + fmtSize(res.stats.size) + ')');
          return;
        }
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = res.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('تم تصدير ' + res.filename + ' (' + fmtSize(res.stats.size) + ')');
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      toast((e && e.message) || 'تعذر تصدير قاعدة البيانات');
    }
  }

  async function collectExportCandidates(includeBooks, includeVideos) {
    const state = B.getState();
    const bookItems = [];
    const vidItems = [];

    if (includeBooks) {
      const fMap = new Map(state.bfs.map(f => [f.id, f.title]));
      for (const b of state.bks) {
        if (!b.off) continue;
        const blob = await B.idb.fget(b.id).catch(() => null);
        if (blob && typeof blob.arrayBuffer === 'function') {
          bookItems.push({
            id: b.id,
            title: b.title || 'كتاب',
            sub: b.fid ? (fMap.get(b.fid) || '') : '',
            size: blob.size || b.size || 0
          });
        }
      }
    }

    if (includeVideos) {
      const seen = new Set();
      const entries = [];
      state.pls.forEach(p => {
        if (!p.local) return;
        (p.vids || []).forEach(vid => {
          if (seen.has(vid)) return;
          seen.add(vid);
          entries.push({
            id: vid,
            title: state.titles[vid] || p.title || vid,
            sub: p.type === 'v' ? '' : p.title
          });
        });
      });
      for (const k in state.dls) {
        const d = state.dls[k];
        if (!d || !d.fid || seen.has(d.fid)) continue;
        seen.add(d.fid);
        entries.push({
          id: d.fid,
          title: state.titles[d.fid] || state.titles[k] || d.fid,
          sub: 'تنزيل محلي'
        });
      }
      for (const it of entries) {
        const mf = await B.idb.fget('lf:' + it.id + ':meta').catch(() => null);
        const ma = await B.idb.fget('la:' + it.id + ':meta').catch(() => null);
        const sz = ((mf && mf.size) || 0) + ((ma && ma.size) || 0);
        if (mf || ma) vidItems.push({ ...it, size: sz });
      }
    }

    return { bookItems, vidItems };
  }

  function updateExportSummary() {
    if (!pendingExport) return;
    const bChks = [...document.querySelectorAll('#ex-blist input[type=checkbox]')];
    const vChks = [...document.querySelectorAll('#ex-vlist input[type=checkbox]')];
    let bCount = 0, vCount = 0, totalBytes = 0;
    bChks.forEach(c => { if (c.checked) { bCount++; totalBytes += Number(c.dataset.sz || 0); } });
    vChks.forEach(c => { if (c.checked) { vCount++; totalBytes += Number(c.dataset.sz || 0); } });

    const parts = [];
    if (!$('#ex-bsec').hidden) parts.push(`${bCount} / ${bChks.length} كتاب`);
    if (!$('#ex-vsec').hidden) parts.push(`${vCount} / ${vChks.length} فيديو/صوت`);
    $('#ex-tot').innerHTML = `<b>المحدد:</b> ${parts.join(' • ')}<br><b>الحجم التقديري للملفات المرفقة:</b> ${fmtSize(totalBytes)}`;

    if ($('#ex-ball')) $('#ex-ball').textContent = bChks.length && bCount === bChks.length ? 'إلغاء الكل' : 'تحديد الكل';
    if ($('#ex-vall')) $('#ex-vall').textContent = vChks.length && vCount === vChks.length ? 'إلغاء الكل' : 'تحديد الكل';
  }

  async function handleSqlExport(shareMode) {
    const m = B.getMeta();
    const incB = !!m.includeBooks;
    const incV = !!m.includeVideos;
    if (!incB && !incV) {
      await runSqlExport(shareMode, {});
      return;
    }

    toast('جارٍ تجهيز قائمة الملفات…');
    const { bookItems, vidItems } = await collectExportCandidates(incB, incV);
    if (!bookItems.length && !vidItems.length) {
      await runSqlExport(shareMode, { selectedBookIds: new Set(), selectedVideoIds: new Set() });
      return;
    }

    pendingExport = { shareMode, bookItems, vidItems };
    $('#ex-bsec').hidden = !incB || !bookItems.length;
    $('#ex-vsec').hidden = !incV || !vidItems.length;

    const renderList = (el, items) => {
      el.innerHTML = items.map(it =>
        `<label class="ex-row"><input type="checkbox" value="${esc(it.id)}" data-sz="${it.size}" checked><div class="ex-inf"><b>${esc(it.title)}</b>${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</div><span class="ex-sz">${fmtSize(it.size)}</span></label>`
      ).join('');
    };
    renderList($('#ex-blist'), bookItems);
    renderList($('#ex-vlist'), vidItems);
    $('#ex-go').textContent = shareMode ? 'مشاركة الآن' : 'تصدير الآن';
    updateExportSummary();
    $('#sqlexpdlg').showModal();
  }

  $('#ex-blist').onchange = updateExportSummary;
  $('#ex-vlist').onchange = updateExportSummary;
  $('#ex-ball').onclick = () => {
    const chks = [...document.querySelectorAll('#ex-blist input[type=checkbox]')];
    const allOn = chks.every(c => c.checked);
    chks.forEach(c => { c.checked = !allOn; });
    updateExportSummary();
  };
  $('#ex-vall').onclick = () => {
    const chks = [...document.querySelectorAll('#ex-vlist input[type=checkbox]')];
    const allOn = chks.every(c => c.checked);
    chks.forEach(c => { c.checked = !allOn; });
    updateExportSummary();
  };
  $('#ex-close').onclick = $('#ex-no').onclick = () => { pendingExport = null; $('#sqlexpdlg').close(); };
  $('#ex-go').onclick = async () => {
    if (!pendingExport) return;
    const { shareMode } = pendingExport;
    const selectedBookIds = new Set([...document.querySelectorAll('#ex-blist input[type=checkbox]:checked')].map(c => c.value));
    const selectedVideoIds = new Set([...document.querySelectorAll('#ex-vlist input[type=checkbox]:checked')].map(c => c.value));
    pendingExport = null;
    $('#sqlexpdlg').close();
    await runSqlExport(shareMode, { selectedBookIds, selectedVideoIds });
  };

  $('#s-sqlexp').onclick = () => handleSqlExport(false);
  $('#s-sqlshr').onclick = () => handleSqlExport(true);
  $('#s-sqlimp').onclick = () => $('#sqlfi').click();
  $('#sqlfi').onchange = async () => {
    const f = $('#sqlfi').files[0];
    $('#sqlfi').value = '';
    if (!f) return;
    try {
      toast('جارٍ قراءة قاعدة البيانات ومقارنة التغييرات…');
      const u8 = new Uint8Array(await f.arrayBuffer());
      const remoteSnap = await readSqliteBytes(u8);
      openDiffModal({ sourceLabel: f.name, remoteSnap });
    } catch (e) {
      toast((e && e.message) || 'تعذر قراءة ملف SQLite');
    }
  };

  $('#s-sbooks').onclick = () => {
    const m = B.getMeta();
    m.includeBooks = !m.includeBooks;
    B.saveMeta();
    renderSyncUI();
    toast(m.includeBooks ? 'سيتم تضمين ملفات الكتب (PDF) في قاعدة البيانات' : 'سيتم تصدير بيانات الكتب والأغلفة والتقدّم فقط');
  };

  $('#s-svids').onclick = () => {
    const m = B.getMeta();
    m.includeVideos = !m.includeVideos;
    B.saveMeta();
    renderSyncUI();
    toast(m.includeVideos ? 'سيتم تضمين الفيديوهات والصوتيات المحلية في قاعدة البيانات' : 'سيتم تصدير القوائم والتقدّم فقط دون ملفات الفيديو');
  };

  $('#s-devbtn').onclick = () => {
    const m = B.getMeta();
    const nv = prompt('أدخل اسم هذا الجهاز لتمييزه عند مقارنة النسخ:', m.deviceName || '');
    if (nv !== null && nv.trim()) {
      m.deviceName = nv.trim();
      B.saveMeta();
      renderSyncUI();
      toast('تم تحديث اسم الجهاز');
    }
  };

  window.MASARI_SYNC = {
    renderSyncUI,
    exportToSqliteBytes,
    readSqliteBytes,
    compareSnapshots,
    applySyncMerge
  };

  renderSyncUI();
})();
