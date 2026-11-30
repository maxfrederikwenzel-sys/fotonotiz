'use strict';
/*
 * Fotonotiz
 * Foto oder Video aufnehmen, separat dazu sprechen. Gemini macht daraus Überschrift,
 * Stichpunkte und ein wörtliches Transkript. Alles bleibt auf dem Gerät (IndexedDB);
 * nur die Sprachaufnahme geht zur Auswertung an Google.
 */

const VERSION = '1.7';
const API = 'https://generativelanguage.googleapis.com/v1beta';
const MAX_REC_SEC = 300; // 5 Minuten – passt sicher in eine Gemini-Anfrage

const $ = (s, el = document) => el.querySelector(s);
const view = $('#view');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDate = t => new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) + ' Uhr';
const fmtSec = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const mb = b => (b / 1048576).toLocaleString('de-DE', { maximumFractionDigits: 1 });
const titleOf = n => n.title || `Notiz vom ${new Date(n.created).toLocaleDateString('de-DE')}`;

// Strich-Icons (24×24), Farbe kommt aus dem Text drumherum.
const ICONS = {
  camera: '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>',
  video: '<rect x="2.5" y="6" width="13" height="12" rx="2.5"/><path d="M15.5 10.5 21 7.5v9l-5.5-3z"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/>',
  stop: '<rect x="7" y="7" width="10" height="10" rx="2.5" fill="currentColor" stroke="none"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  gallery: '<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/>',
  share: '<path d="M12 3v12M7.5 7.5 12 3l4.5 4.5"/><path d="M5 12v6.5A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V12"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/>',
  trash: '<path d="M4 7h16M9.5 7V4h5v3M6 7l1 13h10l1-13"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
};
const icon = (name, size = 24) => `<svg class="ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

// ---------- Einstellungen ----------
const S = {
  get key() { return localStorage.getItem('wn.key') || ''; },
  set key(v) { v ? localStorage.setItem('wn.key', v) : localStorage.removeItem('wn.key'); },
  get model() { return localStorage.getItem('wn.model') || ''; },
  set model(v) { v ? localStorage.setItem('wn.model', v) : localStorage.removeItem('wn.model'); },
  get models() { try { return JSON.parse(localStorage.getItem('wn.models')) || []; } catch { return []; } },
  set models(v) { localStorage.setItem('wn.models', JSON.stringify(v)); },
};

// ---------- Datenbank (IndexedDB) ----------
let dbp;
function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('fotonotiz', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('notes')) d.createObjectStore('notes', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    let out;
    if (req) req.onsuccess = () => { out = req.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('Speichern abgebrochen'));
  });
}
const Notes = {
  all: () => tx('notes', 'readonly', s => s.getAll()),
  get: id => tx('notes', 'readonly', s => s.get(id)),
  put: n => tx('notes', 'readwrite', s => s.put(n)),
  del: id => tx('notes', 'readwrite', s => s.delete(id)),
};
const Files = {
  get: k => tx('files', 'readonly', s => s.get(k)),
  put: (k, b) => tx('files', 'readwrite', s => s.put(b, k)),
  del: k => tx('files', 'readwrite', s => s.delete(k)),
};

// ---------- Navigation ----------
const pageURLs = [];
const objURL = b => { const u = URL.createObjectURL(b); pageURLs.push(u); return u; };
let editing = false;

function setHeader(title, back) {
  const t = $('#title');
  t.textContent = title;
  t.classList.toggle('date', !back);
  $('#backBtn').hidden = !back;
  $('#settingsBtn').hidden = location.hash === '#/einstellungen';
}
$('#backBtn').addEventListener('click', () => { location.hash = '#/'; });
$('#settingsBtn').addEventListener('click', () => { location.hash = '#/einstellungen'; });

async function route() {
  while (pageURLs.length) URL.revokeObjectURL(pageURLs.pop());
  editing = false;
  const h = location.hash || '#/';
  if (h !== '#/neu' && isRecording()) stopRec(false);
  window.scrollTo(0, 0);
  if (h.startsWith('#/n/')) return showNote(h.slice(4));
  if (h === '#/neu') return showNew();
  if (h === '#/einstellungen') return showSettings();
  return showList();
}
window.addEventListener('hashchange', route);

function changed(id) {
  if (editing) return;
  const h = location.hash || '#/';
  if (h === '#/' || h === '#/n/' + id) route();
}

// ---------- Übersicht ----------
function badge(n) {
  if (busy.has(n.id)) return '<span class="badge">wird ausgewertet</span>';
  if (n.status === 'wartet') return '<span class="badge">wartet</span>';
  if (n.status === 'fehler') return '<span class="badge err">Fehler</span>';
  return '';
}

async function showList() {
  setHeader(new Date().toLocaleDateString('de-DE', { weekday: 'long', day: 'numeric', month: 'long' }), false);
  const notes = (await Notes.all()).sort((a, b) => b.created - a.created);
  const iosBrowser = /iPhone|iPad|iPod/.test(navigator.userAgent) && !navigator.standalone;
  const hour = new Date().getHours();
  const greet = hour < 11 ? 'Guten Morgen' : hour < 18 ? 'Hallo' : 'Guten Abend';
  view.innerHTML = `
    <section class="hero">
      <h1>${greet}</h1>
      <p>${notes.length ? `${notes.length} Notiz${notes.length === 1 ? '' : 'en'} gespeichert` : 'Foto machen, dazu sprechen – fertig.'}</p>
    </section>
    ${iosBrowser ? `<div class="banner">Tipp: Unten in Safari auf <b>Teilen</b> tippen und <b>„Zum Home-Bildschirm“</b> wählen. Dann die App nur noch über das neue Symbol öffnen.</div>` : ''}
    ${!S.key ? `<a class="banner link-card" href="#/einstellungen"><b>Einmalig einrichten</b><span>Gemini-Schlüssel eintragen →</span></a>` : ''}
    ${notes.length > 4 ? `<label class="search">${icon('search', 20)}<input type="search" id="q" placeholder="Suchen …" autocomplete="off"></label>` : ''}
    <ul class="list" id="list"></ul>
    ${notes.length ? '' : `<div class="empty card">${icon('camera', 40)}<p>Noch keine Notizen.<br>Unten auf <b>„Neue Notiz“</b> tippen.</p></div>`}
    <div class="fabwrap"><a class="btn big primary" href="#/neu">${icon('plus')} Neue Notiz</a></div>`;
  const list = $('#list');
  const draw = q => {
    q = (q || '').trim().toLowerCase();
    const shown = q ? notes.filter(n => [n.title, n.summary, n.transcript].join(' ').toLowerCase().includes(q)) : notes;
    list.innerHTML = shown.map(n => {
      const ph = icon(n.mediaType === 'video' ? 'video' : n.mediaType === 'photo' ? 'camera' : 'mic', 28);
      return `<li><a class="item" href="#/n/${n.id}">
        <div class="thumb${n.mediaType === 'video' ? ' vid' : ''}">${n.thumb ? `<img src="${n.thumb}" alt="">` : ph}</div>
        <div><div class="t">${esc(titleOf(n))}</div><div class="d">${esc(fmtDate(n.created))}${badge(n)}</div></div>
      </a></li>`;
    }).join('') || (q ? '<p class="empty">Nichts gefunden.</p>' : '');
  };
  draw('');
  $('#q')?.addEventListener('input', e => draw(e.target.value));
}

// ---------- Neue Notiz ----------
let draft = null;
const newDraft = () => ({ media: null, mediaType: '', mediaURL: '', thumb: '', poster: '', frames: [], pick: 0, thumbP: null, audio: null, audioURL: '', dur: 0 });

function discardDraft() {
  if (!draft) return;
  if (isRecording()) stopRec(true);
  if (draft.mediaURL) URL.revokeObjectURL(draft.mediaURL);
  if (draft.audioURL) URL.revokeObjectURL(draft.audioURL);
  draft = null;
}

function showNew() {
  setHeader('Neue Notiz', true);
  const d = draft ||= newDraft();
  view.innerHTML = `
    <section class="step">
      <h2>1. Foto oder Video</h2>
      ${d.media ? `
        ${d.mediaType === 'video'
          ? `<video class="preview" src="${d.mediaURL}" controls playsinline ${d.poster ? `poster="${d.poster}"` : ''}></video><div id="frames"></div>`
          : `<img class="preview" src="${d.mediaURL}" alt="">`}
        <button class="link" id="rmMedia">Anderes Foto/Video nehmen</button>`
      : `
        <div class="row">
          <button class="tile" id="bPhoto">${icon('camera', 32)}<span>Foto</span></button>
          <button class="tile" id="bVideo">${icon('video', 32)}<span>Video</span></button>
        </div>
        <button class="link" id="bGallery">${icon('gallery', 18)} Aus den Fotos auswählen</button>`}
    </section>
    <section class="step">
      <h2>2. Dazu sprechen</h2>
      <div id="rec"></div>
    </section>
    <button class="btn big primary" id="save">Speichern</button>
    ${d.media || d.audio ? '<p class="center"><button class="link danger" id="discard">Verwerfen</button></p>' : ''}`;
  $('#bPhoto')?.addEventListener('click', () => $('#pickPhoto').click());
  $('#bVideo')?.addEventListener('click', () => $('#pickVideo').click());
  $('#bGallery')?.addEventListener('click', () => $('#pickGallery').click());
  $('#rmMedia')?.addEventListener('click', () => {
    URL.revokeObjectURL(d.mediaURL);
    Object.assign(d, { media: null, mediaType: '', mediaURL: '', thumb: '', poster: '', frames: [], pick: 0, thumbP: null });
    showNew();
  });
  $('#discard')?.addEventListener('click', () => {
    if (confirm('Diese Notiz verwerfen?')) { discardDraft(); location.hash = '#/'; }
  });
  $('#save').addEventListener('click', saveDraft);
  renderRec();
  renderFrames();
}

function renderFrames() {
  const box = $('#frames'), d = draft;
  if (!box || !d) return;
  const pv = $('video.preview');
  if (pv && d.poster && pv.poster !== d.poster) pv.poster = d.poster;
  if (d.frames.length < 2) {
    box.innerHTML = d.thumbP && !d.thumb ? '<p class="hint"><span class="spinner"></span>Vorschaubild wird gesucht …</p>' : '';
    return;
  }
  box.innerHTML = `<p class="hint">Bild für die Übersicht (zum Ändern antippen):</p>
    <div class="frames">${d.frames.map((f, i) => `<button class="frame${i === d.pick ? ' on' : ''}" data-i="${i}" aria-label="Bild ${i + 1}"><img src="${f.thumb}" alt=""></button>`).join('')}</div>`;
  box.querySelectorAll('.frame').forEach(b => b.addEventListener('click', () => {
    const f = d.frames[+b.dataset.i];
    Object.assign(d, { pick: +b.dataset.i, thumb: f.thumb, poster: f.poster });
    const v = $('video.preview'); if (v) v.poster = f.poster;
    renderFrames();
  }));
}

function onPick(e) {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f || !draft) return;
  const isVideo = f.type.startsWith('video') || /\.(mov|mp4|m4v)$/i.test(f.name);
  const blob = f.type ? f : new Blob([f], { type: isVideo ? 'video/quicktime' : 'image/jpeg' });
  if (draft.mediaURL) URL.revokeObjectURL(draft.mediaURL);
  Object.assign(draft, { media: blob, mediaType: isVideo ? 'video' : 'photo', mediaURL: URL.createObjectURL(blob), thumb: '', poster: '', frames: [], pick: 0 });
  const d = draft;
  const p = d.thumbP = makeThumb(blob, d.mediaType).then(r => {
    if (d.thumbP !== p) return; // inzwischen anderes Video gewählt
    Object.assign(d, r);
    if (draft === d && location.hash === '#/neu') renderFrames();
  });
  showNew();
}
for (const id of ['pickPhoto', 'pickVideo', 'pickGallery']) $('#' + id).addEventListener('change', onPick);

function drawThumb(src, w, h) {
  const size = 240, c = document.createElement('canvas');
  c.width = c.height = size;
  const k = Math.max(size / w, size / h), dw = w * k, dh = h * k;
  c.getContext('2d').drawImage(src, (size - dw) / 2, (size - dh) / 2, dw, dh);
  return c.toDataURL('image/jpeg', 0.7);
}
// Vorschaubild: bei Videos mehrere Bilder ansehen und das schärfste, gut belichtete nehmen.
async function makeThumb(blob, type) {
  if (type === 'photo') {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
      return { thumb: drawThumb(img, img.naturalWidth, img.naturalHeight), poster: '', frames: [] };
    } catch { return { thumb: '', poster: '', frames: [] }; } finally { URL.revokeObjectURL(url); }
  }
  const frames = await videoFrames(blob).catch(e => { console.warn('Vorschaubild', e); return []; });
  if (!frames.length) return { thumb: '', poster: '', frames: [] };
  const best = frames.reduce((a, f) => (f.score > a.score ? f : a));
  return { thumb: best.thumb, poster: best.poster, frames, pick: frames.indexOf(best) };
}

async function videoFrames(blob) {
  const url = URL.createObjectURL(blob);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
  // iOS liefert nur Bilder von Videos, die im Dokument hängen und einmal angespielt wurden.
  v.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none';
  document.body.appendChild(v);
  const wait = (ev, ms) => new Promise(res => {
    const h = () => { clearTimeout(t); res(true); };
    const t = setTimeout(() => { v.removeEventListener(ev, h); res(false); }, ms);
    v.addEventListener(ev, h, { once: true });
  });
  try {
    const loaded = wait('loadeddata', 10000);
    v.src = url; v.load();
    if (!(await loaded)) throw new Error('Video lädt nicht');
    try { await v.play(); } catch {}
    v.pause();
    const dur = isFinite(v.duration) ? v.duration : 0;
    const times = dur > 1.5 ? [0.15, 0.32, 0.5, 0.68, 0.85].map(f => Math.max(0.4, f * dur)) : [Math.min(0.3, dur / 2)];
    const W = 96, H = Math.max(1, Math.round(W * (v.videoHeight || 1) / (v.videoWidth || 1)));
    const sc = document.createElement('canvas'); sc.width = W; sc.height = H;
    const sctx = sc.getContext('2d', { willReadFrequently: true });
    const out = [];
    for (const t of times) {
      const seeked = wait('seeked', 4000);
      v.currentTime = t;
      if (!(await seeked)) continue;
      await new Promise(r => setTimeout(r, 60));
      sctx.drawImage(v, 0, 0, W, H);
      const score = frameScore(sctx.getImageData(0, 0, W, H).data, W, H);
      if (score < 0) continue; // komplett schwarz → kein echtes Bild bekommen
      out.push({ t, score, thumb: drawThumb(v, v.videoWidth, v.videoHeight), poster: drawPoster(v) });
    }
    return out;
  } finally {
    v.removeAttribute('src'); v.load(); v.remove();
    URL.revokeObjectURL(url);
  }
}

// Schärfe (Kantenstärke) × Belichtung × Kontrast. Negativ = leeres/schwarzes Bild.
function frameScore(d, w, h) {
  const g = new Float32Array(w * h);
  let sum = 0;
  for (let i = 0, j = 0; i < g.length; i++, j += 4) { g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2]; sum += g[i]; }
  const mean = sum / g.length;
  let v = 0; for (let i = 0; i < g.length; i++) v += (g[i] - mean) ** 2;
  const sd = Math.sqrt(v / g.length);
  if (mean < 4 && sd < 3) return -1;
  let lap = 0, n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x, L = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w];
    lap += L * L; n++;
  }
  const sharp = Math.sqrt(lap / Math.max(1, n));
  const expo = Math.max(0.05, 1 - Math.abs(mean - 125) / 125);
  const contrast = Math.min(1, sd / 40);
  return sharp * (0.3 + expo) * (0.3 + contrast);
}

function drawPoster(v) {
  const k = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.72);
}

// Ältere Videonotizen ohne gutes Vorschaubild im Hintergrund nachrüsten.
let fixingThumbs = false;
async function fixOldThumbs() {
  if (fixingThumbs) return;
  fixingThumbs = true;
  try {
    for (const n of await Notes.all()) {
      if (n.mediaType !== 'video' || n.thumbV >= 2) continue;
      const media = await Files.get(n.id + ':media');
      if (!media) continue;
      const r = await makeThumb(media, 'video');
      const cur = await Notes.get(n.id);
      if (!cur) continue;
      cur.thumbV = 2;
      if (r.thumb) { cur.thumb = r.thumb; cur.poster = r.poster; }
      await Notes.put(cur);
      changed(n.id);
    }
  } finally { fixingThumbs = false; }
}

// ---------- Sprachaufnahme ----------
const rec = { mr: null, stream: null, chunks: [], t0: 0, timer: null, cancel: false };
const isRecording = () => !!rec.mr && rec.mr.state === 'recording';

function renderRec() {
  const box = $('#rec');
  if (!box || !draft) return;
  if (isRecording()) {
    box.innerHTML = `<div class="recwrap"><button class="recbtn on" id="recBtn" aria-label="Aufnahme beenden">${icon('stop', 40)}</button>
      <div class="rectime" id="recT">${fmtSec((Date.now() - rec.t0) / 1000)}</div>
      <p class="hint">Zum Beenden tippen · höchstens ${MAX_REC_SEC / 60} Minuten</p></div>`;
  } else if (draft.audio) {
    box.innerHTML = `<audio controls src="${draft.audioURL}"></audio>
      <button class="link" id="recBtn">Nochmal neu aufnehmen</button>`;
  } else {
    box.innerHTML = `<div class="recwrap"><button class="recbtn" id="recBtn" aria-label="Aufnahme starten">${icon('mic', 40)}</button>
      <div class="reclabel">Tippen und sprechen</div>
      <p class="hint">Einfach erzählen, was Sache ist – z. B. „Hier muss ein M6-Loch gebohrt werden …“</p></div>`;
  }
  $('#recBtn').addEventListener('click', () => {
    if (isRecording()) return stopRec(false);
    if (draft.audio && !confirm('Die bisherige Aufnahme wird ersetzt. Weiter?')) return;
    startRec();
  });
  $('#save').disabled = isRecording() || !(draft.media || draft.audio);
}

async function startRec() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    alert('Dieses Gerät kann hier leider keine Sprachaufnahme machen.');
    return;
  }
  try {
    rec.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch {
    alert('Kein Zugriff aufs Mikrofon.\n\nBitte in den iPhone-Einstellungen das Mikrofon für diese App bzw. Safari erlauben.');
    return;
  }
  const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(m => MediaRecorder.isTypeSupported(m)) || '';
  const mr = new MediaRecorder(rec.stream, mime ? { mimeType: mime } : undefined);
  rec.mr = mr; rec.chunks = []; rec.cancel = false;
  mr.ondataavailable = e => { if (e.data && e.data.size) rec.chunks.push(e.data); };
  mr.onstop = () => {
    rec.stream?.getTracks().forEach(t => t.stop());
    rec.stream = null; rec.mr = null;
    if (rec.cancel || !draft) return;
    const blob = new Blob(rec.chunks, { type: (mr.mimeType || mime || 'audio/mp4').split(';')[0] });
    if (blob.size < 500) alert('Die Aufnahme ist leer. Bitte nochmal versuchen.');
    else {
      if (draft.audioURL) URL.revokeObjectURL(draft.audioURL);
      Object.assign(draft, { audio: blob, audioURL: URL.createObjectURL(blob), dur: Math.round((Date.now() - rec.t0) / 1000) });
    }
    if (location.hash === '#/neu') showNew();
  };
  mr.start(1000);
  rec.t0 = Date.now();
  rec.timer = setInterval(() => {
    const s = (Date.now() - rec.t0) / 1000;
    const t = $('#recT');
    if (t) t.textContent = fmtSec(s);
    if (s >= MAX_REC_SEC) stopRec(false);
  }, 250);
  renderRec();
}

function stopRec(cancel) {
  clearInterval(rec.timer);
  if (rec.mr && rec.mr.state !== 'inactive') { rec.cancel = cancel; rec.mr.stop(); }
}

async function saveDraft() {
  const d = draft;
  if (!d || !(d.media || d.audio)) return;
  const btn = $('#save');
  btn.disabled = true; btn.textContent = 'Speichere …';
  try {
    if (d.thumbP) await d.thumbP;
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
    const n = {
      id, created: Date.now(), title: '', summary: '', transcript: '',
      status: d.audio ? 'wartet' : 'fertig', error: '',
      mediaType: d.mediaType, mediaMime: d.media?.type || '',
      hasAudio: !!d.audio, audioMime: d.audio?.type || '', dur: d.dur, thumb: d.thumb, poster: d.poster, thumbV: 2,
    };
    if (d.media) await Files.put(id + ':media', d.media);
    if (d.audio) await Files.put(id + ':audio', d.audio);
    await Notes.put(n);
    navigator.storage?.persist?.().catch(() => {});
    discardDraft();
    location.replace('#/n/' + id);
    processQueue();
  } catch (e) {
    console.error(e);
    alert('Speichern hat nicht geklappt: ' + (e.message || e) + '\n\nIst das iPhone vielleicht voll?');
    btn.disabled = false; btn.textContent = 'Speichern';
  }
}

// ---------- Notiz ansehen ----------
async function showNote(id) {
  setHeader('Notiz', true);
  const n = await Notes.get(id);
  if (!n) { location.replace('#/'); return; }
  const media = n.mediaType ? await Files.get(id + ':media') : null;
  const audio = n.hasAudio ? await Files.get(id + ':audio') : null;
  if (location.hash !== '#/n/' + id) return;

  let status = '';
  if (busy.has(id)) status = '<div class="status"><span class="spinner"></span>Wird ausgewertet …</div>';
  else if (n.status === 'wartet') status = `<div class="status">${S.key ? esc(n.error || 'Wartet auf Auswertung.') : 'Noch kein Gemini-Schlüssel eingetragen. <a href="#/einstellungen">Jetzt eintragen</a>'}<br><button class="btn" id="retry">Jetzt auswerten</button></div>`;
  else if (n.status === 'fehler') status = `<div class="status err">${esc(n.error || 'Auswertung fehlgeschlagen.')}<br><button class="btn" id="retry">Nochmal versuchen</button></div>`;

  view.innerHTML = `<article class="note">
    ${media ? (n.mediaType === 'video'
      ? `<video class="media" src="${objURL(media)}" controls playsinline preload="metadata" ${n.poster ? `poster="${n.poster}"` : ''}></video>`
      : `<img class="media" src="${objURL(media)}" alt="">`) : ''}
    <h2>${esc(titleOf(n))}</h2>
    <p class="meta">${esc(fmtDate(n.created))}</p>
    ${status}
    ${n.summary ? `<div class="card summary">${esc(n.summary)}</div>` : ''}
    ${audio ? `<div class="card"><h3>${icon('mic', 18)} Originalaufnahme</h3><audio controls preload="metadata" src="${objURL(audio)}"></audio></div>` : ''}
    ${n.transcript ? `<details class="card"><summary>Wörtliches Transkript</summary><p class="transcript">${esc(n.transcript)}</p></details>` : ''}
    <div class="actions">
      <button class="btn" id="share">${icon('share', 20)} Teilen</button>
      <button class="btn" id="edit" ${busy.has(id) ? 'disabled' : ''}>${icon('edit', 20)} Ändern</button>
      <button class="btn danger wide" id="del">${icon('trash', 20)} Löschen</button>
    </div>
  </article>`;

  $('#retry')?.addEventListener('click', async () => {
    if (!S.key) { location.hash = '#/einstellungen'; return; }
    n.status = 'wartet'; n.error = '';
    await Notes.put(n);
    processQueue();
  });
  $('#share').addEventListener('click', () => shareNote(n, media));
  $('#edit').addEventListener('click', () => editNote(n));
  $('#del').addEventListener('click', async () => {
    if (!confirm('Diese Notiz wirklich löschen?\nDas lässt sich nicht rückgängig machen.')) return;
    await Notes.del(id);
    await Files.del(id + ':media');
    await Files.del(id + ':audio');
    location.replace('#/');
  });
}

function editNote(n) {
  editing = true;
  setHeader('Notiz ändern', true);
  view.innerHTML = `<div class="section stack">
    <label>Überschrift<input type="text" id="eT" value="${esc(n.title)}" placeholder="${esc(titleOf(n))}"></label>
    <label>Zusammenfassung<textarea id="eS" rows="9">${esc(n.summary)}</textarea></label>
    <p class="hint">Das wörtliche Transkript und die Originalaufnahme bleiben immer unverändert.</p>
    <button class="btn big primary" id="eSave">Speichern</button>
    <button class="btn big" id="eCancel">Abbrechen</button>
  </div>`;
  $('#eSave').addEventListener('click', async () => {
    const cur = await Notes.get(n.id);
    if (!cur) return location.replace('#/');
    cur.title = $('#eT').value.trim();
    cur.summary = $('#eS').value.trim();
    await Notes.put(cur);
    route();
  });
  $('#eCancel').addEventListener('click', route);
}

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'video/quicktime': 'mov', 'video/mp4': 'mp4', 'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/wav': 'wav' };
const extOf = mime => EXT[(mime || '').split(';')[0]] || (mime || 'bin/bin').split('/')[1].split(';')[0];
const slug = s => s.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'notiz';

async function shareNote(n, media) {
  const title = titleOf(n);
  const text = [title, fmtDate(n.created), n.summary, n.transcript ? 'Wörtlich:\n' + n.transcript : ''].filter(Boolean).join('\n\n');
  const files = media ? [new File([media], `${slug(title)}.${extOf(media.type)}`, { type: media.type })] : [];
  try {
    if (files.length && navigator.canShare?.({ files })) await navigator.share({ files, title, text });
    else if (navigator.share) await navigator.share({ title, text });
    else { await navigator.clipboard.writeText(text); alert('Text wurde kopiert.'); }
  } catch (e) {
    if (e.name !== 'AbortError') alert('Teilen hat nicht geklappt: ' + e.message);
  }
}

// ---------- Auswertung mit Gemini ----------
const PROMPT = `Du bekommst eine Sprachnotiz auf Deutsch. Die Aufnahme beschreibt ein Foto oder Video, das dazu gemacht wurde – oft aus der Werkstatt (Restaurierung alter Autos, Handwerk), aber nicht immer.

