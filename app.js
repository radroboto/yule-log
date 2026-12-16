/* Yule Log: a personal Spotify player with your own video backgrounds and a music-video mode.
   Everything (scenes, uploaded videos, tokens) is stored in this browser only. */
'use strict';

const $ = (s) => document.querySelector(s);
const REDIRECT_URI = location.origin + location.pathname;
const SCOPES = [
  'user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing',
  'playlist-read-private', 'playlist-read-collaborative', 'streaming', 'user-read-email', 'user-read-private',
].join(' ');
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ---------------- storage ---------------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('yl_' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { localStorage.setItem('yl_' + k, JSON.stringify(v)); },
  del(k) { localStorage.removeItem('yl_' + k); },
};
let scenes = store.get('scenes', []);
let settings = Object.assign({ clientId: '', ytKey: '', useSdk: false, defaultVideo: { type: 'fire' }, activeScene: null, library: [] },
  store.get('settings', {}));
const saveScenes = () => store.set('scenes', scenes);
const saveSettings = () => store.set('settings', settings);

// Uploaded video files live in IndexedDB (too big for localStorage).
const idb = (() => {
  let dbp;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('yulelog', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('videos');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => {
    const t = d.transaction('videos', mode); const req = fn(t.objectStore('videos'));
    t.oncomplete = () => res(req && req.result); t.onerror = () => rej(t.error); }); };
  return {
    put: (k, blob) => tx('readwrite', (s) => s.put(blob, k)),
    get: (k) => tx('readonly', (s) => s.get(k)),
  };
})();

/* ---------------- helpers ---------------- */
let toastTimer;
function toast(msg, ms = 3500) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10);
function parseYouTube(s) {
  if (!s) return null; s = s.trim();
  if (/^[\w-]{11}$/.test(s)) return s;
  const m = s.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([\w-]{11})/);
  return m ? m[1] : null;
}
function parsePlaylist(s) {
  const m = (s || '').match(/playlist[/:]([A-Za-z0-9]{10,})/);
  return m ? m[1] : null;
}
function el(html) { const d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstChild; }

