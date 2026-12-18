/* My Ortho Cases — phone edition: Google Drive backend.
   Loaded before app.js. It answers the same /api/... calls the laptop server answers,
   but reads the "My ortho cases" folder straight from the user's Google Drive
   (Drive for desktop backs the laptop folder up under Computers › My Laptop).
   Nothing is stored anywhere except Google Drive and this phone. */
'use strict';
(function () {
  const CFG = Object.assign({
    clientId: '',
    folderName: 'My ortho cases',
    api: 'https://www.googleapis.com',
    scope: 'https://www.googleapis.com/auth/drive',
    mock: false,
  }, window.MOC_CONFIG || {});
  const VOC = window.MOC_VOCAB;
  const APP_NAME = 'My Ortho Cases';
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const INFO = 'case-info.json';
  const NAMES_FILE = 'ortho-cases-names.json';
  const FILE_FIELDS = 'id,name,mimeType,parents,size,modifiedTime,thumbnailLink,webViewLink';

  const LS = {
    get(k, d) { try { const v = localStorage.getItem('mocd.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('mocd.' + k, JSON.stringify(v)); } catch { /* full or private mode */ } },
    del(k) { try { localStorage.removeItem('mocd.' + k); } catch { /* ignore */ } },
  };
  const escQ = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isoDate = (y, m, d) => {
    const t = new Date(Date.UTC(+y, +m - 1, +d));
    return (+m >= 1 && +m <= 12 && t.getUTCDate() === +d && t.getUTCMonth() === +m - 1)
      ? `${String(y).padStart(4, '0')}-${String(+m).padStart(2, '0')}-${String(+d).padStart(2, '0')}` : '';
  };
  const appUrl = () => location.origin + location.pathname.replace(/index\.html$/, '');
  const nowIso =() => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 19); };

  // ================================================================ sign-in (Google OAuth, redirect flow)
  // A full-page redirect works the same in Safari, Chrome and home-screen apps (popups don't).
  const Auth = {
    tok: LS.get('auth', null), // { t, exp }
    get token() { return CFG.mock ? 'mock' : this.tok?.t; },
    valid(margin = 60e3) { return CFG.mock || (!!this.tok && Date.now() < this.tok.exp - margin); },
    go(silent) {
      const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
      LS.set('oauth', { state, back: location.hash.startsWith('#/') ? location.hash : '#/', silent: !!silent });
      const p = new URLSearchParams({
        client_id: CFG.clientId, redirect_uri: appUrl(),
        response_type: 'token', scope: CFG.scope, include_granted_scopes: 'true', state,
      });
      if (silent) p.set('prompt', 'none');
      const hint = LS.get('email', '');
      if (hint) p.set('login_hint', hint);
      location.assign('https://accounts.google.com/o/oauth2/v2/auth?' + p);
    },
    catchRedirect() { // Google comes back with #access_token=… (or #error=…)
      const h = location.hash;
      if (h.startsWith('#/') || !/(^|[#&])(access_token|error)=/.test(h)) return null;
      const p = new URLSearchParams(h.slice(1));
      const pending = LS.get('oauth', null);
      LS.del('oauth');
      history.replaceState(null, '', location.pathname + location.search + (pending?.back || '#/'));
      if (!pending || p.get('state') !== pending.state) return { error: 'state' };
      if (p.get('error')) return { error: p.get('error'), silent: pending.silent };
      this.tok = { t: p.get('access_token'), exp: Date.now() + (Number(p.get('expires_in')) || 3600) * 1000 };
      LS.set('auth', this.tok);
      return { ok: true };
    },
    renew() { // token ran out while using the app: quick silent trip to Google and back
      LS.del('auth');
      this.tok = null;
      if (!CFG.mock) this.go(true);
    },
  };
  const redirect = Auth.catchRedirect();

  // ================================================================ Drive REST
  async function g(path, { method = 'GET', query, body, headers = {}, as = 'json' } = {}) {
    if (!Auth.valid(20e3)) { Auth.renew(); throw new Error('Signing in again…'); }
    const url = CFG.api + path + (query ? '?' + new URLSearchParams(query) : '');
    const r = await fetch(url, { method, body, headers: { Authorization: 'Bearer ' + Auth.token, ...headers } });
    if (r.status === 401) { Auth.renew(); throw new Error('Signing in again…'); }
    if (!r.ok) {
      let m = r.statusText || String(r.status);
      try { m = (await r.json()).error?.message || m; } catch { /* not json */ }
      const e = new Error('Google Drive: ' + m);
      e.status = r.status;
      throw e;
    }
    if (as === 'json') return r.status === 204 ? null : r.json();
    if (as === 'text') return r.text();
    if (as === 'blob') return r.blob();
    return r;
  }
  async function listAll(q, fields) {
    const out = [];
    let pageToken = '';
    do {
      const query = { q, fields: `nextPageToken,files(${fields})`, pageSize: '1000', spaces: 'drive' };
      if (pageToken) query.pageToken = pageToken;
      const r = await g('/drive/v3/files', { query });
      out.push(...(r.files || []));
      pageToken = r.nextPageToken || '';
    } while (pageToken);
    return out;
  }
  async function pool(items, n, fn) {
    const q = [...items];
    await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => {
      while (q.length) await fn(q.shift());
    }));
  }

  // ================================================================ data (cached on the phone)
  const D = Object.assign({ root: null, folders: [], files: {}, infos: {}, names: {}, at: 0 }, LS.get('data', {}));
  const TEXTS = {};
  let OCRR = LS.get('ocr', {}); // phone-read ID photos: fileId -> { mtime, res }
  const byKey = () => Object.fromEntries(D.folders.map((f) => [f.name, f]));
  const saveData = () => LS.set('data', D);

  // Finding the library. Drive for desktop keeps the name a backed-up folder had when backup began
  // (e.g. the laptop's "My ortho cases" can show up in Drive as "Ortho cases - short"), so the name is
  // only one clue: the names file the laptop app writes there, and the case folders themselves, are others.
  const CASE_DIR = /^\d{4}\.\d{1,2}\.\d{1,2}\s*-/;
  const folderMeta = (id) => g(`/drive/v3/files/${id}`, { query: { fields: 'id,name,mimeType,parents,trashed' } }).catch(() => null);
  async function findRoot() {
    const cands = new Map(); // id -> name
    const add = (f) => { if (f && f.mimeType === FOLDER_MIME && !f.trashed) cands.set(f.id, f.name); };
    const want = CFG.folderName.trim().toLowerCase();
    const named = (await listAll(`name contains '${escQ(CFG.folderName)}' and mimeType = '${FOLDER_MIME}' and trashed = false`,
      'id,name,mimeType')).filter((f) => f.name.trim().toLowerCase() === want);
    named.forEach(add);
    const shared = await listAll(`name = '${NAMES_FILE}' and trashed = false`, 'id,parents');
    for (const pid of new Set(shared.flatMap((f) => f.parents || []))) if (!cands.has(pid)) add(await folderMeta(pid));
    if (!cands.size) { // last resort: the folder that holds case folders with an ID photo
      const r = await g('/drive/v3/files', { query: { q: `(name = 'id.jpg' or name = 'id.jpeg' or name = 'id.png') and trashed = false`,
        fields: 'files(parents)', pageSize: '40', spaces: 'drive' } });
      const seen = new Set();
      for (const cid of [...new Set((r.files || []).flatMap((f) => f.parents || []))].slice(0, 10)) {
        const c = await folderMeta(cid);
        if (!c || !CASE_DIR.test(c.name)) continue;
        for (const p of c.parents || []) if (!seen.has(p)) { seen.add(p); add(await folderMeta(p)); }
      }
    }
    let best = null, most = 0; // take the one holding the most case folders
    for (const [id, name] of cands) {
      const n = (await listAll(`'${id}' in parents and mimeType = '${FOLDER_MIME}' and trashed = false`, 'name'))
        .filter((f) => CASE_DIR.test(f.name)).length;
      if (n > most) { most = n; best = { id, name }; }
    }
    return best || (named[0] ? { id: named[0].id, name: named[0].name } : null);
  }

  async function refresh(tries = 0) {
    const w = WRITES;
    if (!D.root) D.root = await findRoot();
    if (!D.root) { D.folders = []; D.files = {}; saveData(); return; }
    let top;
    try {
      top = await listAll(`'${D.root.id}' in parents and trashed = false`, FILE_FIELDS);
    } catch (e) {
      if (e.status !== 404) throw e;
      D.root = await findRoot(); // folder was moved / recreated
      if (!D.root) { D.folders = []; saveData(); return; }
      top = await listAll(`'${D.root.id}' in parents and trashed = false`, FILE_FIELDS);
    }
    const folders = top.filter((f) => f.mimeType === FOLDER_MIME && !/^[._~]/.test(f.name))
      .map((f) => ({ id: f.id, name: f.name, modifiedTime: f.modifiedTime }));
    const files = {};
    folders.forEach((f) => { files[f.id] = []; });
    const ids = folders.map((f) => f.id);
    const chunks = [];
    for (let i = 0; i < ids.length; i += 30) chunks.push(ids.slice(i, i + 30));
    await pool(chunks, 3, async (ch) => {
      const q = `(${ch.map((id) => `'${id}' in parents`).join(' or ')}) and trashed = false and mimeType != '${FOLDER_MIME}'`;
      for (const f of await listAll(q, FILE_FIELDS)) {
        const p = (f.parents || []).find((x) => files[x]);
        if (p) files[p].push(f);
      }
    });
    // laptop-read names (written by the laptop app next to the case folders)
    const nf = top.find((f) => f.name === NAMES_FILE);
    if (nf && nf.modifiedTime !== D.names._mtime) {
      try {
        const j = await g(`/drive/v3/files/${nf.id}`, { query: { alt: 'media' } });
        D.names = { _mtime: nf.modifiedTime, cases: j.cases || {}, del: j.delete_key || '' };
      } catch { /* keep the old copy */ }
    }
    // case-info.json of every case (only the ones that changed)
    const infos = {};
    const todo = [];
    for (const fo of folders) {
      const inf = files[fo.id].find((f) => f.name.toLowerCase() === INFO);
      if (!inf) continue;
      const old = D.infos[fo.id];
      if (old && old.id === inf.id && old.mtime === inf.modifiedTime) infos[fo.id] = old;
      else todo.push([fo.id, inf]);
    }
    await pool(todo, 6, async ([fid, inf]) => {
      try {
        const data = await g(`/drive/v3/files/${inf.id}`, { query: { alt: 'media' } });
        infos[fid] = { id: inf.id, mtime: inf.modifiedTime, data: data && typeof data === 'object' ? data : {} };
      } catch { infos[fid] = { id: inf.id, mtime: '', data: {} }; }
    });
    if (w !== WRITES && tries < 3) return refresh(tries + 1); // something was renamed or saved meanwhile
    Object.assign(D, { folders, files, infos, at: Date.now() });
    saveData();
  }

  // first data load: instant from the phone's copy, then refreshed from Drive in the background
  let first = null;
  let refreshing = null;
  function backgroundRefresh() {
    if (refreshing) return refreshing;
    const before = signature();
    refreshing = refresh().then(() => {
      if (signature() !== before && typeof window.loadCases === 'function') window.loadCases();
      afterRefresh();
    }).catch((e) => console.warn('refresh failed', e)).finally(() => { refreshing = null; });
    return refreshing;
  }
  const signature = () => JSON.stringify([D.root?.id, D.folders.map((f) => f.id + f.modifiedTime),
    Object.values(D.files).map((l) => l.map((f) => f.id + f.modifiedTime).join()), D.names._mtime]);
  function loaded() {
    if (!first) {
      first = (D.at && D.root) ? Promise.resolve().then(() => { backgroundRefresh(); })
        : refresh().then(() => { afterRefresh(); });
      first.catch(() => { first = null; }); // try again next time
    }
    return first;
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && D.at && Date.now() - D.at > 5 * 60e3 && Auth.valid(120e3)) backgroundRefresh();
  });

  // ================================================================ case logic (same rules as the laptop app, server.py)
  const CAT = Object.fromEntries(VOC.categories.map((c) => [c.key, c]));
  const CAT_ORDER = Object.fromEntries(VOC.categories.map((c, i) => [c.key, i]));
  const STAGE_ORDER = Object.fromEntries(VOC.stages.map((s, i) => [s.key, i]));
  const VIEW_ORDER = Object.fromEntries(VOC.views.map((v, i) => [v, i]));
  const REGIONS = VOC.regions.map(([name, pat]) => [name, new RegExp(pat)]);
  const EXT = {
    image: new Set(VOC.image_ext), raw: new Set(VOC.raw_ext), video: new Set(VOC.video_ext), text: new Set(VOC.text_ext),
  };
  const SKIP = new Set(VOC.skip_names);
  const AR_DIGITS = (s) => String(s || '').replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6F0));

  const splitExt = (name) => { const i = name.lastIndexOf('.'); return i > 0 ? [name.slice(0, i), name.slice(i)] : [name, '']; };
  const lt = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  function guessRegion(proc) {
    const p = (proc || '').toLowerCase();
    for (const [name, re] of REGIONS) if (re.test(p)) return name;
    return 'Other';
  }
  const ID_PREFIX = /^\s*\d{6,}\s*-\s*/;
  // short forms in folder names only (SHORT_NAMES in server.py): NOF, IT ...
  const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const shortenNames = (t) => (VOC.short_names || []).reduce((s, [full, short]) => s.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${reEsc(full)}(?![\\p{L}\\p{N}_])`, 'giu'), short), t);
  const expandNames = (t) => t.split(' + ').map((item) => (VOC.short_names || []).reduce((s, [full, short]) =>
    s.replace(new RegExp(`(?<![\\p{L}\\p{N}_-])${reEsc(short)}(?![\\p{L}\\p{N}_-])`, 'gu'),
      (_, at) => (at === 0 ? full[0].toUpperCase() : full[0].toLowerCase()) + full.slice(1)), item)).join(' + ');
  function parseFolderName(name) {
    const m = /^\s*(?:(\d{4})[.\-_ ](\d{1,2})[.\-_ ](\d{1,2}))?\s*(?:-\s*)?(.*?)\s*(?:-\s*(\d{6,}))?\s*$/.exec(name);
    const out = { date: '', diagnosis: '', procedure: name.trim(), patient_id: '' };
    if (!m) return out;
    if (m[1]) out.date = isoDate(m[1], m[2], m[3]);
    let middle = (m[4] || '').replace(/^[ -]+|[ -]+$/g, '');
    const cut = middle.indexOf(' - ');   // "date - diagnosis - procedure - ID"
    if (cut > 0) { out.diagnosis = middle.slice(0, cut).trim(); middle = middle.slice(cut + 3).trim(); }
    out.procedure = middle || name.trim();
    out.patient_id = m[5] || '';
    out.diagnosis = expandNames(out.diagnosis); out.procedure = expandNames(out.procedure);
    return out;
  }
  function fileKind(name) {
    const [stem, e] = splitExt(name);
    const ext = e.toLowerCase();
    const base = stem.replace(ID_PREFIX, '').trim().toLowerCase();
    if (/^id\s*\d*$/.test(base) && (EXT.image.has(ext) || EXT.raw.has(ext))) return 'id';
    for (const k of ['image', 'raw', 'video', 'text']) if (EXT[k].has(ext)) return k;
    return 'other';
  }
  function classify(filename, kind) {
    let s = splitExt(filename)[0].replace(ID_PREFIX, '').toLowerCase().replace(/[_\-.()]+/g, ' ');
    s = s.split('intraoap').join('intraop ').split('intra op').join('intraop').split('intra-op').join('intraop');
    s = s.replace(/\bpost\s+op(\d*)\b/g, 'postop$1').replace(/\bpre\s+op(\d*)\b/g, 'preop$1').replace(/\b3\s*d\b/g, ' threed ');
    const tokens = s.match(/[a-z]+|\d+/g) || [];
    const w = new Set(tokens);
    const has = (...xs) => xs.some((x) => w.has(x));
    let seq = 0;
    if (!tokens.some((t) => /^\d+$/.test(t) && t.length >= 3)) for (const t of tokens) if (/^\d+$/.test(t) && t.length <= 2) seq = +t;
    let view = '';
    if (has('lat', 'lateral')) view = 'Lateral';
    else if (has('ap', 'pa')) view = 'AP';
    else if (has('obl', 'oblique')) view = 'Oblique';
    else if (has('axial')) view = 'Axial';
    else if (has('mortise')) view = 'Mortise';
    else if (has('skyline', 'merchant', 'sunrise')) view = 'Skyline';
    else if (has('threed')) view = '3D';
    const intra = has('intraop', 'intraoperative', 'fluoro', 'carm');
    const post = has('postop', 'post');
    const final = has('final') || (intra && has('post'));
    const pre = has('preop');
    const fx = has('fx', 'fracture', 'fractured', 'malunion', 'nonunion');
    const ct = has('ct');
    const healed = has('healed', 'fu', 'follow', 'followup', 'union', 'months', 'weeks', 'month', 'week') && !fx;
    const clinical = has('clinical', 'wound', 'skin', 'incision', 'scar', 'deformity');
    let cat;
    if (kind === 'video') cat = intra ? 'intraop_video' : ct ? 'fracture_ct' : (pre || fx) ? 'preop_video' : post ? 'postop' : 'unsorted';
    else if (has('threed') && !intra) cat = 'ct_3d';
    else if (ct && !intra) cat = 'fracture_ct';
    else if (final) cat = 'final_intraop';
    else if (intra && fx) cat = 'intraop_fracture';
    else if (has('reduction')) cat = 'reduction';
    else if (intra) cat = 'intraop';
    else if (has('healed') || (healed && !pre)) cat = 'followup';
    else if (post) cat = 'postop';
    else if (fx || pre) cat = 'fracture_xray';
    else if (clinical) cat = 'clinical';
    else cat = 'unsorted';
    if (cat === 'ct_3d' && view === '3D') view = '';
    return { category: cat, view, seq };
  }

  function scanFiles(fid, overrides) {
    const media = [], ids = [], notes = [];
    for (const f of D.files[fid] || []) {
      const name = f.name, low = name.toLowerCase();
      if (SKIP.has(low) || low.startsWith('~') || low.startsWith('.') || low.endsWith('.tmp') || /^case-info\b.*\.json$/.test(low)) continue;
      if ((f.mimeType || '').startsWith('application/vnd.google-apps')) continue;
      const kind = fileKind(name);
      const base = { name, kind, ext: splitExt(name)[1].toLowerCase(), size: +f.size || 0, mtime: Math.floor(Date.parse(f.modifiedTime) / 1000) || 0 };
      if (kind === 'id') { ids.push(base); continue; }
      if (kind === 'text') { notes.push({ ...base, text: TEXTS[f.id]?.mtime === f.modifiedTime ? TEXTS[f.id].text : '' }); continue; }
      const auto = classify(name, kind);
      const ov = overrides[name] || {};
      const cat = CAT[ov.category] ? ov.category : auto.category;
      const view = ('view' in ov && (VOC.views.includes(ov.view) || ov.view === '')) ? ov.view : auto.view;
      media.push({ ...base, category: cat, view, seq: auto.seq, stage: CAT[cat].stage, overridden: !!Object.keys(ov).length,
        auto_category: auto.category, auto_view: auto.view });
    }
    ids.sort((a, b) => (b.mtime - a.mtime) || lt(a.name.toLowerCase(), b.name.toLowerCase()));
    media.sort((a, b) => (STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage]) || (CAT_ORDER[a.category] - CAT_ORDER[b.category])
      || ((VIEW_ORDER[a.view] ?? 99) - (VIEW_ORDER[b.view] ?? 99))
      || (Number(!ID_PREFIX.test(a.name)) - Number(!ID_PREFIX.test(b.name))) || (a.seq - b.seq) || lt(a.name.toLowerCase(), b.name.toLowerCase()));
    const groups = new Map();
    for (const f of media) {
      const k = `${f.category}|${f.view}|${f.kind === 'video'}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(f);
    }
    for (const items of groups.values()) {
      const { category: cat, view } = items[0];
      const isVideo = items[0].kind === 'video';
      let label;
      if (cat === 'unsorted') label = isVideo ? 'Video' : 'Image';
      else { label = CAT[cat].label; if (isVideo && !label.toLowerCase().includes('video')) label += ' (video)'; }
      if (view) label += ` · ${view}`;
      const stems = [];
      for (const f of items) { const st = splitExt(f.name)[0].toLowerCase(); if (!stems.includes(st)) stems.push(st); }
      for (const f of items) {
        const n = stems.indexOf(splitExt(f.name)[0].toLowerCase()) + 1;
        f.label = stems.length > 1 ? `${label} #${n}` : label;
      }
    }
    return { media, ids, notes };
  }
  function defaultPair(media) { // same rules as app.js defaultPair / server.py default_pair
    const stills = media.filter((f) => f.kind !== 'video');
    const first = (...tests) => { for (const t of tests) { const l = stills.filter(t); if (l.length) return l; } return null; };
    const bp = first((f) => ['fracture_xray', 'fracture_ct', 'ct_3d'].includes(f.category),
      (f) => f.stage === 'pre' || f.category === 'intraop_fracture') || stills;
    const ap = first((f) => ['postop', 'followup'].includes(f.category), (f) => f.category === 'final_intraop',
      (f) => f.stage === 'intra') || stills.slice().reverse();
    for (const view of VOC.views) {
      const b = bp.find((f) => f.view === view), a = ap.find((f) => f.view === view);
      if (b && a && a.name !== b.name) return [b.name, a.name];
    }
    const b = bp[0]?.name || '';
    return [b, ap.find((f) => f.name !== b)?.name || ''];
  }
  function pickCover(media, compare) { // the card picture: the case's AFTER image (see server.py pick_cover)
    const stills = media.filter((f) => f.kind === 'image' || f.kind === 'raw');
    const byName = Object.fromEntries(stills.map((f) => [f.name, f]));
    if (compare && Object.hasOwn(byName, compare.after)) return compare.after;
    // by default the post-op X-ray: AP, then lateral, then any other post-op view
    const postop = stills.filter((f) => f.category === 'postop');
    for (const t of [(f) => f.view === 'AP', (f) => f.view === 'Lateral', () => true]) { const f = postop.find(t); if (f) return f.name; }
    const isAfter = (f) => ['postop', 'followup', 'final_intraop'].includes(f.category) || (f.stage === 'intra' && f.category !== 'intraop_fracture');
    const after = byName[defaultPair(media)[1]];
    if (after && isAfter(after)) return after.name;
    const tests = [(f) => f.category === 'postop' && f.view === 'AP', (f) => ['postop', 'followup'].includes(f.category),
      (f) => f.category === 'final_intraop', isAfter, (f) => f.category === 'fracture_xray', () => true];
    for (const t of tests) { const f = stills.find(t); if (f) return f.name; }
    return '';
  }
  function ageOn(dob, on) {
    const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dob || '');
    if (!b) return null;
    const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(on || '') || (() => { const t = new Date(); return [0, t.getFullYear(), t.getMonth() + 1, t.getDate()]; })();
    const years = +d[1] - +b[1] - ((+d[2] < +b[2] || (+d[2] === +b[2] && +d[3] < +b[3])) ? 1 : 0);
    return years >= 0 && years < 130 ? years : null;
  }
  function idImage(fid) {
    const ids = (D.files[fid] || []).filter((f) => fileKind(f.name) === 'id');
    ids.sort((a, b) => (Number(!EXT.image.has(splitExt(a.name)[1].toLowerCase())) - Number(!EXT.image.has(splitExt(b.name)[1].toLowerCase())))
      || (Date.parse(b.modifiedTime) - Date.parse(a.modifiedTime)) || lt(a.name.toLowerCase(), b.name.toLowerCase()));
    return ids[0] || null; // the newest ID photo counts
  }
  function ocrFor(fo) { // name read from the ID photo: by the laptop app, else by this phone
    const idf = idImage(fo.id);
    if (!idf) return { idf: null, ocr: null };
    const lap = D.names.cases?.[fo.name];
    const ph = OCRR[idf.id];
    // the size tells whether the laptop read this very photo or an older one
    if (lap && (lap.id_size ? lap.id_size === +idf.size : (!lap.id_file || lap.id_file === idf.name))) return { idf, ocr: lap };
    if (ph && ph.mtime === idf.modifiedTime && ph.v === OCR_V) return { idf, ocr: ph.res };
    return { idf, ocr: null };
  }

  // which operation on the ID photo is this case (same rules as choose_op_date in server.py)
  const OP_STOP = new Set(VOC.op_stop);
  const opTokens = (t) => new Set((String(t || '').toLowerCase().match(/[a-z]+/g) || []).filter((w) => w.length >= 2 && !OP_STOP.has(w)));
  const skeleton = (t) => t[0] + t.slice(1).replace(/[aeiouy]/g, '');
  function sameWord(a, b) {
    if (a === b) return true;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    if (short.length >= 3 && long.startsWith(short)) return true;
    if (a.length >= 4 && b.length >= 4 && a.slice(0, 5) === b.slice(0, 5)) return true;
    const sa = skeleton(a), sb = skeleton(b);
    return sa.length >= 3 && sb.length >= 3 && sa.slice(0, 3) === sb.slice(0, 3);
  }
  function opScore(text, context) {
    const low = String(text || '').toLowerCase();
    if (VOC.non_ortho.some((k) => low.includes(k))) return -5;
    const want = opTokens(context);
    for (const t of [...want]) if (Object.hasOwn(VOC.op_synonyms, t)) VOC.op_synonyms[t].split(' ').forEach((w) => want.add(w));
    const have = [...opTokens(text)];
    return [...want].filter((w) => have.some((h) => sameWord(w, h))).length;
  }
  function chooseOpDate(entries, context, folderDate) { // -> [date, []] when sure, else ['', choices]
    if (!entries.length) return ['', []];
    const top = Math.max(...entries.map((e) => e.votes));
    const sure = entries.filter((e) => e.votes >= Math.max(2, top / 2) || e.votes === top).sort((a, b) => lt(a.date, b.date));
    if (sure.length === 1) return [sure[0].date, []];
    const scored = sure.map((e) => [opScore(e.text, context), e]).sort((a, b) => b[0] - a[0]);
    if (scored[0][0] > scored[1][0]) return [scored[0][1].date, []];
    const tied = scored.filter((x) => x[0] === scored[0][0]).map((x) => x[1]);
    if (folderDate) {
      const near = tied.filter((e) => Math.abs(Date.parse(e.date) - Date.parse(folderDate)) <= 7 * 864e5);
      if (near.length === 1) return [near[0].date, []];
    }
    return ['', tied.map((e) => ({ date: e.date, text: e.text }))];
  }

  function buildCase(fo, detail = false) {
    const parsed = parseFolderName(fo.name);
    const saved = D.infos[fo.id]?.data || {};
    const overrides = saved.images && typeof saved.images === 'object' ? saved.images : {};
    const { media, ids, notes } = scanFiles(fo.id, overrides);
    const { idf, ocr } = ocrFor(fo);
    const ocrOk = ocr?.status === 'ok';
    const vals = {}, src = {};
    const put = (k, ...cands) => {
      for (const [v, s] of cands) if (v) { vals[k] = v; src[k] = s; return; }
      vals[k] = ''; src[k] = null;
    };
    put('name_ar', [saved.name_ar, 'saved'], [ocrOk ? ocr.name_ar : '', 'ocr']);
    put('name_en', [saved.name_en, 'saved']);
    put('patient_id', [parsed.patient_id, 'folder'], [saved.patient_id, 'saved'], [ocrOk ? ocr.patient_id : '', 'ocr']);
    put('dob', [saved.dob, 'saved'], [ocrOk ? ocr.dob : '', 'ocr']);
    let ocrDate = '', opChoices = [];
    if (ocrOk) {
      if (ocr.op_entries) [ocrDate, opChoices] = chooseOpDate(ocr.op_entries, [saved.diagnosis, saved.procedure, parsed.diagnosis, parsed.procedure].join(' '), parsed.date);
      else ocrDate = ocr.op_date || '';
    }
    const confirmed = !!saved.op_date_confirmed;
    put('op_date', [confirmed ? saved.op_date : '', 'saved'], [ocrDate, 'ocr'], [parsed.date ? '' : saved.op_date, 'saved'], [parsed.date, 'folder']);
    put('procedure', [saved.procedure, 'saved'], [parsed.procedure, 'folder']);
    let region = guessRegion(vals.procedure);
    if (region === 'Other') region = guessRegion(`${parsed.procedure} ${saved.diagnosis || ''}`);
    put('region', [saved.region, 'saved'], [region, 'auto']);
    put('diagnosis', [saved.diagnosis, 'saved'], [parsed.diagnosis, 'folder']);
    for (const k of ['sex', 'side', 'hospital', 'notes', 'supplier']) put(k, [saved[k], 'saved']);
    let age = vals.dob ? ageOn(vals.dob, vals.op_date) : null;
    let ageApprox = false;
    if (age === null && ocrOk && ocr.age_on_photo != null) { age = ocr.age_on_photo; ageApprox = true; }
    const counts = Object.fromEntries(VOC.stages.map((s) => [s.key, media.filter((f) => f.stage === s.key).length]));
    const cover = pickCover(media, saved.compare && typeof saved.compare === 'object' ? saved.compare : null);
    const ocrState = !idf ? 'no_id' : ocr ? (ocr.status || 'error') : (OCRQ.queued.has(fo.id) ? 'pending' : 'unread');
    // what the case lacks: same rules as find_gaps in server.py
    const cats = new Set(media.filter((f) => f.kind === 'image' || f.kind === 'raw').map((f) => f.category));
    const infoGaps = ['pending', 'unread'].includes(ocrState) ? [] : ['name_ar', 'patient_id', 'dob', 'op_date'].filter((k) => !vals[k]);
    const have = { diagnosis: vals.diagnosis, procedure: vals.procedure, id_photo: idf,
      id_op_date: !idf || ['pending', 'unread'].includes(ocrState) || !ocr?.op_entries || ocr.op_entries.some((e) => opScore(e.text, '') >= 0),
      patient_info: !infoGaps.length,
      fracture: VOC.fracture_cats.some((k) => cats.has(k)), postop: cats.has('postop'), followup: cats.has('followup') };
    const gaps = VOC.essentials.filter((k) => !have[k]);
    const na = Array.isArray(saved.not_available) ? saved.not_available : [];
    const out = {
      key: fo.name, folder: fo.name, folder_url: `https://drive.google.com/drive/folders/${fo.id}`, ...vals, age, age_approx: ageApprox, cover,
      cover_mtime: media.find((f) => f.name === cover)?.mtime || 0,
      counts, videos: media.filter((f) => f.kind === 'video').length, total: media.length,
      saved: Object.keys(saved).length > 0, verified: !!saved.verified,
      ocr_state: ocrState,
      sources: src,
      op_date_photo: ocrDate && ocrDate !== vals.op_date ? ocrDate : '', op_date_choices: confirmed ? [] : opChoices,
      missing: ['diagnosis', 'procedure'].filter((k) => !vals[k] && !na.includes(k)),
      gaps: gaps.filter((k) => !na.includes(k)), gaps_na: gaps.filter((k) => na.includes(k)), info_gaps: infoGaps,
      unsorted: media.filter((f) => f.category === 'unsorted' && (f.kind === 'image' || f.kind === 'raw')).length,
    };
    if (detail) {
      Object.assign(out, {
        rename_plan: [], rename_skipped: [], original_names: {}, // names are updated by themselves (standardize)
        files: media, id_images: ids, notes_files: notes, ocr: ocr || null,
        compare: saved.compare && typeof saved.compare === 'object' ? saved.compare : {},
        folder_parsed: parsed, path: `Google Drive › ${D.root?.name || ''} › ${fo.name}`,
      });
    }
    return out;
  }

  // ================================================================ saving (case-info.json, same format as the laptop app)
  async function readInfoFresh(fo) {
    const inf = (D.files[fo.id] || []).find((f) => f.name.toLowerCase() === INFO);
    if (!inf) return { file: null, data: {} };
    const meta = await g(`/drive/v3/files/${inf.id}`, { query: { fields: FILE_FIELDS } });
    const data = await g(`/drive/v3/files/${inf.id}`, { query: { alt: 'media' } }).catch(() => ({}));
    return { file: meta, data: data && typeof data === 'object' ? data : {} };
  }
  async function writeInfo(fo, file, data) {
    Object.assign(data, { app: APP_NAME, version: 1, updated: nowIso() });
    const text = JSON.stringify(data, null, 2);
    let meta;
    if (file) {
      meta = await g(`/upload/drive/v3/files/${file.id}`, { method: 'PATCH', query: { uploadType: 'media', fields: FILE_FIELDS },
        headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: text });
    } else {
      const b = 'moc' + Math.random().toString(36).slice(2);
      const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: INFO, parents: [fo.id], mimeType: 'application/json' })}`
        + `\r\n--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${text}\r\n--${b}--`;
      meta = await g('/upload/drive/v3/files', { method: 'POST', query: { uploadType: 'multipart', fields: FILE_FIELDS },
        headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body });
    }
    WRITES++;
    const list = (D.files[fo.id] || []).filter((f) => f.id !== meta.id);
    list.push(meta);
    D.files[fo.id] = list;
    D.infos[fo.id] = { id: meta.id, mtime: meta.modifiedTime, data };
    saveData();
  }
  // ---- delete a case: the folder goes to the Google Drive trash, and from there off the laptop too
  async function checkPassword(password) {
    if (!D.names.del) { D.names._mtime = ''; await refresh(); }
    if (!D.names.del) throw new Error('Deleting is not set up on this phone yet. Open the laptop app once, let Google Drive sync, then try again.');
    const enc8 = new TextEncoder();
    const k = await crypto.subtle.importKey('raw', enc8.encode(String(password || '').trim()), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc8.encode('ortho-cases-delete'), iterations: 100000 }, k, 256);
    const hex = [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (hex !== D.names.del) throw new Error('Wrong password. Nothing was deleted.');
  }
  const trash = (id) => g(`/drive/v3/files/${id}`, { method: 'PATCH', query: { fields: 'id,trashed' },
    headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ trashed: true }) });
  async function deleteImage(fo, name, password) { // one picture to the trash; its label goes, the rest is renumbered
    await checkPassword(password);
    fo = fresh(fo);
    const f = (D.files[fo.id] || []).find((x) => x.name === name);
    if (!f || !['image', 'raw', 'video', 'id'].includes(fileKind(f.name))) throw new Error('This image is no longer in the case.');
    await trash(f.id);
    WRITES++;
    D.files[fo.id] = D.files[fo.id].filter((x) => x.id !== f.id);
    FI = null;
    saveData();
    let note = '';
    try {
      const { file, data } = await readInfoFresh(fo);
      for (const k of ['images', 'original_names']) {
        if (data[k] && Object.hasOwn(data[k], name)) { delete data[k][name]; if (!Object.keys(data[k]).length) delete data[k]; }
      }
      for (const k of ['before', 'after']) if (data.compare?.[k] === name) delete data.compare[k];
      if (file) await writeInfo(fo, file, data);
      note = await updateCase(fo);
    } catch (e) { note = `The image was deleted, but the case could not be updated (${e.message}).`; }
    return { ...buildCase(fo, true), ...(note ? { note } : {}) };
  }
  async function deleteCase(fo, password) {
    await checkPassword(password);
    const f = D.folders.find((x) => x.id === fo.id);
    if (!f || f.id === D.root.id) throw new Error('Case folder not found in Google Drive.');
    await trash(f.id);
    WRITES++;
    D.folders = D.folders.filter((x) => x.id !== f.id);
    delete D.files[f.id]; delete D.infos[f.id];
    if (D.names.cases) delete D.names.cases[f.name];
    FI = null;
    saveData();
    return { deleted: f.name };
  }

  let chain = Promise.resolve();
  const oneByOne = (fn) => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };
  const fresh = (fo) => D.folders.find((f) => f.id === fo.id) || fo;
  let WRITES = 0; // a refresh that overlapped a rename is done again

  // ---- standard names, same rules as rename_plan / standardize in server.py
  const namePart = (t) => {
    let items = shortenNames(cleanPart(t)).split(' + '); // several diagnoses / procedures: whole ones only, as in server.py
    while (items.length > 1 && items.join(' + ').length > 60) items = items.slice(0, -1);
    return items.join(' + ').slice(0, 80);
  };
  const cleanPart = (t) => String(t || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+-\s+/g, ' ').replace(/\s+/g, ' ').replace(/^[ .-]+|[ .-]+$/g, '');
  const standardStem = (label) => label.replaceAll(' · ', ' - ').replace(/ #(\d+)$/, ' $1').replace(/[<>:"/\\|?*]/g, '').replace(/\s+/g, ' ').trim();
  const validPid = (p) => (/^\d{6,}$/.test(p || '') ? p : '');
  function standardFolder(c) {
    return [(c.op_date || '').replaceAll('-', '.'), namePart(c.diagnosis), namePart(c.procedure), validPid(c.patient_id)].filter(Boolean).join(' - ');
  }
  function renamePlan(fo) {
    const saved = D.infos[fo.id]?.data || {};
    const { media, ids, notes } = scanFiles(fo.id, saved.images && typeof saved.images === 'object' ? saved.images : {});
    const pid = validPid(buildCase(fo).patient_id);
    const idNo = (n) => +(/\bid\s*(\d*)$/i.exec(splitExt(n)[0])?.[1] || 0);
    const number = (l, label) => l.map((f, i) => ({ ...f, label: l.length > 1 ? `${label} #${i + 1}` : label }));
    const movable = [...media.filter((f) => f.kind !== 'other' && f.category !== 'unsorted'),
      ...number([...ids].sort((a, b) => (idNo(a.name) - idNo(b.name)) || lt(a.name.toLowerCase(), b.name.toLowerCase())), 'ID'),
      ...number(notes, 'Notes')];
    const mine = new Set(movable.map((f) => f.name.toLowerCase()));
    const taken = new Set((D.files[fo.id] || []).map((f) => f.name.toLowerCase()).filter((n) => !mine.has(n)));
    const plan = [];
    for (const f of movable) {
      const to = (pid ? `${pid} - ` : '') + standardStem(f.label) + splitExt(f.name)[1];
      if (taken.has(to.toLowerCase())) continue;
      taken.add(to.toLowerCase());
      if (to !== f.name) plan.push({ from: f.name, to, kind: f.kind, category: f.category, view: f.view });
    }
    return plan;
  }
  function remapInfo(data, changes) { // labels, before/after and first names follow the files
    const map = Object.fromEntries(changes.map((c) => [c.from, c.to]));
    const at = (n) => (Object.hasOwn(map, n) ? map[n] : n);
    const over = Object.fromEntries(Object.entries(data.images || {}).map(([k, v]) => [at(k), v]));
    for (const c of changes) {
      if (!c.category) { delete over[c.to]; continue; }
      const auto = classify(c.to, c.kind);
      if (auto.category === c.category && auto.view === c.view) delete over[c.to];
      else over[c.to] = { category: c.category, view: c.view };
    }
    if (Object.keys(over).length) data.images = over; else delete data.images;
    for (const k of ['before', 'after']) if (data.compare?.[k]) data.compare[k] = at(data.compare[k]);
    const first = data.original_names && typeof data.original_names === 'object' ? data.original_names : {};
    const now = {};
    for (const [cur, orig] of Object.entries(first)) if (at(cur) !== orig) now[at(cur)] = orig;
    for (const c of changes) if (!Object.hasOwn(first, c.from)) now[c.to] = c.from;
    if (Object.keys(now).length) data.original_names = now; else delete data.original_names;
  }
  const rename = (id, name) => g(`/drive/v3/files/${id}`, {
    method: 'PATCH', query: { fields: FILE_FIELDS }, headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify({ name }) });
  async function renameFiles(fo, plan) {
    const done = [];
    let failed = null;
    const todo = [...plan];
    const fileNow = Object.fromEntries((D.files[fo.id] || []).map((f) => [f.name, f]));
    const parked = []; // [file, step]: two files trading names go through a temporary one
    try {
      while (todo.length) {
        const i = todo.findIndex((p) => !todo.some((q) => q !== p && q.from.toLowerCase() === p.to.toLowerCase()));
        const [p] = todo.splice(Math.max(i, 0), 1);
        const f = fileNow[p.from];
        if (!f) continue;
        if (i < 0) {
          const [stem, ext] = splitExt(p.to);
          const tmp = { ...p, to: `${stem} (renaming)${ext}` };
          const m = await rename(f.id, tmp.to);
          WRITES++; parked.push([f, p]); done.push([f, m, tmp]);
          continue;
        }
        const m = await rename(f.id, p.to);
        WRITES++; done.push([f, m, p]);
      }
      for (const [f, p] of parked) {
        const m = await rename(f.id, p.to);
        WRITES++;
        done.splice(done.findIndex((x) => x[0] === f), 1, [f, m, p]);
      }
    } catch (e) { failed = e; }
    if (done.length) {
      for (const [f, m, p] of done) Object.assign(f, m, { name: p.to });
      FI = null;
      const { file, data } = await readInfoFresh(fo);
      remapInfo(data, done.map((x) => x[2]));
      await writeInfo(fo, file, data);
    }
    if (failed) throw failed;
  }
  const RENAMED = {}; // old folder name -> new one, so an open page can follow
  async function standardize(fo) {
    if (D.infos[fo.id]?.data?.keep_names) return; // the original names were put back on purpose
    const plan = renamePlan(fo);
    if (plan.length) await renameFiles(fo, plan);
    const to = standardFolder(buildCase(fo)), old = fo.name;
    if (!to || to === old || D.folders.some((f) => f.id !== fo.id && f.name.toLowerCase() === to.toLowerCase())) return;
    await rename(fo.id, to);
    WRITES++;
    const lap = D.names.cases?.[old];
    fo.name = to;
    if (lap) { D.names.cases[to] = lap; delete D.names.cases[old]; }
    delete RENAMED[to];
    RENAMED[old] = to;
    FI = null;
    const { file, data } = await readInfoFresh(fo);
    data.original_folder = data.original_folder || old;
    await writeInfo(fo, file, data);
  }
  async function labelAsId(fo, name) {
    const pid = validPid(buildCase(fo).patient_id), ext = splitExt(name)[1];
    const taken = new Set(D.files[fo.id].map((f) => splitExt(f.name)[0].toLowerCase()));
    const base = pid ? `${pid} - ID` : 'ID';
    let stem = base;
    for (let n = 2; taken.has(stem.toLowerCase()); n++) stem = `${base} ${n}`;
    await renameFiles(fo, [{ from: name, to: stem + ext, kind: 'id' }]);
  }
  // bring one case fully up to date: read its ID photo if needed, then the names
  async function updateCase(fo) {
    let note = '';
    const { idf, ocr } = ocrFor(fo);
    if (idf && !ocr) { try { await readIdPhoto(fo); } catch (e) { note = `The ID photo could not be read (${e.message}).`; } }
    try { await standardize(fo); } catch (e) { note = `The names could not be updated (${e.message}).`; }
    return note;
  }
  async function updateAll() { // in the background, after every refresh; waits while something is being edited
    let any = false;
    for (const { id } of [...D.folders]) {
      if (window.MocUI?.isBusy()) break;
      await oneByOne(async () => {
        const fo = D.folders.find((f) => f.id === id);
        if (!fo) return;
        const w = WRITES;
        try { await standardize(fo); } catch (e) { console.warn('names', e); }
        any = any || w !== WRITES;
      });
    }
    if (any) { await window.loadCases?.(); window.MocUI?.followRenamed(RENAMED); }
  }

  async function save(fo, body) {
    const { file, data } = await readInfoFresh(fo);
    const parsed = parseFolderName(fo.name);
    const fields = body.fields || {};
    const shownDate = 'op_date' in fields ? buildCase(fo).op_date : '';
    for (const k of VOC.info_fields) {
      if (!(k in fields)) continue;
      let v = String(fields[k] ?? '').trim().slice(0, 4000);
      if (k === 'op_date') { // kept only when changed (or picked from the ID photo's list); the laptop renames the folder
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
        v = m ? isoDate(m[1], m[2], m[3]) : '';
        if (v && (v !== shownDate || body.confirm_op_date)) { data.op_date = v; data.op_date_confirmed = true; }
        else if (!v && !parsed.date) { delete data.op_date; delete data.op_date_confirmed; }
        continue;
      }
      if (k === 'patient_id' && parsed.patient_id) continue;
      if ((k === 'dob' || k === 'op_date') && v) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
        v = m ? isoDate(m[1], m[2], m[3]) : '';
        if (!v) continue;
      }
      if (v) data[k] = v; else delete data[k];
    }
    if (body.images && typeof body.images === 'object') {
      const auto = Object.fromEntries(scanFiles(fo.id, {}).media.map((f) => [f.name, f]));
      const clean = {};
      for (const [name, ov] of Object.entries(body.images)) {
        if (!auto[name] || !ov || typeof ov !== 'object') continue;
        const cat = CAT[ov.category] ? ov.category : auto[name].auto_category;
        const view = (VOC.views.includes(ov.view) || ov.view === '') ? ov.view : auto[name].auto_view;
        if (cat !== auto[name].auto_category || view !== auto[name].auto_view) clean[name] = { category: cat, view };
      }
      if (Object.keys(clean).length) data.images = clean; else delete data.images;
    }
    if (body.compare && typeof body.compare === 'object') {
      data.compare = Object.fromEntries(Object.entries(body.compare).filter(([k, v]) => ['before', 'after', 'layout'].includes(k) && v).map(([k, v]) => [k, String(v)]));
    }
    if (body.verified !== undefined && body.verified !== null) data.verified = !!body.verified;
    if (body.not_available && typeof body.not_available === 'object') { // {followup: true} hides it, false shows it again
      const na = new Set(Array.isArray(data.not_available) ? data.not_available : []);
      for (const [k, on] of Object.entries(body.not_available)) { if (on) na.add(k); else na.delete(k); }
      data.not_available = VOC.essentials.filter((k) => na.has(k));
      if (!data.not_available.length) delete data.not_available;
    }
    await writeInfo(fo, file, data);
    let note = '';
    if (body.fields || body.images) {
      try {
        for (const [name, ov] of Object.entries(body.images || {})) if (ov?.category === 'id') await labelAsId(fo, name);
      } catch (e) { note = `The names could not be updated (${e.message}).`; }
      note = (await updateCase(fo)) || note;
      if (note) note = 'Saved. ' + note;
    }
    return { ...buildCase(fo, true), ...(note ? { note } : {}) };
  }

  // ================================================================ reading the ID photo on the phone (Google's own OCR)
  const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  const AR = /[؀-ۿ]/;
  function formatCprsName(raw) { // CPRS shows "FAMILY,GIVEN FATHER GRANDFATHER"
    const i = raw.search(/[،,]/);
    if (i > 0 && raw.slice(0, i).trim() && raw.slice(i + 1).trim()) return `${raw.slice(i + 1).trim()} ${raw.slice(0, i).trim()}`;
    return raw;
  }
  const OCR_V = 2; // 2: also reads the operations listed on the photo
  function readOperations(lines, dob) {
    const DATE = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s*(\d{1,2})\s*[,.]?\s*(\d{4})\b/i;
    const ops = {};
    lines.forEach((l, i) => {
      if (/\(\s*\d{1,3}\s*(?:yr|yrs|y|years?)\b/i.test(l) || /(?:^|\D)\d{10}(?!\d)/.test(l)) return;
      const m = DATE.exec(l);
      if (!m) return;
      const iso = isoDate(m[3], MONTHS[m[1].slice(0, 3).toLowerCase()], m[2]);
      if (!iso || iso === dob || +m[3] < 2000 || +m[3] > new Date().getFullYear() + 1) return;
      let rest = l.slice(m.index + m[0].length).replace(/^[ .,;:]+|[ .,;:]+$/g, '');
      if (!rest && lines[i + 1] && !DATE.test(lines[i + 1])) rest = lines[i + 1]; // the text may come on its own line
      ops[iso] = { date: iso, votes: (ops[iso]?.votes || 0) + 1, text: rest.length > (ops[iso]?.text.length || 0) ? rest.slice(0, 120) : (ops[iso]?.text || '') };
    });
    return Object.values(ops).map((o) => ({ ...o, votes: 1 })); // one reading only: every line counts the same
  }
  function parseIdText(text, folderId) {
    const lines = AR_DIGITS(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const ids = {}, dobs = {}, ages = {};
    lines.forEach((l) => {
      for (const m of l.matchAll(/(?:^|\D)(\d{10})(?!\d)/g)) ids[m[1]] = (ids[m[1]] || 0) + 1;
      const d = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s*(\d{1,2})\s*[,.]\s*(\d{4})/i.exec(l);
      if (d) {
        const iso = isoDate(d[3], MONTHS[d[1].slice(0, 3).toLowerCase()], d[2]);
        if (iso) dobs[iso] = (dobs[iso] || 0) + 1;
      }
      const a = /\(\s*(\d{1,3})\s*(?:yr|yrs|y|years?)\b/i.exec(l);
      if (a) ages[a[1]] = (ages[a[1]] || 0) + 1;
    });
    const top = (o) => Object.entries(o).sort((x, y) => y[1] - x[1])[0]?.[0] || '';
    const arabicWords = (l) => (l.match(/[؀-ۿ،,]+/g) || []).filter((w) => AR.test(w));
    let cand = null;
    const pi = lines.findIndex((l) => /PATIENT/i.test(l));
    if (pi >= 0) for (const j of [pi, pi + 1]) if (lines[j] && arabicWords(lines[j]).length) { cand = lines[j]; break; }
    if (!cand) {
      const k = lines.findIndex((l) => /(?:^|\D)\d{10}(?!\d)/.test(l) || /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s*\d{1,2}\s*[,.]\s*\d{4}/i.test(l));
      if (k >= 0) for (const j of [k, k - 1, k - 2, k + 1]) if (lines[j] && arabicWords(lines[j]).length >= 2) { cand = lines[j]; break; }
    }
    let raw = '';
    if (cand) raw = cand.replace(/[^؀-ۿ\s،,]/g, '').replace(/\s+/g, ' ').replace(/^[\s،,]+|[\s،,]+$/g, '');
    const best = folderId && ids[folderId] ? folderId : top(ids);
    return {
      status: (raw || best || Object.keys(dobs).length) ? 'ok' : 'empty', read_at: nowIso(), by: 'phone',
      name_ar_raw: raw, name_ar: raw ? formatCprsName(raw) : '', patient_id: best,
      id_matches_folder: best && folderId ? best === folderId : null,
      dob: top(dobs), op_entries: readOperations(lines, top(dobs)), age_on_photo: top(ages) ? +top(ages) : null,
    };
  }
  async function rotateFile(fo, name, deg) { // turns a photo in Drive for good (same file, new content)
    const f = (D.files[fo.id] || []).find((x) => x.name === name);
    if (!f) throw new Error('File not found');
    if (!/^image\/(jpeg|png|webp)$/.test(f.mimeType || '')) throw new Error('Only photos can be turned');
    const blob = await g(`/drive/v3/files/${f.id}`, { query: { alt: 'media' }, as: 'blob' });
    const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const r = ((deg % 360) + 360) % 360;
    const swap = r === 90 || r === 270;
    const cv = document.createElement('canvas');
    cv.width = swap ? bmp.height : bmp.width; cv.height = swap ? bmp.width : bmp.height;
    const x = cv.getContext('2d');
    x.translate(cv.width / 2, cv.height / 2); x.rotate(r * Math.PI / 180); x.drawImage(bmp, -bmp.width / 2, -bmp.height / 2);
    const type = f.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    const out = await new Promise((ok, bad) => cv.toBlob((b) => (b ? ok(b) : bad(new Error('Could not turn the photo'))), type, 0.92));
    const meta = await g(`/upload/drive/v3/files/${f.id}`, {
      method: 'PATCH', query: { uploadType: 'media', fields: FILE_FIELDS }, headers: { 'Content-Type': type }, body: out });
    Object.assign(f, meta, { name: f.name });
    for (const k of [...URLS.keys()]) if (k.startsWith(f.id + '~')) URLS.delete(k);
    FI = null;
    saveData();
  }
  async function smallCopy(idf) { // a 2600-px JPEG of the photo, made on the phone
    const blob = await g(`/drive/v3/files/${idf.id}`, { query: { alt: 'media' }, as: 'blob' });
    const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    const k = Math.min(1, 2600 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(bmp.width * k); cv.height = Math.round(bmp.height * k);
    cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
    return new Promise((ok, bad) => cv.toBlob((b) => (b ? ok(b) : bad(new Error('Could not shrink the photo'))), 'image/jpeg', 0.85));
  }
  async function readIdPhoto(fo) {
    const idf = idImage(fo.id);
    if (!idf) throw new Error('No ID photo in this folder');
    const meta = JSON.stringify({ name: '~ortho-cases-ocr-temp (safe to delete)', mimeType: 'application/vnd.google-apps.document', parents: ['root'] });
    let doc;
    if (+idf.size > 1500000 && EXT.image.has(splitExt(idf.name)[1].toLowerCase())) {
      const img = await smallCopy(idf);
      const fd = new FormData();
      fd.append('metadata', new Blob([meta], { type: 'application/json' }));
      fd.append('file', img, 'id.jpg');
      doc = await g('/upload/drive/v3/files', { method: 'POST', query: { uploadType: 'multipart', ocrLanguage: 'ar', fields: 'id' }, body: fd });
    } else {
      doc = await g(`/drive/v3/files/${idf.id}/copy`, {
        method: 'POST', query: { ocrLanguage: 'ar', fields: 'id' }, headers: { 'Content-Type': 'application/json' }, body: meta,
      });
    }
    let text = '';
    try { text = await g(`/drive/v3/files/${doc.id}/export`, { query: { mimeType: 'text/plain' }, as: 'text' }); }
    finally { g(`/drive/v3/files/${doc.id}`, { method: 'DELETE', as: 'raw' }).catch(() => {}); }
    const res = parseIdText(text, parseFolderName(fo.name).patient_id);
    OCRR[idf.id] = { mtime: idf.modifiedTime, v: OCR_V, res };
    LS.set('ocr', OCRR);
    return res;
  }
  // new cases (no name yet, laptop hasn't read them) are read in the background, one at a time
  const OCRQ = { queued: new Set(), state: { running: false, total: 0, done: 0, errors: 0, finished_at: null } };
  async function startOcr() {
    if (OCRQ.state.running || CFG.noAutoOcr) return;
    const todo = D.folders.filter((fo) => {
      const { idf, ocr } = ocrFor(fo);
      return idf && !ocr;
    });
    if (!todo.length) return;
    todo.forEach((fo) => OCRQ.queued.add(fo.id));
    Object.assign(OCRQ.state, { running: true, total: todo.length, done: 0, errors: 0 });
    for (const fo of todo) {
      try { await readIdPhoto(fo); } catch (e) { OCRQ.state.errors++; console.warn('ID photo', fo.name, e); }
      OCRQ.queued.delete(fo.id);
      OCRQ.state.done++;
    }
    Object.assign(OCRQ.state, { running: false, finished_at: nowIso() });
  }
  const afterRefresh = () => startOcr().then(updateAll).catch((e) => console.warn('update failed', e));

  // ================================================================ images
  // Templates get a 1-pixel placeholder tagged "#moc=<fileId>~<size>"; the real picture is
  // fetched from Drive (with the sign-in token) when it scrolls into view, and kept on the phone.
  const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  const fileIndex = () => {
    const m = {};
    for (const fo of D.folders) for (const f of D.files[fo.id] || []) m[fo.name + '\u0000' + f.name] = f;
    return m;
  };
  let FI = null, FI_SIG = '';
  function fileOf(key, name) {
    const sig = D.at + ':' + D.folders.length;
    if (!FI || FI_SIG !== sig) { FI = fileIndex(); FI_SIG = sig; }
    return FI[key + '\u0000' + name] || null;
  }
  const bucket = (s) => (s <= 240 ? 240 : s <= 480 ? 480 : s <= 800 ? 800 : 1600);
  const BROWSER_IMG = /^image\/(jpeg|png|webp|gif|bmp)$/;
  const URLS = new Map();     // fileId~size -> object URL / link
  const INFLIGHT = new Map();
  const Media = { mode: LS.get('mediaMode', '') }; // which way of getting thumbnails works on this phone
  let cacheStore = null;
  async function mediaCache() {
    if (cacheStore === null) { try { cacheStore = await caches.open('moc-media-v1'); } catch { cacheStore = false; } }
    return cacheStore || null;
  }
  const cacheKey = (f, px) => `${location.origin}/__moc_media/${f.id}/${encodeURIComponent(f.modifiedTime)}/${px}`;

  let shrinking = Promise.resolve();
  const shrink = (blob, px) => { // one at a time: each opens a full-size photo for a moment
    const p = shrinking.then(() => shrinkNow(blob, px));
    shrinking = p.catch(() => {});
    return p;
  };
  async function shrinkNow(blob, px) {
    const url = URL.createObjectURL(blob);
    try {
      const im = new Image();
      im.src = url;
      await im.decode();
      const k = Math.min(1, px / Math.max(im.naturalWidth, im.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(im.naturalWidth * k));
      c.height = Math.max(1, Math.round(im.naturalHeight * k));
      c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
      return await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode'))), 'image/jpeg', 0.84));
    } finally { URL.revokeObjectURL(url); }
  }
  const imgLoads = (src) => new Promise((res) => { const im = new Image(); im.onload = () => res(true); im.onerror = () => res(false); im.src = src; });

  async function thumbSrc(f, px) {
    const id = `${f.id}~${px}`;
    if (URLS.has(id)) return URLS.get(id);
    if (INFLIGHT.has(id)) return INFLIGHT.get(id);
    const p = (async () => {
      const cache = await mediaCache();
      const ck = cacheKey(f, px);
      const hit = cache && await cache.match(ck);
      if (hit) return URL.createObjectURL(await hit.blob());
      let blob = null;
      const sized = (l) => (l ? l.replace(/=s\d+[^/=]*$/, '') + `=s${px}` : '');
      const viaLink = async (link) => { // Drive's ready-made thumbnail, in whichever way this phone allows
        const m = Media.mode;
        if (!m || m === 'plain') {
          try { const r = await fetch(link); if (r.ok) { Media.mode = 'plain'; return r.blob(); } } catch { /* blocked */ }
        }
        if (!m || m === 'auth') {
          try { const r = await fetch(link, { headers: { Authorization: 'Bearer ' + Auth.token } }); if (r.ok) { Media.mode = 'auth'; return r.blob(); } } catch { /* blocked */ }
        }
        if ((!m || m === 'img') && await imgLoads(link)) { Media.mode = 'img'; return link; }
        return null;
      };
      if (f.thumbnailLink && Media.mode !== 'orig') {
        let got = await viaLink(sized(f.thumbnailLink));
        if (!got && !CFG.mock) { // links expire after some hours: ask Drive for a fresh one
          const fresh = await g(`/drive/v3/files/${f.id}`, { query: { fields: 'thumbnailLink' } }).catch(() => null);
          if (fresh?.thumbnailLink) { f.thumbnailLink = fresh.thumbnailLink; got = await viaLink(sized(fresh.thumbnailLink)); }
        }
        if (got && Media.mode) LS.set('mediaMode', Media.mode);
        if (!got && !Media.mode) Media.mode = 'orig'; // (not remembered: try links again next time the app opens)
        if (typeof got === 'string') return got;
        blob = got;
      }
      if (!blob) { // last resort: download the photo itself and shrink it on the phone
        if (!BROWSER_IMG.test(f.mimeType || '')) throw new Error('no preview');
        blob = await shrink(await g(`/drive/v3/files/${f.id}`, { query: { alt: 'media' }, as: 'blob' }), px);
      }
      if (cache) cache.put(ck, new Response(blob, { headers: { 'Content-Type': blob.type || 'image/jpeg' } })).catch(() => {});
      return URL.createObjectURL(blob);
    })();
    INFLIGHT.set(id, p);
    try { const u = await p; URLS.set(id, u); return u; } finally { INFLIGHT.delete(id); }
  }
  // The viewer / compare never open the original: a 48-megapixel photo needs about 200 MB once decoded, and two of
  // them make the phone close and restart the app. 2600 px stays sharp when zoomed.
  const SHARP = 2600;
  const longSide = (src) => new Promise((res) => {
    const im = new Image();
    im.onload = () => res(Math.max(im.naturalWidth, im.naturalHeight));
    im.onerror = () => res(0);
    im.src = src;
  });
  async function sharpSrc(f) {
    const u = await thumbSrc(f, SHARP);
    const n = await longSide(u);
    if (n > 1600) return u;
    // Drive gave a smaller copy than asked for, of a big photo: make the sharp one here, once, and keep it
    if (Media.mode === 'orig' || !BROWSER_IMG.test(f.mimeType || '') || (+f.size || 0) < 1200000) return null;
    const blob = await shrink(await g(`/drive/v3/files/${f.id}`, { query: { alt: 'media' }, as: 'blob' }), SHARP);
    const cache = await mediaCache();
    if (cache) cache.put(cacheKey(f, SHARP), new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } })).catch(() => {});
    const made = URL.createObjectURL(blob);
    URLS.set(`${f.id}~${SHARP}`, made);
    return made;
  }

  // load placeholders when they come near the screen (4 at a time)
  const queue = [];
  let active = 0;
  function pump() {
    while (active < 4 && queue.length) {
      const img = queue.shift();
      const m = /#moc=([^~]+)~(\d+)$/.exec(img.getAttribute('src') || '');
      if (!m || !img.isConnected) continue;
      const f = findById(m[1]);
      if (!f) { img.dispatchEvent(new Event('error')); continue; }
      active++;
      thumbSrc(f, +m[2]).then((u) => {
        if (!img.isConnected || !(img.getAttribute('src') || '').includes('#moc=' + m[1])) return;
        if (img.hasAttribute('data-fade')) {
          img.classList.remove('ready');
          img.addEventListener('load', () => img.classList.add('ready'), { once: true });
        }
        img.src = u;
      }).catch(() => img.dispatchEvent(new Event('error'))).finally(() => { active--; pump(); });
    }
  }
  function findById(id) {
    for (const l of Object.values(D.files)) { const f = l.find((x) => x.id === id); if (f) return f; }
    return null;
  }
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { io.unobserve(e.target); queue.push(e.target); }
    pump();
  }, { rootMargin: '400px 200px' }) : null;
  function watch(img) {
    if (!/#moc=/.test(img.getAttribute('src') || '')) return;
    if (io) io.observe(img); else { queue.push(img); pump(); }
  }
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') { if (m.target.tagName === 'IMG') watch(m.target); continue; }
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === 'IMG') watch(n); else n.querySelectorAll?.('img').forEach(watch);
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });

  // ================================================================ screens owned by the phone edition
  function screen(html) {
    document.body.classList.add('remote');
    document.getElementById('app').innerHTML = `<div class="gate"><div class="gate-card">
      <img class="gate-logo" src="img/logo-mark.png" alt="">
      <h1>My Ortho Cases</h1>${html}</div>
      <div class="gate-foot">Dr. Rafat Hittini · Orthopedic Surgery</div></div>`;
  }
  function signInScreen(msg = '') {
    screen(`<p>Your case library, straight from your Google Drive.</p>
      <button class="gate-btn" id="g-in">
        <svg viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="m6.3 14.7 6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>
        Sign in with Google</button>
      ${msg ? `<div class="gate-msg">${escH(msg)}</div>` : ''}
      <div class="gate-note">Use the Google account whose Drive holds <b>${escH(CFG.folderName)}</b>. Your cases stay in your Drive; nothing is uploaded anywhere else.</div>`);
    document.getElementById('g-in').addEventListener('click', () => Auth.go(false));
  }
  const FRIENDLY = {
    access_denied: 'Sign-in was cancelled. Tap the button to try again.',
    state: 'Sign-in did not finish. Please try again.',
  };

  // ================================================================ the API the screens talk to
  const caseOr404 = async (url) => {
    await loaded();
    let key = new URL(url, location.href).searchParams.get('key') || '';
    for (let i = 0; i < 10 && RENAMED[key] && !byKey()[key]; i++) key = RENAMED[key];
    let fo = byKey()[key];
    if (!fo) { await refresh(); fo = byKey()[key]; }
    if (!fo) { const e = new Error('Case folder not found in Google Drive. It may have been renamed or moved.'); e.status = 404; throw e; }
    return fo;
  };
  async function loadNotes(fo) {
    const texts = (D.files[fo.id] || []).filter((f) => fileKind(f.name) === 'text' && TEXTS[f.id]?.mtime !== f.modifiedTime);
    await pool(texts, 3, async (f) => {
      try { TEXTS[f.id] = { mtime: f.modifiedTime, text: (await g(`/drive/v3/files/${f.id}`, { query: { alt: 'media' }, as: 'text' })).slice(0, 20000) }; }
      catch { TEXTS[f.id] = { mtime: f.modifiedTime, text: '' }; }
    });
  }
  const api = {
    async get(url) {
      const path = url.split('?')[0];
      if (path === '/api/meta') {
        await loaded();
        return {
          app: APP_NAME, root: D.root ? `Google Drive › ${D.root.name}` : CFG.folderName, root_exists: !!D.root,
          stages: VOC.stages, categories: VOC.categories, views: VOC.views, regions: VOC.region_names,
          today: nowIso().slice(0, 10), ocr: { ...OCRQ.state }, remote: true, drive: true, suppliers: VOC.suppliers || [],
        };
      }
      if (path === '/api/cases') {
        await loaded();
        return { cases: D.folders.map((fo) => buildCase(fo)), ocr: { ...OCRQ.state } };
      }
      if (path === '/api/case') {
        const fo = await caseOr404(url);
        await loadNotes(fo);
        return buildCase(fo, true);
      }
      if (path === '/api/ocr/status') return { ...OCRQ.state };
      throw new Error('This only works in the laptop app.');
    },
    async post(url, body = {}) {
      const path = url.split('?')[0];
      if (path === '/api/case/save') { const fo = await caseOr404(url); return oneByOne(() => save(fresh(fo), body)); }
      if (path === '/api/case/delete') { const fo = await caseOr404(url); return oneByOne(() => deleteCase(fo, body.password)); }
      if (path === '/api/case/delete-image') {
        const fo = await caseOr404(url);
        const name = new URL(url, location.href).searchParams.get('name') || '';
        return oneByOne(() => deleteImage(fo, name, body.password));
      }
      if (path === '/api/case/refresh') { // the "Update case" button
        const fo = await caseOr404(url);
        return oneByOne(async () => {
          await refresh();
          const f = fresh(fo);
          const note = await updateCase(f);
          await loadNotes(f);
          return { ...buildCase(f, true), ...(note ? { note } : {}) };
        });
      }
      if (path === '/api/case/ocr') {
        const fo = await caseOr404(url);
        const lapName = D.names.cases?.[fo.name];
        if (lapName) delete D.names.cases[fo.name]; // read again: use this phone's reading
        return oneByOne(async () => {
          const f = fresh(fo);
          await readIdPhoto(f);
          const note = await updateCase(f);
          return { ...buildCase(f, true), ...(note ? { note } : {}) };
        });
      }
      if (path === '/api/ocr/run') { await refresh(); afterRefresh(); return { started: true }; }
      if (path === '/api/case/rotate') {
        const fo = await caseOr404(url);
        const q = new URLSearchParams(url.split('?')[1] || '');
        await rotateFile(fo, q.get('name') || '', +q.get('deg') || 90);
        return buildCase(fo, true);
      }
      throw new Error('This only works in the laptop app.');
    },
  };

  window.MocBackend = {
    api,
    async ready() {
      if (CFG.mock) return true;
      if (!CFG.clientId) {
        screen('<p>This copy of the app has no Google sign-in key yet.</p><div class="gate-note">Add the Client ID to <b>config.js</b>.</div>');
        return false;
      }
      if (Auth.valid()) {
        if (!D.at) screen('<p>Opening your cases from Google Drive…</p><span class="spin"></span>');
        return true;
      }
      if (redirect?.error) { signInScreen(redirect.silent ? '' : (FRIENDLY[redirect.error] || `Google said: ${redirect.error}`)); return false; }
      if (LS.get('signedIn', false) && !redirect) { screen('<p>Signing in…</p><span class="spin"></span>'); Auth.go(true); return false; }
      signInScreen();
      return false;
    },
    thumbUrl(key, name, s) {
      const f = fileOf(key, name);
      return f ? `${PIXEL}#moc=${f.id}~${bucket(s)}` : PIXEL;
    },
    async loadInto(img, key, f, onUpgrade) {
      const file = fileOf(key, f.name);
      if (!file) throw new Error('file not found');
      img.dataset.moc = file.id;
      img.src = await thumbSrc(file, 1600);
      const u = await sharpSrc(file).catch(() => null);
      if (!u || !img.isConnected || img.dataset.moc !== file.id) return;
      img.addEventListener('load', () => onUpgrade?.(), { once: true });
      img.src = u;
    },
    videoHtml(key, f) {
      const file = fileOf(key, f.name);
      const poster = file ? `<img class="v-poster" src="${PIXEL}#moc=${file.id}~800" alt="">` : '';
      return `<div class="msg">${poster}<div>Videos play in the Google Drive app.</div>
        ${file?.webViewLink ? `<a class="btn on-dark" href="${escH(file.webViewLink)}" target="_blank" rel="noopener">▶ Play in Google Drive</a>` : ''}</div>`;
    },
    notFoundHtml() {
      return `<div class="empty"><img src="img/logo-mark.png" alt=""><h3>“${escH(CFG.folderName)}” not found</h3>
        <p>No case folders found in this Google Drive.<br>Check that you signed in with the account your laptop backs up to,
        and that Google Drive on the laptop backs up the cases folder, then try again.</p>
        <button class="btn" onclick="MocBackend.retry()">Try again</button></div>`;
    },
    async retry() { D.root = null; await refresh(); window.loadMeta && await window.loadMeta(); window.renderHome && window.renderHome(); },
    signOut() {
      const t = Auth.tok?.t;
      if (t) fetch('https://oauth2.googleapis.com/revoke?token=' + encodeURIComponent(t), { method: 'POST', mode: 'no-cors' }).catch(() => {});
      ['auth', 'signedIn', 'email', 'data', 'ocr', 'mediaMode'].forEach(LS.del);
      caches?.delete('moc-media-v1').catch(() => {});
      location.replace(location.pathname);
    },
    _debug: { D, parseIdText, classify, parseFolderName, buildCase, refresh, Media },
  };

  if (redirect?.ok) {
    LS.set('signedIn', true);
    g('/drive/v3/about', { query: { fields: 'user(emailAddress)' } }).then((a) => LS.set('email', a.user?.emailAddress || '')).catch(() => {});
  }
})();