Liefere drei Felder:
- "transkript": wortgetreue Abschrift auf Deutsch. Nichts weglassen, nichts umformulieren, nichts ergänzen – nur Satzzeichen und Absätze setzen. Fachbegriffe, Maße, Gewindegrößen (z. B. M6, M8x1,25), Drehmomente (Nm), Teilenummern und Zahlen exakt übernehmen. Unverständliche Stellen als [unverständlich] markieren.
- "titel": kurze, konkrete Überschrift mit höchstens 8 Wörtern, am besten Bauteil + Tätigkeit (z. B. "Kotflügel hinten links: M6-Bohrung setzen").
- "zusammenfassung": das Wichtigste als kurze Stichpunkte, jede Zeile beginnt mit "• ". Arbeitsschritte, Maße, benötigte Teile und offene To-dos zuerst. Nur was in der Aufnahme vorkommt, nichts dazudichten.

Ist die Aufnahme leer oder unverständlich: transkript = "", titel = "Ohne verständliche Sprachaufnahme", zusammenfassung = "".`;

const busy = new Set();
let queueRunning = false;

async function processQueue() {
  if (queueRunning) return;
  queueRunning = true;
  try {
    while (S.key && navigator.onLine !== false) {
      const next = (await Notes.all()).filter(n => n.status === 'wartet').sort((a, b) => a.created - b.created)[0];
      if (!next) break;
      if ((await processNote(next.id)) === 'stop') break;
    }
  } finally { queueRunning = false; }
}

async function processNote(id) {
  busy.add(id); changed(id);
  try {
    const audio = await Files.get(id + ':audio');
    if (!audio) throw Object.assign(new Error('Sprachaufnahme fehlt.'), { retry: false });
    const r = await transcribe(audio);
    const n = await Notes.get(id);
    if (n) {
      Object.assign(n, {
        title: (r.titel || '').trim(), summary: (r.zusammenfassung || '').trim(),
        transcript: (r.transkript || '').trim(), status: 'fertig', error: '',
      });
      await Notes.put(n);
    }
  } catch (e) {
    console.error(e);
    const n = await Notes.get(id);
    if (n) { n.status = e.retry ? 'wartet' : 'fehler'; n.error = e.message; await Notes.put(n); }
    if (e.retry) return 'stop';
  } finally {
    busy.delete(id); changed(id);
  }
}

const fail = (msg, retry = false) => Object.assign(new Error(msg), { retry });

async function transcribe(blob) {
  let audio = blob;
  try { audio = await Promise.race([toWav16k(blob), new Promise((_, rej) => setTimeout(() => rej(new Error('Zeitüberschreitung')), 15000))]); } catch (e) { console.warn('WAV-Umwandlung fehlgeschlagen, sende Original', e); }
  const mimeType = audio.type === 'audio/wav' ? 'audio/wav' : (audio.type || 'audio/mp4').split(';')[0];
  const data = await blobToBase64(audio);
  if (data.length > 19e6) throw fail('Die Aufnahme ist zu lang für die Auswertung.');

  const body = JSON.stringify({
    contents: [{ role: 'user', parts: [{ inlineData: { mimeType, data } }, { text: PROMPT }] }],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: { transkript: { type: 'STRING' }, titel: { type: 'STRING' }, zusammenfassung: { type: 'STRING' } },
        required: ['transkript', 'titel', 'zusammenfassung'],
        propertyOrdering: ['transkript', 'titel', 'zusammenfassung'],
      },
    },
  });

  if (!S.model) await refreshModels(S.key);
  // Reihenfolge: zuletzt erfolgreiches Modell, dann die schnellen Lite-Modelle, dann die großen.
  const stable = S.models.filter(n => /^gemini-\d+(\.\d+)?-flash(-lite)?$/.test(n));
  const tryModels = [S.model, ...stable.filter(n => /lite/.test(n)), ...stable.filter(n => !/lite/.test(n))]
    .filter((n, i, a) => n && a.indexOf(n) === i).slice(0, 6);

  // Gestaffelt: antwortet ein Modell nicht binnen 12 s, startet parallel das nächste.
  // Die erste brauchbare Antwort gewinnt, alle anderen Anfragen werden abgebrochen.
  return new Promise((resolve, reject) => {
    const ctrls = [];
    let idx = 0, running = 0, done = false, lastErr;
    const finish = (fn, v) => { if (done) return; done = true; ctrls.forEach(c => c.abort()); fn(v); };
    const launch = () => {
      if (done || idx >= tryModels.length) return;
      const model = tryModels[idx++];
      const ac = new AbortController(); ctrls.push(ac);
      const hard = setTimeout(() => ac.abort(), 60000);
      const hedge = setTimeout(launch, 12000);
      running++;
      callModel(model, body, ac.signal).then(out => {
        S.model = model; // hat geklappt → beim nächsten Mal zuerst nehmen
        finish(resolve, out);
      }, e => {
        clearTimeout(hedge);
        if (done) return;
        lastErr = e;
        if (e.status === 404 && model === S.model) S.model = '';
        if (e.fatal) return finish(reject, e);
        launch();
      }).finally(() => {
        clearTimeout(hard); running--;
        if (!done && !running && idx >= tryModels.length) finish(reject, lastErr || fail('Kein Gemini-Modell erreichbar.'));
      });
    };
    launch();
  });
}

async function callModel(model, body, signal) {
  let r, j;
  try {
    r = await fetch(`${API}/models/${model}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.key }, body, signal,
    });
    j = await r.json().catch(() => ({}));
  } catch (e) {
    if (e.name === 'AbortError') throw fail(geminiError(503, ''));
    throw fail('Keine Internetverbindung. Wird automatisch nachgeholt, sobald wieder Netz da ist.', true);
  }
  if (!r.ok) {
    const e = fail(geminiError(r.status, j.error?.message || r.statusText));
    e.status = r.status;
    e.fatal = !(r.status === 404 || r.status === 429 || r.status >= 500);
    throw e;
  }
  const cand = j.candidates?.[0];
  const text = (cand?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
  if (!text) throw fail(`Gemini hat keine Antwort geliefert (${cand?.finishReason || j.promptFeedback?.blockReason || 'unbekannt'}).`);
  try { return JSON.parse(text); } catch { throw fail('Die Antwort von Gemini war unlesbar.'); }
}