/* ---------------- Spotify auth (PKCE, no server) ---------------- */
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function login() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  sessionStorage.setItem('yl_verifier', verifier);
  const p = new URLSearchParams({ client_id: settings.clientId, response_type: 'code', redirect_uri: REDIRECT_URI,
    code_challenge_method: 'S256', code_challenge: challenge, scope: SCOPES });
  location.href = 'https://accounts.spotify.com/authorize?' + p;
}
async function tokenRequest(body) {
  const r = await fetch('https://accounts.spotify.com/api/token', { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error_description || j.error || 'Spotify sign-in failed');
  const tok = { access: j.access_token, refresh: j.refresh_token || store.get('token', {}).refresh,
    expires: Date.now() + (j.expires_in - 60) * 1000 };
  store.set('token', tok); return tok;
}
async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  if (q.get('error')) { toast('Spotify sign-in was cancelled'); history.replaceState(null, '', REDIRECT_URI); return; }
  if (!q.get('code')) return;
  const verifier = sessionStorage.getItem('yl_verifier');
  history.replaceState(null, '', REDIRECT_URI);
  if (!verifier) return;
  await tokenRequest({ grant_type: 'authorization_code', code: q.get('code'), redirect_uri: REDIRECT_URI,
    client_id: settings.clientId, code_verifier: verifier });
}
let refreshing;
async function accessToken() {
  const t = store.get('token');
  if (!t) return null;
  if (Date.now() < t.expires) return t.access;
  refreshing = refreshing || tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: settings.clientId })
    .finally(() => { refreshing = null; });
  try { return (await refreshing).access; } catch { store.del('token'); return null; }
}
async function sp(path, opts = {}) {
  const tok = await accessToken();
  if (!tok) { showWelcome(); throw new Error('Not signed in'); }
  const r = await fetch('https://api.spotify.com/v1' + path, { ...opts,
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  if (r.status === 401) { const t = store.get('token'); if (t) { t.expires = 0; store.set('token', t); } throw new Error('Session expired, try again'); }
  if (r.status === 429) { throw new Error('Spotify says slow down, try again in a moment'); }
  if (r.status === 204 || r.status === 202) return null;
  const text = await r.text(); const j = text ? JSON.parse(text) : null;
  if (!r.ok) {
    const msg = j?.error?.message || ('Spotify error ' + r.status);
    if (j?.error?.reason === 'NO_ACTIVE_DEVICE' || /device/i.test(msg)) throw new Error('No speaker found. Open Spotify on a device, or pick one under Speaker.');
    if (/premium/i.test(msg)) throw new Error('Spotify Premium is needed to control playback.');
    throw new Error(msg);
  }
  return j;
}
const spPut = (path, body) => sp(path, { method: 'PUT', body: body ? JSON.stringify(body) : undefined });
const spPost = (path) => sp(path, { method: 'POST' });
const safe = (p) => p.catch((e) => toast(e.message));

/* ---------------- built-in animated backgrounds ---------------- */
const canvas = $('#canvas'), ctx = canvas.getContext('2d');
let anim = null, animKind = null;
function sizeCanvas() { const r = Math.min(devicePixelRatio || 1, 2); canvas.width = innerWidth * r; canvas.height = innerHeight * r; }
addEventListener('resize', sizeCanvas); sizeCanvas();

function fireAnim() {
  const parts = []; let last = performance.now();
  return (now) => {
    const W = canvas.width, H = canvas.height, s = Math.min(W, H) / 900, dt = Math.min(50, now - last) / 16.7; last = now;
    const g = ctx.createRadialGradient(W / 2, H * 0.8, 10, W / 2, H * 0.8, Math.max(W, H) * 0.8);
    const flick = 0.85 + Math.sin(now / 90) * 0.05 + Math.sin(now / 37) * 0.04;
    g.addColorStop(0, `rgba(90,35,10,${flick})`); g.addColorStop(0.45, '#1a0b05'); g.addColorStop(1, '#050202');
    ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    // hearth floor
    ctx.fillStyle = '#0d0604'; ctx.fillRect(0, H * 0.86, W, H * 0.14);
    const baseY = H * 0.8, cx = W / 2, spread = 260 * s;
    for (let i = 0; i < 9 * dt; i++) parts.push({ x: cx + (Math.random() - 0.5) * spread * 2 * (Math.random() * 0.6 + 0.4),
      y: baseY - 10 * s, vx: (Math.random() - 0.5) * 0.6 * s, vy: -(1.6 + Math.random() * 2.4) * s, life: 1, r: (28 + Math.random() * 40) * s,
      ember: Math.random() < 0.04 });
    ctx.globalCompositeOperation = 'lighter';
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      p.x += (p.vx + (cx - p.x) * 0.004 + Math.sin((p.y + now / 6) / 40) * 0.3 * s) * dt; p.y += p.vy * dt;
      p.life -= (p.ember ? 0.004 : 0.016) * dt;
      if (p.life <= 0) { parts.splice(i, 1); continue; }
      if (p.ember) { ctx.fillStyle = `rgba(255,170,60,${p.life})`; ctx.fillRect(p.x, p.y, 3 * s, 3 * s); p.vx += (Math.random() - 0.5) * 0.2 * s; continue; }
      const r = p.r * (0.4 + p.life * 0.6), a = p.life * 0.18;
      const pg = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
      const hue = 18 + p.life * 30;
      pg.addColorStop(0, `hsla(${hue + 15},100%,${55 + p.life * 25}%,${a * 1.4})`); pg.addColorStop(1, `hsla(${hue},100%,40%,0)`);
      ctx.fillStyle = pg; ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 7); ctx.fill();
    }
    // logs
    ctx.globalCompositeOperation = 'source-over';
    const log = (x, y, w, h, rot) => { ctx.save(); ctx.translate(x, y); ctx.rotate(rot);
      const lg = ctx.createLinearGradient(0, -h / 2, 0, h / 2); lg.addColorStop(0, '#3b2416'); lg.addColorStop(1, '#140a05');
      ctx.fillStyle = lg; ctx.beginPath(); ctx.roundRect(-w / 2, -h / 2, w, h, h / 2); ctx.fill();
      ctx.fillStyle = `rgba(255,${90 + Math.sin(now / 200 + x) * 30},20,0.35)`; ctx.fillRect(-w / 2 + h / 2, -h * 0.05, w - h, h * 0.12);
      ctx.restore(); };
    log(cx - 70 * s, baseY + 18 * s, 420 * s, 58 * s, 0.12); log(cx + 80 * s, baseY + 22 * s, 400 * s, 54 * s, -0.14);
    log(cx, baseY + 50 * s, 480 * s, 60 * s, 0.02);
  };
}
function snowAnim() {
  const flakes = Array.from({ length: 260 }, () => ({ x: Math.random(), y: Math.random(), z: Math.random() }));
  let last = performance.now();
  return (now) => {
    const W = canvas.width, H = canvas.height, dt = Math.min(50, now - last) / 16.7; last = now;
    const g = ctx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#06101f'); g.addColorStop(1, '#1b2c45');
    ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    // window glow + trees
    ctx.fillStyle = '#0a1424';
    for (let i = 0; i < 9; i++) { const x = (i / 8) * W, h = H * (0.25 + ((i * 37) % 10) / 40), w = h * 0.45;
      ctx.beginPath(); ctx.moveTo(x, H - h); ctx.lineTo(x - w / 2, H); ctx.lineTo(x + w / 2, H); ctx.fill(); }
    ctx.fillStyle = '#dfe8f5'; ctx.fillRect(0, H * 0.94, W, H * 0.06);
    for (const f of flakes) {
      f.y += (0.0006 + f.z * 0.0018) * dt; f.x += Math.sin(now / 1500 + f.z * 10) * 0.0004 * dt;
      if (f.y > 1) { f.y = -0.02; f.x = Math.random(); }
      ctx.fillStyle = `rgba(255,255,255,${0.35 + f.z * 0.6})`;
      ctx.beginPath(); ctx.arc(f.x * W, f.y * H, (1 + f.z * 3) * (W / 1400 + 0.5), 0, 7); ctx.fill();
    }
  };
}
// deterministic pseudo-random so static scenery doesn't jump between frames
const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
function glowDot(x, y, r, color, alpha) {
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  g.addColorStop(0, color.replace('A', alpha)); g.addColorStop(1, color.replace('A', 0));
  ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
}
function skyGradient(top, bottom) {
  const g = ctx.createLinearGradient(0, 0, 0, canvas.height); g.addColorStop(0, top); g.addColorStop(1, bottom);
  ctx.globalCompositeOperation = 'source-over'; ctx.fillStyle = g; ctx.fillRect(0, 0, canvas.width, canvas.height);
}
function drawStars(n, now, H) {
  for (let i = 0; i < n; i++) {
    const tw = 0.5 + 0.5 * Math.sin(now / (600 + rnd(i) * 900) + i);
    ctx.fillStyle = `rgba(255,255,255,${0.25 + tw * 0.6 * rnd(i + 5)})`;
    const r = (0.6 + rnd(i + 9) * 1.4) * (canvas.width / 1400 + 0.4);
    ctx.fillRect(rnd(i + 1) * canvas.width, rnd(i + 2) * H, r, r);
  }
}
function lightsAnim() {
  const COLORS = ['255,60,50', '60,220,90', '255,200,60', '70,140,255', '255,245,220', '255,90,200'];
  return (now) => {
    const W = canvas.width, H = canvas.height, s = Math.min(W, H) / 900;
    skyGradient('#07090f', '#140b10');
    const rows = 5;
    for (let r = 0; r < rows; r++) {
      const y0 = H * (0.12 + r * 0.19), sag = 70 * s, spans = 3, n = 34;
      ctx.strokeStyle = '#1d2a1d'; ctx.lineWidth = 3 * s; ctx.beginPath();
      for (let i = 0; i <= 120; i++) { const t = i / 120, x = t * W, y = y0 + Math.sin((t * spans) % 1 * Math.PI) * sag;
        i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); }
      ctx.stroke();
      ctx.globalCompositeOperation = 'lighter';
      for (let i = 0; i < n; i++) {
        const t = (i + 0.5) / n, x = t * W, y = y0 + Math.sin((t * spans) % 1 * Math.PI) * sag + 12 * s;
        const c = COLORS[(i + r * 2) % COLORS.length];
        const tw = 0.55 + 0.45 * Math.sin(now / (500 + rnd(i * 7 + r) * 1500) + i * 3 + r);
        glowDot(x, y, 46 * s, `rgba(${c},A)`, 0.35 * tw);
        glowDot(x, y, 10 * s, `rgba(${c},A)`, 0.95);
      }
      ctx.globalCompositeOperation = 'source-over';
    }
  };
}
function auroraAnim() {
  return (now) => {
    const W = canvas.width, H = canvas.height;
    skyGradient('#020812', '#0b1e2e'); drawStars(220, now, H * 0.7);
    ctx.globalCompositeOperation = 'lighter';
    const bands = [['60,255,160', 0.30, 0], ['90,200,255', 0.22, 2], ['180,90,255', 0.18, 4]];
    for (const [c, yb, ph] of bands) {
      for (let x = 0; x < W; x += 6) {
        const t = now / 9000;
        const y = H * yb + Math.sin(x / W * 5 + t * 3 + ph) * H * 0.06 + Math.sin(x / W * 13 - t * 5 + ph) * H * 0.02;
        const h = H * (0.18 + 0.1 * Math.sin(x / W * 7 + t * 4 + ph));
        const a = 0.11 + 0.08 * Math.sin(x / W * 9 + t * 6 + ph);
        const g = ctx.createLinearGradient(0, y, 0, y + h);
        g.addColorStop(0, `rgba(${c},0)`); g.addColorStop(0.7, `rgba(${c},${a})`); g.addColorStop(1, `rgba(${c},0)`);
        ctx.fillStyle = g; ctx.fillRect(x, y, 6, h);
      }
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#03070c'; ctx.beginPath(); ctx.moveTo(0, H);
    for (let i = 0; i <= 12; i++) ctx.lineTo(i / 12 * W, H * (0.72 + rnd(i) * 0.12));
    ctx.lineTo(W, H); ctx.fill();
    ctx.fillStyle = '#d7e3ee'; ctx.fillRect(0, H * 0.93, W, H * 0.07);
  };
}
function starsAnim() {
  let shoot = null;
  return (now) => {
    const W = canvas.width, H = canvas.height, s = Math.min(W, H) / 900;
    skyGradient('#03040c', '#162036'); drawStars(380, now, H * 0.8);
    glowDot(W * 0.8, H * 0.2, 160 * s, 'rgba(255,250,220,A)', 0.18);
    ctx.fillStyle = '#f4f0dc'; ctx.beginPath(); ctx.arc(W * 0.8, H * 0.2, 46 * s, 0, 7); ctx.fill();
    if (!shoot && Math.random() < 0.004) shoot = { x: Math.random() * W * 0.6, y: Math.random() * H * 0.3, t: 0 };
    if (shoot) { shoot.t += 1; const len = 160 * s, x = shoot.x + shoot.t * 14 * s, y = shoot.y + shoot.t * 6 * s;
      const g = ctx.createLinearGradient(x - len, y - len * 0.43, x, y); g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(1, 'rgba(255,255,255,0.9)');
      ctx.strokeStyle = g; ctx.lineWidth = 2 * s; ctx.beginPath(); ctx.moveTo(x - len, y - len * 0.43); ctx.lineTo(x, y); ctx.stroke();
      if (shoot.t > 40) shoot = null; }
    for (const [yb, col] of [[0.8, '#a9b8cc'], [0.88, '#cdd8e6']]) {
      ctx.fillStyle = col; ctx.beginPath(); ctx.moveTo(0, H);
      for (let x = 0; x <= W; x += 20) ctx.lineTo(x, H * yb + Math.sin(x / W * 6 + yb * 9) * H * 0.03);
      ctx.lineTo(W, H); ctx.fill();
    }
  };
}
function candlesAnim() {
  return (now) => {
    const W = canvas.width, H = canvas.height, s = Math.min(W, H) / 900;
    skyGradient('#060403', '#140b06');
    const cs = [[0.36, 260, 0], [0.5, 340, 1], [0.64, 220, 2]];
    ctx.globalCompositeOperation = 'lighter';
    for (const [xf, h, i] of cs) {
      const fl = 0.85 + 0.1 * Math.sin(now / 70 + i * 5) + 0.05 * Math.sin(now / 23 + i);
      glowDot(W * xf, H * 0.8 - h * s - 40 * s, 420 * s * fl, 'rgba(255,140,40,A)', 0.22);
    }
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = '#1b100a'; ctx.fillRect(0, H * 0.8, W, H * 0.2);
    for (const [xf, h, i] of cs) {
      const x = W * xf, top = H * 0.8 - h * s, w = 90 * s;
      const g = ctx.createLinearGradient(x - w / 2, 0, x + w / 2, 0);
      g.addColorStop(0, '#9c7a5a'); g.addColorStop(0.5, '#f1e2c8'); g.addColorStop(1, '#8a6a4c');
      ctx.fillStyle = g; ctx.fillRect(x - w / 2, top, w, h * s);
      ctx.fillStyle = '#222'; ctx.fillRect(x - 2 * s, top - 14 * s, 4 * s, 14 * s);
      const sway = Math.sin(now / 160 + i * 2) * 4 * s + Math.sin(now / 47 + i) * 1.5 * s, fh = (62 + Math.sin(now / 90 + i * 3) * 6) * s;
      ctx.globalCompositeOperation = 'lighter';
      for (const [k, c] of [[1, 'rgba(255,120,30,0.55)'], [0.7, 'rgba(255,200,80,0.8)'], [0.38, 'rgba(255,250,220,0.95)']]) {
        ctx.fillStyle = c; ctx.beginPath(); const fw = 15 * s * k, fy = top - 12 * s;
        ctx.moveTo(x + sway * 1.6, fy - fh * k); ctx.quadraticCurveTo(x + fw * 1.4, fy - fh * k * 0.3, x, fy);
        ctx.quadraticCurveTo(x - fw * 1.4, fy - fh * k * 0.3, x + sway * 1.6, fy - fh * k); ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-over';
    }
  };
}
function rainAnim() {
  const drops = Array.from({ length: 140 }, (_, i) => ({ x: Math.random(), y: Math.random(), v: 0.001 + Math.random() * 0.004, r: 0.5 + Math.random() }));
  return (now) => {
    const W = canvas.width, H = canvas.height, s = Math.min(W, H) / 900;
    skyGradient('#0a0c14', '#1a1420');
    ctx.globalCompositeOperation = 'lighter';
    const cols = ['255,170,80', '255,90,60', '120,170,255', '255,220,140', '90,230,150'];
    for (let i = 0; i < 60; i++) glowDot(rnd(i) * W, H * (0.3 + rnd(i + 3) * 0.6), (40 + rnd(i + 7) * 90) * s, `rgba(${cols[i % 5]},A)`,
      0.12 + 0.05 * Math.sin(now / 1500 + i));
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = 'rgba(20,24,34,0.35)'; ctx.fillRect(0, 0, W, H);
    for (const d of drops) {
      d.y += d.v * (1 + d.r); if (d.y > 1.05) { d.y = -0.05; d.x = Math.random(); }
      const x = d.x * W, y = d.y * H, r = 5 * s * d.r;
      ctx.fillStyle = 'rgba(200,215,235,0.10)'; ctx.fillRect(x - r * 0.3, y - 60 * s * d.r, r * 0.6, 60 * s * d.r);
      ctx.fillStyle = 'rgba(220,230,245,0.35)'; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill();
    }
    // window frame
    ctx.fillStyle = '#0b0807'; const f = 26 * s;
    ctx.fillRect(0, 0, W, f); ctx.fillRect(0, H - f, W, f); ctx.fillRect(0, 0, f, H); ctx.fillRect(W - f, 0, f, H);
    ctx.fillRect(W / 2 - f / 2, 0, f, H); ctx.fillRect(0, H / 2 - f / 2, W, f);
  };
}
function cabinAnim() {
  const flakes = Array.from({ length: 180 }, () => ({ x: Math.random(), y: Math.random(), z: Math.random() }));
  const smoke = [];
  return (now) => {
    const W = canvas.width, H = canvas.height, s = Math.min(W, H) / 900;
    skyGradient('#050a18', '#1e2a44'); drawStars(120, now, H * 0.5);
    ctx.fillStyle = '#0c1424';
    for (let i = 0; i < 14; i++) { const x = rnd(i) * W, h = H * (0.2 + rnd(i + 4) * 0.25), w = h * 0.42;
      if (Math.abs(x - W / 2) < 260 * s) continue;
      ctx.beginPath(); ctx.moveTo(x, H * 0.85 - h); ctx.lineTo(x - w / 2, H * 0.86); ctx.lineTo(x + w / 2, H * 0.86); ctx.fill(); }
    const cx = W / 2, by = H * 0.84, cw = 380 * s, ch = 190 * s;
    ctx.fillStyle = '#2a1a12'; ctx.fillRect(cx - cw / 2, by - ch, cw, ch);
    ctx.fillStyle = '#1a100b'; ctx.fillRect(cx + cw * 0.22, by - ch - 120 * s, 40 * s, 100 * s);
    ctx.fillStyle = '#e8eef6'; ctx.beginPath(); ctx.moveTo(cx - cw / 2 - 40 * s, by - ch + 6 * s); ctx.lineTo(cx, by - ch - 130 * s);
    ctx.lineTo(cx + cw / 2 + 40 * s, by - ch + 6 * s); ctx.fill();
    const fl = 0.85 + 0.1 * Math.sin(now / 110) + 0.05 * Math.sin(now / 37);
    for (const wx of [-0.27, 0.27]) {
      const x = cx + cw * wx, y = by - ch * 0.62;
      ctx.globalCompositeOperation = 'lighter'; glowDot(x, y, 150 * s, 'rgba(255,160,60,A)', 0.25 * fl); ctx.globalCompositeOperation = 'source-over';
      ctx.fillStyle = `rgb(${255 * fl | 0},${185 * fl | 0},90)`; ctx.fillRect(x - 36 * s, y - 30 * s, 72 * s, 60 * s);
      ctx.fillStyle = '#2a1a12'; ctx.fillRect(x - 2 * s, y - 30 * s, 4 * s, 60 * s); ctx.fillRect(x - 36 * s, y - 2 * s, 72 * s, 4 * s);
    }
    ctx.fillStyle = '#140c08'; ctx.fillRect(cx - 30 * s, by - 110 * s, 60 * s, 110 * s);
    if (Math.random() < 0.3) smoke.push({ x: cx + cw * 0.22 + 20 * s, y: by - ch - 125 * s, a: 0.25, r: 14 * s });
    for (let i = smoke.length - 1; i >= 0; i--) { const p = smoke[i]; p.y -= 1.1 * s; p.x += (0.5 + Math.sin(p.y / 40)) * s; p.r += 0.35 * s; p.a -= 0.0015;
      if (p.a <= 0) { smoke.splice(i, 1); continue; } glowDot(p.x, p.y, p.r, 'rgba(180,190,205,A)', p.a); }
    ctx.fillStyle = '#dfe8f5'; ctx.fillRect(0, H * 0.85, W, H * 0.15);
    for (const f of flakes) { f.y += 0.0006 + f.z * 0.0016; f.x += Math.sin(now / 1500 + f.z * 10) * 0.0003;
      if (f.y > 1) { f.y = -0.02; f.x = Math.random(); }
      ctx.fillStyle = `rgba(255,255,255,${0.35 + f.z * 0.6})`; ctx.beginPath(); ctx.arc(f.x * W, f.y * H, (1 + f.z * 2.5) * (W / 1400 + 0.5), 0, 7); ctx.fill(); }
  };
}
const ANIMS = {
  fire: { label: '🔥 Fireplace', make: fireAnim },
  candles: { label: '🕯️ Candlelight', make: candlesAnim },
  lights: { label: '✨ Christmas lights', make: lightsAnim },
  cabin: { label: '🏡 Snowy cabin', make: cabinAnim },
  snow: { label: '❄️ Snowfall', make: snowAnim },
  aurora: { label: '🌌 Northern lights', make: auroraAnim },
  stars: { label: '🌙 Starry night', make: starsAnim },
  rain: { label: '🌧️ Rain on the window', make: rainAnim },
};
// YouTube loops that everyone gets in "My videos". Add { name, ref: '<11-char id>' } entries here.
const SHARED_LIBRARY = [
  { name: 'Crackling fireplace (4K)', ref: 'iaQBQp5tgcw' },
  { name: 'Christmas on Trolly Lane', ref: 'vKfp-iRdp6o' },
  { name: 'Snoopy cozy winter (Apple TV)', ref: 'QF_HxpwthKY', studio: true },
  { name: 'Vintage 1940s Disney Christmas', ref: 'lPEaVkIbEf0' },
  { name: 'SpongeBob Christmas', ref: 'vzfRM-V0CJY' },
  // Official studio channels (like the Apple TV Snoopy one): these usually run without ads, not guaranteed.
  { name: 'The Muppets Yule Log', ref: 'dFUAkdwrOT4', studio: true },
  { name: 'Disneyland Grand Californian Yule Log', ref: 'IrUf7gQm_7s', studio: true },
  { name: 'A Pixar Fireplace', ref: 'ajrOSy4wAMQ', studio: true },
  { name: 'Freeform Christmas Yule Log', ref: '3RhdO1-k83g', studio: true },
  { name: 'A Toy Story Christmas', ref: '4rpQwzD2Xrc', studio: true },
  { name: 'Home Sweet Home Alone Yule Log', ref: 'eLajMRZxEXY', studio: true },
  { name: 'Frozen 2 Bruni fireside', ref: '1NIlVr_H68w', studio: true },
  { name: 'Beauty and the Beast fireside', ref: '91Zk2pHv2KA', studio: true },
  { name: 'Disney Holiday Log Jam', ref: 'h8RGeJILBt0', studio: true },
  // Ad-free: plain video files, not YouTube. Free licence (Mixkit) or public domain (Internet Archive).
  { name: 'Christmas fireplace', url: 'https://assets.mixkit.co/videos/2707/2707-720.mp4' },
  { name: 'Burning logs close-up', url: 'https://assets.mixkit.co/videos/25027/25027-720.mp4' },
  { name: 'Christmas tree lights', url: 'https://assets.mixkit.co/videos/44562/44562-720.mp4' },
  { name: 'Snow in a foggy forest', url: 'https://assets.mixkit.co/videos/35040/35040-720.mp4' },
  { name: 'Vintage Christmas cartoons, 1930s-40s (51 min)', url: 'https://archive.org/download/CHRISTMASCARTOONSANDASSORTEDOTHERS1930s1940s/CHRISTMAS_STORIES_FROM_THE_30s_AND_40s_mpeg2video_mpeg2video_512kb.mp4' },
  { name: 'Santa and the Fairy Snow Queen (1949)', url: 'https://archive.org/download/2357_Santa_and_the_Fairy_Snow_Queen_07_25_41_00/2357_Santa_and_the_Fairy_Snow_Queen_07_25_41_00.mp4' },
  { name: 'Rudolph the Red-Nosed Reindeer (1948)', url: 'https://archive.org/download/RudolphTheRed-nosedReindeer1948/RudolphTheRed-nosedReindeer1948_512kb.mp4' },
  { name: 'Christmas Comes But Once a Year (1936)', url: 'https://archive.org/download/Christmas_Comes_But_Once_A_Year_1936/Christmas_Comes_But_Once_A_Year_1936_512kb.mp4' },
];
function startCanvas(kind) {
  if (animKind === kind && anim) return;
  stopCanvas(); animKind = kind; canvas.style.display = 'block';
  const draw = (ANIMS[kind] || ANIMS.fire).make();
  const loop = (t) => { draw(t); anim = requestAnimationFrame(loop); };
  anim = requestAnimationFrame(loop);
}
function stopCanvas() { if (anim) cancelAnimationFrame(anim); anim = null; animKind = null; canvas.style.display = 'none'; }

/* ---------------- YouTube player (loops and music videos) ---------------- */
let yt = null, ytReady = null, ytMode = null;
function loadYT() {
  if (ytReady) return ytReady;
  ytReady = new Promise((res) => {
    window.onYouTubeIframeAPIReady = () => {
      yt = new YT.Player('yt', { width: '100%', height: '100%',
        playerVars: { playsinline: 1, controls: 0, rel: 0, modestbranding: 1, iv_load_policy: 3, disablekb: 1 },
        events: { onReady: () => res(yt), onStateChange: onYTState, onError: onYTError } });
    };
    const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api'; document.head.appendChild(s);
  });
  return ytReady;
}
function onYTState(e) {
  if (e.data === YT.PlayerState.ENDED) {
    if (ytMode === 'ambient') { yt.seekTo(0); yt.playVideo(); }
    else if (ytMode === 'mv') mvNext();
  }
}
function onYTError() {
  if (ytMode === 'mv') { toast('That music video can\'t play here, skipping'); setTimeout(mvNext, 1500); }
  else if (ytMode === 'ambient') { toast('That YouTube video can\'t be embedded, using the fireplace'); ytMode = null; showVisual({ type: 'fire' }, true); }
}

/* ---------------- background visuals ---------------- */
const videoEl = $('#video');
videoEl.onerror = () => { if (videoEl.style.display === 'block') { toast('That video couldn\'t load, using the fireplace'); currentVisualKey = ''; showVisual({ type: 'fire' }); } };
let currentVisualKey = '', objectUrl = null;
function visualKey(v) { return v ? v.type + ':' + (v.ref || '') : ''; }
function visualLabel(v) {
  if (!v) return 'None';
  if (ANIMS[v.type]) return ANIMS[v.type].label + ' (built in)';
  if (v.title) return v.title;
  return { file: 'Uploaded video: ' + (v.name || 'file'), url: 'Video link', youtube: 'YouTube loop' }[v.type] || v.type;
}
async function showVisual(v, force) {
  v = v || { type: 'fire' };
  if (mvOn) return; // music video mode owns the screen
  const key = visualKey(v);
  if (!force && key === currentVisualKey) return;
  currentVisualKey = key;
  videoEl.pause(); videoEl.style.display = 'none';
  $('#yt-wrap').style.display = 'none'; $('#yt-wrap').classList.remove('ambient');
  if (ytMode === 'ambient' && yt) yt.stopVideo();
  ytMode = null;
  if (ANIMS[v.type]) { startCanvas(v.type); return; }
  stopCanvas();
  if (v.type === 'file' || v.type === 'url') {
    let src = v.ref;
    if (v.type === 'file') {
      const blob = await idb.get(v.ref).catch(() => null);
      if (!blob) { toast('That video was uploaded on another device. Using the fireplace here.'); currentVisualKey = ''; return showVisual({ type: 'fire' }); }
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      src = objectUrl = URL.createObjectURL(blob);
    }
    videoEl.src = src; videoEl.style.display = 'block';
    videoEl.play().catch(() => {});
    return;
  }
  if (v.type === 'youtube') {
    await loadYT(); ytMode = 'ambient';
    $('#yt-wrap').style.display = 'block'; $('#yt-wrap').classList.add('ambient');
    yt.mute(); yt.loadVideoById({ videoId: v.ref });
  }
}

/* ---------------- playback state ---------------- */
let state = { trackId: null, track: null, playing: false, context: null, device: null };
function sceneById(id) { return scenes.find((s) => s.id === id); }
function sceneFor(trackId, contextUri) {
  const act = sceneById(settings.activeScene);
  const matches = (s) => (s.playlist && contextUri === 'spotify:playlist:' + s.playlist.id) || (s.tracks || []).some((t) => t.id === trackId);
  if (act && matches(act)) return act;
  return scenes.find(matches) || act || null;
}
function visualFor(trackId, contextUri) {
  const sc = sceneFor(trackId, contextUri);
  if (!sc) return settings.songVideos?.[trackId] || settings.defaultVideo || { type: 'fire' };
  return sc.songs?.[trackId]?.video || sc.video || settings.defaultVideo || { type: 'fire' };
}
function renderNowPlaying(t) {
  $('#np-title').textContent = t ? t.name : 'Nothing playing';
  $('#np-artist').textContent = t ? t.artists.map((a) => a.name).join(', ') : 'Pick a scene to start';
  $('#np-art').src = t?.album?.images?.[1]?.url || t?.album?.images?.[0]?.url || '';
}
async function poll() {
  if (mvOn) return;
  try {
    const p = await sp('/me/player?additional_types=track');
    state.playing = !!p?.is_playing; state.device = p?.device || null; state.context = p?.context?.uri || null;
    const t = p?.item || null;
    $('#btn-play').innerHTML = state.playing ? '&#10074;&#10074;' : '&#9654;';
    $('#btn-device').textContent = state.device ? '🔊 ' + state.device.name : 'Speaker';
    if ((t?.id || null) !== state.trackId) {
      state.trackId = t?.id || null; state.track = t; renderNowPlaying(t);
      showVisual(visualFor(state.trackId, state.context));
    }
  } catch (e) { if (!/signed in/.test(e.message)) console.warn(e); }
}

/* ---------------- music video mode ---------------- */
let mvOn = false, mvQueue = [], mvIndex = 0;
async function ytSearch(track) {
  const cacheKey = 'yt_' + track.id; const cached = store.get(cacheKey);
  if (cached) return cached;
  if (!settings.ytKey) return null;
  const q = `${track.artists[0].name} ${track.name} official music video`;
  const r = await fetch('https://www.googleapis.com/youtube/v3/search?' + new URLSearchParams({ part: 'snippet', type: 'video',
    videoEmbeddable: 'true', maxResults: '1', q, key: settings.ytKey }));
  const j = await r.json();
  if (!r.ok) { toast('YouTube search failed: ' + (j.error?.message || r.status)); return null; }
  const id = j.items?.[0]?.id?.videoId || null;
  if (id) store.set(cacheKey, id);
  return id;
}
async function mvVideoFor(track) {
  for (const s of scenes) { const o = s.songs?.[track.id]?.yt; if (o) return o; }
  return ytSearch(track);
}
async function buildMvQueue() {
  const sc = sceneFor(state.trackId, state.context);
  let tracks = [];
  if (sc?.playlist) {
    let url = `/playlists/${sc.playlist.id}/items?limit=50&additional_types=track`;
    while (url && tracks.length < 300) {
      const j = await sp(url); tracks.push(...j.items.map((i) => i.item || i.track).filter((t) => t && t.id));
      url = j.next ? j.next.replace('https://api.spotify.com/v1', '') : null;
    }
  } else if (sc?.tracks?.length) {
    tracks = sc.tracks.map((t) => ({ id: t.id, uri: t.uri, name: t.name, artists: [{ name: t.artist }], album: { images: t.image ? [{ url: t.image }] : [] } }));
  }
  if (!tracks.length) {
    const q = await sp('/me/player/queue').catch(() => null);
    tracks = [q?.currently_playing, ...(q?.queue || [])].filter((t) => t && t.id);
  }
  let start = tracks.findIndex((t) => t.id === state.trackId);
  if (start < 0 && state.track) { tracks.unshift(state.track); start = 0; }
  return { tracks, start: Math.max(0, start) };
}
async function mvPlay(i) {
  if (!mvOn) return;
  if (i >= mvQueue.length) { toast('End of the list'); return setMv(false); }
  mvIndex = Math.max(0, i);
  const t = mvQueue[mvIndex]; renderNowPlaying(t);
  const id = await mvVideoFor(t);
  if (!mvOn) return;
  if (!id) {
    toast(settings.ytKey ? `No music video found for "${t.name}", skipping` : `No YouTube link saved for "${t.name}". Add a YouTube key in Settings or a link per song.`, 4000);
    return setTimeout(() => mvOn && mvIndex === i && mvPlay(i + 1), 2500);
  }
  await loadYT(); ytMode = 'mv'; $('#yt-wrap').classList.remove('ambient');
  yt.unMute(); yt.setVolume(100); yt.loadVideoById({ videoId: id });
  // iPad can block sound that didn't start from a tap; tell the person how to start it.
  setTimeout(() => { if (mvOn && mvIndex === i && yt.getPlayerState() !== YT.PlayerState.PLAYING) { wake(); toast('Tap ▶ to start the video'); } }, 2500);
}
const mvNext = () => mvPlay(mvIndex + 1);
async function setMv(on) {
  if (on === mvOn) return;
  if (on) {
    if (!state.track) { toast('Start some music first, then turn on music videos'); return; }
    mvOn = true; document.body.classList.add('mv');
    $('#btn-mv').textContent = 'Music videos: on'; $('#btn-mv').classList.add('on');
    stopCanvas(); videoEl.pause(); videoEl.style.display = 'none'; $('#yt-wrap').style.display = 'block';
    await loadYT();   // create the player inside the tap so iPad allows sound
    safe(spPut('/me/player/pause'));
    try { const q = await buildMvQueue(); mvQueue = q.tracks; await mvPlay(q.start); }
    catch (e) { toast(e.message); setMv(false); }
  } else {
    mvOn = false; document.body.classList.remove('mv');
    $('#btn-mv').textContent = 'Music videos: off'; $('#btn-mv').classList.remove('on');
    if (yt && ytMode === 'mv') yt.stopVideo();
    ytMode = null; $('#yt-wrap').style.display = '';
    const t = mvQueue[mvIndex];
    if (t?.uri) safe(spPut('/me/player/play', { uris: [t.uri] }));   // carry on in Spotify from the same song
    state.trackId = null; currentVisualKey = ''; setTimeout(poll, 800);
  }
}

/* ---------------- controls ---------------- */
$('#btn-play').onclick = () => {
  if (mvOn) { if (yt) yt.getPlayerState() === 1 ? yt.pauseVideo() : yt.playVideo(); return; }
  safe(spPut(state.playing ? '/me/player/pause' : '/me/player/play').then(() => setTimeout(poll, 400)));
};
$('#btn-next').onclick = () => mvOn ? mvNext() : safe(spPost('/me/player/next').then(() => setTimeout(poll, 500)));
$('#btn-prev').onclick = () => mvOn ? mvPlay(mvIndex - 1) : safe(spPost('/me/player/previous').then(() => setTimeout(poll, 500)));
$('#btn-mv').onclick = () => setMv(!mvOn);
$('#btn-full').onclick = () => {
  const d = document.documentElement;
  if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
  else (d.requestFullscreen || d.webkitRequestFullscreen)?.call(d);
};
$('#btn-scenes').onclick = () => openPanel('scenes');
$('#btn-device').onclick = pickDevice;
$('#btn-songvideo').onclick = songVideoDialog;
// Ads: YouTube may show an ad before a video. This lets taps through to YouTube for 20 seconds so its Skip button works.
let interactTimer;
function setInteract(on) {
  document.body.classList.toggle('interact', on); clearTimeout(interactTimer);
  if (on) { toast('Tap Skip Ad on the video (usually bottom right).', 5000); interactTimer = setTimeout(() => setInteract(false), 45000); }
  else wake();
}
$('#btn-ad').onclick = () => setInteract(true);
$('#ad-done').onclick = () => setInteract(false);
setInterval(() => document.body.classList.toggle('yt', !!ytMode), 1000);
// Simple mode: keep whatever Spotify is playing, just change the video.
$('#btn-video').onclick = async () => {
  const v = await pickVideo(settings.activeScene ? null : settings.defaultVideo, 'What should play on screen?');
  if (!v) return;
  settings.defaultVideo = v; settings.activeScene = null; saveSettings(); renderScenes();
  currentVisualKey = ''; showVisual(visualFor(state.trackId, state.context), true);
};

// hide controls after a few seconds of no input
let idleTimer;
function wake() { document.body.classList.remove('idle'); clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if ($('#panel').classList.contains('hidden') && $('#modal').classList.contains('hidden')) document.body.classList.add('idle'); }, 4000); }
['mousemove', 'touchstart', 'keydown', 'click'].forEach((e) => addEventListener(e, wake, { passive: true }));
wake();