function geminiError(status, msg) {
  if (/API key|API_KEY/i.test(msg) || status === 401 || status === 403) return 'Der Gemini-Schlüssel funktioniert nicht. Bitte in den Einstellungen prüfen.';
  if (status === 429) return 'Das Gratis-Kontingent ist gerade aufgebraucht. Bitte später nochmal versuchen.';
  if (status >= 500) return 'Gemini ist gerade überlastet. Bitte später nochmal versuchen.';
  return 'Fehler von Gemini: ' + msg;
}

async function refreshModels(key) {
  let r;
  try { r = await fetch(`${API}/models?pageSize=1000`, { headers: { 'x-goog-api-key': key } }); }
  catch { throw fail('Keine Verbindung zu Google.', true); }
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw fail(geminiError(r.status, err.error?.message || r.statusText));
  }
  const j = await r.json();
  const ver = n => parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const names = (j.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace(/^models\//, ''))
    .filter(n => /flash/.test(n) && !/image|tts|live|audio|embed|exp/.test(n))
    .sort((a, b) => ver(b) - ver(a) || a.length - b.length);
  if (!names.length) throw fail('Bei diesem Schlüssel wurde kein passendes Gemini-Modell gefunden.');
  const stable = names.filter(n => /^gemini-\d+(\.\d+)?-flash$/.test(n));
  S.models = names;
  if (!names.includes(S.model)) S.model = stable[0] || (names.includes('gemini-flash-latest') ? 'gemini-flash-latest' : names[0]);
  return names;
}

function blobToBase64(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1] || '');
    fr.onerror = () => rej(fr.error);
    fr.readAsDataURL(blob);
  });
}

// Aufnahme → 16 kHz Mono-WAV: klein, verlustfrei und von Gemini sicher lesbar.
async function toWav16k(blob) {
  const AC = window.AudioContext || window.webkitAudioContext;
  const ac = new AC();
  let decoded;
  try {
    const buf = await blob.arrayBuffer();
    decoded = await new Promise((res, rej) => ac.decodeAudioData(buf, res, rej));
  } finally { ac.close?.(); }
  const rate = 16000;
  const len = Math.max(1, Math.ceil(decoded.duration * rate));
  const Off = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const off = new Off(1, len, rate);
  const src = off.createBufferSource();
  src.buffer = decoded;
  src.connect(off.destination);
  src.start();
  const out = await off.startRendering();
  const pcm = out.getChannelData(0);
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) { const a = Math.abs(pcm[i]); if (a > peak) peak = a; }
  const gain = peak > 0.01 && peak < 0.5 ? 0.9 / peak : 1; // leise Aufnahmen anheben
  const wav = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const w = (o, s) => { for (let i = 0; i < s.length; i++) wav.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); wav.setUint32(4, 36 + pcm.length * 2, true); w(8, 'WAVE');
  w(12, 'fmt '); wav.setUint32(16, 16, true); wav.setUint16(20, 1, true); wav.setUint16(22, 1, true);
  wav.setUint32(24, rate, true); wav.setUint32(28, rate * 2, true); wav.setUint16(32, 2, true); wav.setUint16(34, 16, true);
  w(36, 'data'); wav.setUint32(40, pcm.length * 2, true);
  for (let i = 0, o = 44; i < pcm.length; i++, o += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i] * gain));
    wav.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([wav.buffer], { type: 'audio/wav' });
}