// keep the screen awake
let wakeLock = null;
async function keepAwake() { try { if ('wakeLock' in navigator && document.visibilityState === 'visible') wakeLock = await navigator.wakeLock.request('screen'); } catch {} }
document.addEventListener('visibilitychange', keepAwake); addEventListener('click', keepAwake, { once: true });

/* ---------------- speakers / in-browser playback ---------------- */
let sdkDeviceId = null;
function startSdk() {
  if (IS_IOS || !settings.useSdk || window.Spotify) return;
  window.onSpotifyWebPlaybackSDKReady = () => {
    const player = new Spotify.Player({ name: 'Yule Log (this browser)', volume: 0.8,
      getOAuthToken: (cb) => accessToken().then(cb) });
    player.addListener('ready', ({ device_id }) => { sdkDeviceId = device_id; toast('This browser is ready as a speaker'); });
    player.addListener('initialization_error', ({ message }) => toast('Browser playback: ' + message));
    player.addListener('account_error', () => toast('Browser playback needs Spotify Premium'));
    player.connect();
    document.addEventListener('click', () => player.activateElement?.(), { once: true });
  };
  const s = document.createElement('script'); s.src = 'https://sdk.scdn.co/spotify-player.js'; document.head.appendChild(s);
}
async function pickDevice() {
  let d; try { d = await sp('/me/player/devices'); } catch (e) { return toast(e.message); }
  const list = d.devices || [];
  openModal(`<h2>Where should the music play?</h2>
    ${list.length ? '' : '<p class="muted">No speakers found. Open the Spotify app on your iPad, phone, Mac or speaker, then tap Refresh.</p>'}
    ${list.map((x) => `<button class="vopt ${x.is_active ? 'on' : ''}" data-id="${esc(x.id)}">${esc(x.name)} <span class="muted">· ${esc(x.type)}</span></button>`).join('')}
    <div class="actions"><button id="dev-refresh">Refresh</button><button id="dev-close">Close</button></div>`);
  $('#dev-refresh').onclick = pickDevice; $('#dev-close').onclick = closeModal;
  document.querySelectorAll('#modal-card .vopt').forEach((b) => b.onclick = async () => {
    closeModal(); await safe(spPut('/me/player', { device_ids: [b.dataset.id], play: true })); setTimeout(poll, 800);
  });
}
async function bestDevice() {
  const d = await sp('/me/player/devices');
  const list = d.devices || [];
  return list.find((x) => x.is_active)?.id || (sdkDeviceId && list.find((x) => x.id === sdkDeviceId)?.id) || list[0]?.id || sdkDeviceId || null;
}