// ---------- Einstellungen & Sicherung ----------
async function showSettings() {
  setHeader('Einstellungen', true);
  view.innerHTML = `
    <section class="section stack">
      <h2>Gemini-Schlüssel</h2>
      <p class="hint">Wird einmalig gebraucht, damit die App die Sprachnotizen auswerten kann. Gibt es kostenlos auf <b>aistudio.google.com</b> unter „Get API key“.</p>
      <input type="password" id="key" placeholder="AIza…" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" value="${esc(S.key)}">
      <button class="btn big primary" id="saveKey">Speichern und prüfen</button>
      <p id="keyMsg" class="hint"></p>
      <label id="modelWrap" hidden>Modell <select id="model"></select></label>
    </section>
    <section class="section stack">
      <h2>Sicherung</h2>
      <p class="hint">Die Notizen sind nur auf diesem Gerät gespeichert. Ab und zu eine Sicherung erstellen und in „Dateien“ (iCloud Drive) ablegen.</p>
      <button class="btn big" id="exp">Sicherung erstellen</button>
      <div id="expOut"></div>
      <button class="btn big" id="imp">Sicherung einspielen</button>
      <p id="impMsg" class="hint"></p>
      <p id="usage" class="hint"></p>
    </section>
    <p class="hint center">Fotonotiz · Version ${VERSION}</p>`;

  const fillModels = () => {
    const list = S.models;
    $('#modelWrap').hidden = !list.length;
    $('#model').innerHTML = list.map(m => `<option ${m === S.model ? 'selected' : ''}>${esc(m)}</option>`).join('');
  };
  fillModels();
  $('#model').addEventListener('change', e => { S.model = e.target.value; });

  $('#saveKey').addEventListener('click', async () => {
    const k = $('#key').value.trim();
    const msg = $('#keyMsg');
    if (!k) { S.key = ''; msg.textContent = 'Schlüssel entfernt.'; return; }
    msg.innerHTML = '<span class="spinner"></span>Prüfe …';
    try {
      await refreshModels(k);
      S.key = k;
      fillModels();
      msg.textContent = '✓ Schlüssel funktioniert.';
      processQueue();
    } catch (e) { msg.textContent = '✗ ' + e.message; }
  });

  $('#exp').addEventListener('click', exportBackup);
  $('#imp').addEventListener('click', () => $('#pickBackup').click());
  $('#pickBackup').onchange = async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    const msg = $('#impMsg');
    msg.innerHTML = '<span class="spinner"></span>Spiele ein …';
    try { msg.textContent = `✓ ${await importBackup(f)}`; } catch (err) { msg.textContent = '✗ ' + err.message; }
  };

  const est = await navigator.storage?.estimate?.().catch(() => null);
  if (est && $('#usage')) $('#usage').textContent = `Belegt: ${mb(est.usage || 0)} MB`;
}

async function exportBackup() {
  const btn = $('#exp'), out = $('#expOut');
  btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>Wird erstellt …';
  try {
    const notes = (await Notes.all()).sort((a, b) => a.created - b.created);
    if (!notes.length) { out.innerHTML = '<p class="hint">Noch keine Notizen vorhanden.</p>'; return; }
    const entries = [], meta = [], txt = [];
    for (const n of notes) {
      const m = { ...n, files: {} };
      const media = n.mediaType ? await Files.get(n.id + ':media') : null;
      const audio = n.hasAudio ? await Files.get(n.id + ':audio') : null;
      if (media) { m.files.media = `medien/${n.id}-${n.mediaType === 'video' ? 'video' : 'foto'}.${extOf(media.type)}`; entries.push({ name: m.files.media, blob: media }); }
      if (audio) { m.files.audio = `medien/${n.id}-sprache.${extOf(audio.type)}`; entries.push({ name: m.files.audio, blob: audio }); }
      meta.push(m);
      txt.push(`### ${titleOf(n)}\n${fmtDate(n.created)}\n${m.files.media ? 'Datei: ' + m.files.media + '\n' : ''}\n${n.summary}\n\nWörtlich:\n${n.transcript}\n`);
    }
    entries.unshift(
      { name: 'notizen.json', blob: new Blob([JSON.stringify({ app: 'fotonotiz', version: 1, exported: Date.now(), notes: meta })], { type: 'application/json' }) },
      { name: 'notizen.txt', blob: new Blob([txt.join('\n')], { type: 'text/plain' }) },
    );
    const zip = await makeZip(entries);
    const d = new Date();
    const name = `fotonotiz-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}.zip`;
    const file = new File([zip], name, { type: 'application/zip' });
    out.innerHTML = `<button class="btn big primary" id="expSave">📤 Sicherung speichern (${mb(file.size)} MB)</button>
      <p class="hint">Im nächsten Fenster „In Dateien sichern“ wählen.</p>`;
    $('#expSave').addEventListener('click', async () => {
      try {
        if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }); return; }
      } catch (e) { if (e.name === 'AbortError') return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file); a.download = name;
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    });
  } catch (e) {
    console.error(e);
    out.innerHTML = `<p class="hint">✗ ${esc(e.message)}</p>`;
  } finally {
    btn.disabled = false; btn.textContent = 'Sicherung erstellen';
  }
}