/* ---------------- scenes ---------------- */
async function playScene(sc) {
  settings.activeScene = sc.id; saveSettings(); renderScenes();
  if (mvOn) await setMv(false);
  try {
    const dev = await bestDevice();
    if (!dev) return toast('No speaker found. Open the Spotify app on a device first (or turn on browser playback on the Mac).', 6000);
    const body = sc.playlist ? { context_uri: 'spotify:playlist:' + sc.playlist.id } : { uris: (sc.tracks || []).map((t) => t.uri) };
    if (!sc.playlist && !body.uris.length) return toast('This scene has no songs yet');
    await spPut('/me/player/play?device_id=' + encodeURIComponent(dev), body);
    if (sc.shuffle != null) safe(spPut(`/me/player/shuffle?state=${!!sc.shuffle}&device_id=${encodeURIComponent(dev)}`));
    closePanel(); state.trackId = null; currentVisualKey = '';
    showVisual(sc.video || settings.defaultVideo); setTimeout(poll, 900);
  } catch (e) { toast(e.message, 6000); }
}
function renderScenes() {
  const list = $('#scene-list'); list.innerHTML = '';
  if (!scenes.length) list.innerHTML = '<p class="muted">No scenes yet. A scene is your music (a playlist or hand-picked songs) plus the video that plays with it.</p>';
  for (const sc of scenes) {
    const n = sc.playlist ? 'Playlist: ' + sc.playlist.name : `${(sc.tracks || []).length} songs`;
    const overrides = Object.values(sc.songs || {}).filter((o) => o.video || o.yt).length;
    const card = el(`<div class="scene ${settings.activeScene === sc.id ? 'active' : ''}">
      <h4>${esc(sc.name)}</h4><div class="muted">${esc(n)} · ${esc(visualLabel(sc.video))}${overrides ? ` · ${overrides} song videos` : ''}</div>
      <div class="btns"><button class="primary">▶ Play</button><button>Edit</button></div></div>`);
    const [play, edit] = card.querySelectorAll('button');
    play.onclick = () => playScene(sc); edit.onclick = () => editScene(sc);
    list.appendChild(card);
  }
}
function openPanel(tab) { $('#panel').classList.remove('hidden'); switchTab(tab); renderScenes(); }
function closePanel() { $('#panel').classList.add('hidden'); }
function switchTab(tab) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
  $('#tab-scenes').classList.toggle('hidden', tab !== 'scenes'); $('#tab-settings').classList.toggle('hidden', tab !== 'settings');
  if (tab === 'settings') renderSettings();
}
document.querySelectorAll('.tab').forEach((t) => t.onclick = () => switchTab(t.dataset.tab));
$('#panel-close').onclick = closePanel;
$('#new-scene').onclick = () => editScene(null);