async function importBackup(file) {
  const zip = await readZip(file);
  if (!zip['notizen.json']) throw new Error('Das ist keine Sicherung dieser App.');
  const data = JSON.parse(await zip['notizen.json'].text());
  let added = 0, skipped = 0;
  for (const m of data.notes || []) {
    if (await Notes.get(m.id)) { skipped++; continue; }
    const { files = {}, ...n } = m;
    if (files.media && zip[files.media]) await Files.put(n.id + ':media', new Blob([zip[files.media]], { type: n.mediaMime }));
    if (files.audio && zip[files.audio]) await Files.put(n.id + ':audio', new Blob([zip[files.audio]], { type: n.audioMime }));
    if (n.status === 'wartet') n.error = '';
    await Notes.put(n);
    added++;
  }
  processQueue();
  return `${added} Notiz${added === 1 ? '' : 'en'} eingespielt${skipped ? `, ${skipped} waren schon vorhanden` : ''}.`;
}

// Minimaler ZIP-Schreiber/-Leser (unkomprimiert) – reicht für Fotos/Videos, die eh schon komprimiert sind.
const CRC_T = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
async function crcBlob(blob) {
  let c = 0xffffffff;
  for (let pos = 0; pos < blob.size; pos += 8 << 20) {
    const u = new Uint8Array(await blob.slice(pos, pos + (8 << 20)).arrayBuffer());
    for (let i = 0; i < u.length; i++) c = CRC_T[(c ^ u[i]) & 255] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}
async function makeZip(entries) {
  const enc = new TextEncoder(), now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [], central = [];
  let offset = 0, cdSize = 0;
  for (const e of entries) {
    const name = enc.encode(e.name), size = e.blob.size, crc = await crcBlob(e.blob);
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint16(10, time, true); h.setUint16(12, date, true); h.setUint32(14, crc, true);
    h.setUint32(18, size, true); h.setUint32(22, size, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
    parts.push(h.buffer, name, e.blob);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint16(10, 0, true); c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true);
    c.setUint32(20, size, true); c.setUint32(24, size, true); c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true);
    central.push(c.buffer, name);
    cdSize += 46 + name.length;
    offset += 30 + name.length + size;
  }
  if (offset > 0xffffffff) throw new Error('Sicherung ist zu groß (über 4 GB).');
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}
async function readZip(file) {
  const tailLen = Math.min(file.size, 65557);
  const tail = new DataView(await file.slice(file.size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Die Datei ist keine gültige Sicherung.');
  const count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  const cd = new DataView(await file.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const dec = new TextDecoder(), out = {};
  for (let k = 0, p = 0; k < count; k++) {
    if (cd.getUint32(p, true) !== 0x02014b50) throw new Error('Die Sicherung ist beschädigt.');
    const method = cd.getUint16(p + 10, true), size = cd.getUint32(p + 20, true);
    const nlen = cd.getUint16(p + 28, true), xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true);
    const lho = cd.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, p + 46, nlen));
    p += 46 + nlen + xlen + clen;
    if (method !== 0) throw new Error('Die Sicherung wurde verändert (neu gepackt) und kann nicht gelesen werden.');
    const lh = new DataView(await file.slice(lho, lho + 30).arrayBuffer());
    const start = lho + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    out[name] = file.slice(start, start + size);
  }
  return out;
}

// ---------- Start ----------
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  // Neue Version installiert → einmal neu laden (aber nie mitten in einer Aufnahme oder einem Entwurf).
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !draft && !isRecording()) location.reload();
  });
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
window.addEventListener('online', processQueue);
document.addEventListener('visibilitychange', () => { if (!document.hidden) processQueue(); });
route();
processQueue();
setTimeout(fixOldThumbs, 1500);