function openModal(html) { $('#modal-card').innerHTML = html; $('#modal').classList.remove('hidden'); }
function closeModal() { $('#modal').classList.add('hidden'); $('#modal-card').innerHTML = ''; }

// Video picker: resolves to a visual object, or undefined if cancelled. allowNone adds "Use the scene's video".
function libraryItems() {
  const rank = (x) => x.url ? 0 : x.studio ? 1 : 2;
  const shared = [...SHARED_LIBRARY].sort((a, b) => rank(a) - rank(b)).map((x) => x.url
    ? { name: '✓ No ads · ' + x.name, video: { type: 'url', ref: x.url, title: x.name }, shared: true }
    : { name: (x.studio ? '🎬 Studio · ' : '') + x.name, video: { type: 'youtube', ref: x.ref, title: x.name }, shared: true });
  return [...shared, ...(settings.library || [])];
}
function pickVideo(current, title, allowNone) {
  return new Promise((resolve) => {
    let choice = current ? { ...current } : null;
    const box = el(`<div id="vp" class="card" style="position:fixed;z-index:50;left:50%;top:50%;transform:translate(-50%,-50%);width:min(720px,96vw)">
      <h2>${esc(title || 'Choose the video')}</h2>
      ${allowNone ? '<button class="vopt" data-none="1">No special video for this song (use the main one)</button>' : ''}
      <h3>Built in</h3><div class="tiles" id="vp-built"></div>
      <h3>My videos</h3><div class="tiles" id="vp-lib"></div>
      <h3>Add a new video</h3>
      <input id="vp-yt" placeholder="Paste a YouTube link (plays muted, on repeat)">
      <input id="vp-url" placeholder="…or a video link ending in .mp4">
      <input type="file" accept="video/*" id="vp-file">
      <p class="muted">A video file stays on this device only. Short loops work best.</p>
      <input id="vp-name" placeholder="Name it, e.g. Cozy fireplace (saved to My videos)">
      <div class="actions"><button id="vp-cancel">Cancel</button><button id="vp-ok" class="primary">Use this</button></div></div>`);
    const shade = el('<div style="position:fixed;inset:0;z-index:49;background:#0008"></div>');
    document.body.append(shade, box);
    const tile = (label, v, thumb, removable) => {
      const b = el(`<button class="tile" data-k="${esc(visualKey(v))}">${thumb ? `<img src="${esc(thumb)}" alt="">` : ''}<span>${esc(label)}</span>${removable ? '<i title="Remove">✕</i>' : ''}</button>`);
      b.onclick = (e) => {
        if (e.target.tagName === 'I') { settings.library = settings.library.filter((x) => visualKey(x.video) !== visualKey(v)); saveSettings(); renderTiles(); return; }
        choice = v; mark();
      };
      return b;
    };
    const renderTiles = () => {
      const built = box.querySelector('#vp-built'), lib = box.querySelector('#vp-lib');
      built.innerHTML = ''; lib.innerHTML = '';
      for (const [k, a] of Object.entries(ANIMS)) built.appendChild(tile(a.label, { type: k }));
      const items = libraryItems();
      if (!items.length) lib.innerHTML = '<p class="muted">Nothing saved yet. Add a video below and give it a name.</p>';
      for (const it of items) lib.appendChild(tile(it.name, it.video, it.video.type === 'youtube' ? `https://i.ytimg.com/vi/${it.video.ref}/mqdefault.jpg` : '', !it.shared));
      mark();
    };
    const mark = () => {
      box.querySelectorAll('.tile').forEach((b) => b.classList.toggle('on', !!choice && b.dataset.k === visualKey(choice)));
      const n = box.querySelector('[data-none]'); if (n) n.classList.toggle('on', choice === null);
    };
    const none = box.querySelector('[data-none]'); if (none) none.onclick = () => { choice = null; mark(); };
    renderTiles();
    const done = (v) => { shade.remove(); box.remove(); resolve(v); };
    box.querySelector('#vp-cancel').onclick = () => done(undefined);
    box.querySelector('#vp-ok').onclick = async () => {
      const f = box.querySelector('#vp-file').files[0], u = box.querySelector('#vp-url').value.trim(), y = box.querySelector('#vp-yt').value.trim();
      const name = box.querySelector('#vp-name').value.trim();
      let v = null;
      if (f) { const key = 'v_' + uid(); box.querySelector('#vp-ok').textContent = 'Saving…';
        try { await idb.put(key, f); } catch { toast('Could not save that file (not enough space?)'); return; }
        v = { type: 'file', ref: key, name: f.name }; }
      else if (y) { const id = parseYouTube(y); if (!id) return toast('That doesn\'t look like a YouTube link'); v = { type: 'youtube', ref: id }; }
      else if (u) { if (!/^https?:\/\//.test(u)) return toast('Paste a full link starting with https://'); v = { type: 'url', ref: u }; }
      if (!v) return done(choice);
      v.title = name || (v.type === 'file' ? f.name : v.type === 'youtube' ? 'YouTube video' : 'Video link');
      settings.library = settings.library || [];
      if (!settings.library.some((x) => visualKey(x.video) === visualKey(v))) { settings.library.push({ name: v.title, video: v }); saveSettings(); }
      done(v);
    };
  });
}

function trackRow(t, right) {
  return `<div class="track">${t.image ? `<img src="${esc(t.image)}" alt="">` : ''}<div class="meta"><div>${esc(t.name)}</div><div class="sub">${esc(t.artist)}</div></div>${right || ''}</div>`;
}
const slimTrack = (t) => ({ id: t.id, uri: t.uri, name: t.name, artist: t.artists.map((a) => a.name).join(', '),
  image: t.album?.images?.[2]?.url || t.album?.images?.[0]?.url || '' });

async function editScene(orig) {
  const sc = orig ? JSON.parse(JSON.stringify(orig)) : { id: uid(), name: '', playlist: null, tracks: [], video: { type: 'fire' }, songs: {}, shuffle: null };
  let mode = sc.playlist ? 'playlist' : (sc.tracks.length ? 'songs' : 'playlist');
  let myPlaylists = null;

  const render = () => {
    openModal(`<h2>${orig ? 'Edit scene' : 'New scene'}</h2>
      <input id="se-name" placeholder="Scene name, e.g. Christmas Eve fireplace" value="${esc(sc.name)}">
      <h3>Music</h3>
      <div class="seg"><button data-m="playlist" class="${mode === 'playlist' ? 'on' : ''}">A Spotify playlist</button>
        <button data-m="songs" class="${mode === 'songs' ? 'on' : ''}">Pick songs</button></div>
      <div id="se-music"></div>
      <h3>Video for this scene</h3>
      <button id="se-video" class="wide" style="text-align:left">${esc(visualLabel(sc.video))}</button>
      <label class="row"><input type="checkbox" id="se-shuffle" ${sc.shuffle ? 'checked' : ''}> Shuffle</label>
      <h3>Song-by-song videos</h3>
      <p class="muted">Give any song its own background, or its own music video link. While a song is playing you can also tap "Video for this song".</p>
      <div id="se-songs"></div>
      <div class="actions">${orig ? '<button id="se-del" class="danger" style="margin-right:auto">Delete</button>' : ''}
        <button id="se-cancel">Cancel</button><button id="se-save" class="primary">Save</button></div>`);
    $('#se-name').oninput = (e) => sc.name = e.target.value;
    document.querySelectorAll('.seg button').forEach((b) => b.onclick = () => { mode = b.dataset.m; render(); });
    $('#se-video').onclick = async () => { const v = await pickVideo(sc.video, 'Video for this scene'); if (v !== undefined && v) { sc.video = v; render(); } };
    $('#se-shuffle').onchange = (e) => sc.shuffle = e.target.checked;
    $('#se-cancel').onclick = closeModal;
    if (orig) $('#se-del').onclick = () => { if (confirm('Delete this scene?')) { scenes = scenes.filter((s) => s.id !== sc.id); saveScenes(); closeModal(); renderScenes(); } };
    $('#se-save').onclick = () => {
      if (!sc.name.trim()) return toast('Give the scene a name');
      if (mode === 'playlist') sc.tracks = []; else sc.playlist = null;
      if (mode === 'playlist' && !sc.playlist) return toast('Choose a playlist');
      if (mode === 'songs' && !sc.tracks.length) return toast('Add at least one song');
      const i = scenes.findIndex((s) => s.id === sc.id); if (i >= 0) scenes[i] = sc; else scenes.push(sc);
      saveScenes(); closeModal(); renderScenes(); toast('Scene saved');
    };
    renderMusic(); renderSongs();
  };

  const renderMusic = async () => {
    const box = $('#se-music');
    if (mode === 'playlist') {
      box.innerHTML = `${sc.playlist ? `<p>Chosen: <b>${esc(sc.playlist.name)}</b></p>` : ''}
        <select id="se-pl"><option value="">Loading your playlists…</option></select>
        <input id="se-pllink" placeholder="…or paste a Spotify playlist link">`;
      $('#se-pllink').onchange = async (e) => {
        const id = parsePlaylist(e.target.value); if (!id) return toast('That doesn\'t look like a playlist link');
        try { const p = await sp(`/playlists/${id}?fields=id,name`); sc.playlist = { id: p.id, name: p.name }; render(); } catch (err) { toast(err.message); }
      };
      try {
        if (!myPlaylists) { myPlaylists = []; let url = '/me/playlists?limit=50';
          while (url && myPlaylists.length < 200) { const j = await sp(url); myPlaylists.push(...j.items.filter(Boolean)); url = j.next ? j.next.replace('https://api.spotify.com/v1', '') : null; } }
        const sel = $('#se-pl'); if (!sel) return;
        sel.innerHTML = '<option value="">Choose one of your playlists</option>' + myPlaylists.map((p) =>
          `<option value="${esc(p.id)}" ${sc.playlist?.id === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
        sel.onchange = () => { const p = myPlaylists.find((x) => x.id === sel.value); sc.playlist = p ? { id: p.id, name: p.name } : null; render(); };
      } catch (e) { const sel = $('#se-pl'); if (sel) sel.innerHTML = `<option>${esc(e.message)}</option>`; }
    } else {
      box.innerHTML = `<input id="se-q" placeholder="Search for a song and press Enter"><div id="se-results"></div>`;
      $('#se-q').onkeydown = async (e) => {
        if (e.key !== 'Enter') return;
        try {
          const j = await sp('/search?' + new URLSearchParams({ q: e.target.value, type: 'track', limit: '10' }));
          const res = $('#se-results'); res.innerHTML = '';
          for (const t of j.tracks.items) {
            const s = slimTrack(t);
            const row = el(trackRow(s, '<button class="small">Add</button>'));
            row.querySelector('button').onclick = () => { if (!sc.tracks.some((x) => x.id === s.id)) sc.tracks.push(s); renderSongs(); toast('Added ' + s.name, 1500); };
            res.appendChild(row);
          }
        } catch (err) { toast(err.message); }
      };
    }
  };

  const renderSongs = async () => {
    const box = $('#se-songs'); if (!box) return;
    let list = sc.tracks;
    if (mode === 'playlist') {
      list = Object.entries(sc.songs).map(([id, o]) => ({ id, name: o.name || id, artist: o.artist || '', image: o.image || '' }));
      if (!list.length) { box.innerHTML = '<p class="muted">None yet.</p>'; return; }
    }
    box.innerHTML = '';
    list.forEach((t, i) => {
      const o = sc.songs[t.id] || {};
      const tags = [o.video ? '🎞 ' + visualLabel(o.video) : '', o.yt ? '▶ music video set' : ''].filter(Boolean).join(' · ');
      const row = el(trackRow({ ...t, artist: t.artist + (tags ? ' · ' + tags : '') },
        `<button class="small">Video</button><button class="small">MV link</button>${mode === 'songs' ? '<button class="small danger">✕</button>' : ''}`));
      const [bv, bm, bx] = row.querySelectorAll('button');
      const ensure = () => (sc.songs[t.id] = sc.songs[t.id] || { name: t.name, artist: t.artist, image: t.image });
      bv.onclick = async () => { const v = await pickVideo(o.video, 'Video for ' + t.name, true); if (v === undefined) return;
        ensure().video = v || undefined; renderSongs(); };
      bm.onclick = () => { const s = prompt('YouTube link for the music video of "' + t.name + '" (leave empty to remove)', o.yt ? 'https://youtu.be/' + o.yt : '');
        if (s === null) return; const id = s.trim() ? parseYouTube(s) : null; if (s.trim() && !id) return toast('That doesn\'t look like a YouTube link');
        ensure().yt = id || undefined; renderSongs(); };
      if (bx) bx.onclick = () => { sc.tracks.splice(i, 1); renderSongs(); };
      box.appendChild(row);
    });
  };
  render();
}

async function songVideoDialog() {
  if (!state.track) return toast('Play a song first');
  const t = slimTrack(state.track);
  const sc = sceneFor(t.id, state.context);
  if (!sc) {   // no scene: remember it for this song everywhere
    const v = await pickVideo(settings.songVideos?.[t.id], `Video for "${t.name}"`, true);
    if (v === undefined) return;
    settings.songVideos = settings.songVideos || {};
    if (v) settings.songVideos[t.id] = v; else delete settings.songVideos[t.id];
    saveSettings();
  } else {
    const o = sc.songs?.[t.id] || {};
    const v = await pickVideo(o.video, `Video for "${t.name}" in ${sc.name}`, true);
    if (v === undefined) return;
    sc.songs = sc.songs || {}; sc.songs[t.id] = { ...(sc.songs[t.id] || {}), name: t.name, artist: t.artist, image: t.image, video: v || undefined };
    saveScenes();
  } currentVisualKey = ''; showVisual(visualFor(t.id, state.context)); toast('Saved for this song');
}

/* ---------------- settings ---------------- */
function renderSettings() {
  $('#redirect-uri').textContent = REDIRECT_URI;
  $('#opt-client').value = settings.clientId; $('#opt-ytkey').value = settings.ytKey;
  $('#opt-sdk').checked = settings.useSdk; $('#sdk-row').classList.toggle('hidden', IS_IOS);
  $('#pick-default').textContent = visualLabel(settings.defaultVideo);
  sp('/me').then((m) => $('#acct-line').textContent = `Signed in as ${m.display_name || m.id} (${m.product === 'premium' ? 'Premium' : 'not Premium: playback control needs Premium'})`)
    .catch(() => $('#acct-line').textContent = 'Not signed in');
}
$('#opt-client').onchange = (e) => { settings.clientId = e.target.value.trim(); saveSettings(); };
$('#opt-ytkey').onchange = (e) => { settings.ytKey = e.target.value.trim(); saveSettings(); toast('Saved'); };
$('#opt-sdk').onchange = (e) => { settings.useSdk = e.target.checked; saveSettings(); if (settings.useSdk) startSdk(); else toast('Reload the page to turn browser playback off'); };
$('#pick-default').onclick = async () => { const v = await pickVideo(settings.defaultVideo, 'Default background'); if (v) { settings.defaultVideo = v; saveSettings(); renderSettings(); currentVisualKey = ''; showVisual(visualFor(state.trackId, state.context)); } };
$('#logout').onclick = () => { store.del('token'); location.reload(); };
$('#export').onclick = async () => {
  const text = JSON.stringify({ scenes, defaultVideo: settings.defaultVideo, library: (settings.library || []).filter((x) => x.video.type !== 'file') });
  try { await navigator.clipboard.writeText(text); toast('Scenes copied. Open the page on your other device and tap Paste scenes.'); }
  catch { prompt('Copy this text:', text); }
};
$('#import').onclick = async () => {
  let text; try { text = await navigator.clipboard.readText(); } catch { text = prompt('Paste the scenes text here:'); }
  try { const j = JSON.parse(text); if (!Array.isArray(j.scenes)) throw 0;
    for (const s of j.scenes) { const i = scenes.findIndex((x) => x.id === s.id); if (i >= 0) scenes[i] = s; else scenes.push(s); }
    if (j.defaultVideo) settings.defaultVideo = j.defaultVideo;
    for (const it of j.library || []) if (!settings.library.some((x) => visualKey(x.video) === visualKey(it.video))) settings.library.push(it); saveScenes(); saveSettings(); renderScenes(); toast(`Added ${j.scenes.length} scenes`);
  } catch { toast('That text isn\'t a scenes copy'); }
};

/* ---------------- first run ---------------- */
function showWelcome() {
  $('#welcome').classList.remove('hidden');
  $('#welcome-redirect').textContent = REDIRECT_URI;
  const hasId = !!settings.clientId;
  $('#welcome-setup').classList.toggle('hidden', hasId); $('#welcome-login').classList.toggle('hidden', !hasId);
}
$('#welcome-save').onclick = () => { const v = $('#welcome-client').value.trim(); if (!/^[0-9a-f]{32}$/i.test(v)) return toast('A Client ID is 32 letters and numbers'); settings.clientId = v; saveSettings(); login(); };
$('#welcome-go').onclick = login;
$('#welcome-change').onclick = () => { $('#welcome-setup').classList.remove('hidden'); $('#welcome-login').classList.add('hidden'); $('#welcome-client').value = settings.clientId; };

/* ---------------- start ---------------- */
(async function init() {
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
  // when a new version takes over, reload once so it shows straight away
  let reloaded = !navigator.serviceWorker?.controller;   // first visit: nothing old to replace
  navigator.serviceWorker?.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
  showVisual(settings.defaultVideo);
  loadYT();   // get the YouTube player ready early so music videos start faster
  try { await handleRedirect(); } catch (e) { toast(e.message, 6000); }
  if (!settings.clientId || !store.get('token')) return showWelcome();
  startSdk();
  poll(); setInterval(poll, 3000);
})();
