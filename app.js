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
let settings = Object.assign({ clientId: '', ytKey: '', useSdk: false, defaultVideo: { type: 'fire' }, activeScene: null },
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
function startCanvas(kind) {
  if (animKind === kind && anim) return;
  stopCanvas(); animKind = kind; canvas.style.display = 'block';
  const draw = kind === 'snow' ? snowAnim() : fireAnim();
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
let currentVisualKey = '', objectUrl = null;
function visualKey(v) { return v ? v.type + ':' + (v.ref || '') : ''; }
function visualLabel(v) {
  if (!v) return 'None';
  return { fire: 'Fireplace (built in)', snow: 'Snowfall (built in)', file: 'Uploaded video: ' + (v.name || 'file'),
    url: 'Video link', youtube: 'YouTube loop' }[v.type] || v.type;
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
  if (v.type === 'fire' || v.type === 'snow') { startCanvas(v.type); return; }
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
  return sc?.songs?.[trackId]?.video || sc?.video || settings.defaultVideo || { type: 'fire' };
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
function pickVideo(current, title, allowNone) {
  return new Promise((resolve) => {
    const box = el(`<div id="vp" class="card" style="position:fixed;z-index:50;left:50%;top:50%;transform:translate(-50%,-50%)">
      <h2>${esc(title || 'Choose the video')}</h2>
      ${allowNone ? '<button class="vopt" data-t="none">Use the scene\'s video</button>' : ''}
      <button class="vopt" data-t="fire">🔥 Fireplace (built in)</button>
      <button class="vopt" data-t="snow">❄️ Snowfall (built in)</button>
      <h3>Your own video file</h3><input type="file" accept="video/*" id="vp-file">
      <p class="muted">Stays on this device. Short loops (under 500 MB) work best.</p>
      <h3>Video link (.mp4)</h3><input id="vp-url" placeholder="https://…/video.mp4">
      <h3>YouTube video (plays muted, on repeat)</h3><input id="vp-yt" placeholder="Paste a YouTube link, e.g. a 10-hour fireplace">
      <div class="actions"><button id="vp-cancel">Cancel</button><button id="vp-ok" class="primary">Use this</button></div></div>`);
    const shade = el('<div style="position:fixed;inset:0;z-index:49;background:#0008"></div>');
    document.body.append(shade, box);
    let choice = current ? { ...current } : null;
    const mark = () => box.querySelectorAll('.vopt').forEach((b) => b.classList.toggle('on',
      (choice === null && b.dataset.t === 'none') || (choice && b.dataset.t === choice.type)));
    if (current?.type === 'url') box.querySelector('#vp-url').value = current.ref;
    if (current?.type === 'youtube') box.querySelector('#vp-yt').value = 'https://youtu.be/' + current.ref;
    mark();
    box.querySelectorAll('.vopt').forEach((b) => b.onclick = () => { choice = b.dataset.t === 'none' ? null : { type: b.dataset.t }; mark(); });
    const done = (v) => { shade.remove(); box.remove(); resolve(v); };
    box.querySelector('#vp-cancel').onclick = () => done(undefined);
    box.querySelector('#vp-ok').onclick = async () => {
      const f = box.querySelector('#vp-file').files[0], u = box.querySelector('#vp-url').value.trim(), y = box.querySelector('#vp-yt').value.trim();
      if (f) { const key = 'v_' + uid(); box.querySelector('#vp-ok').textContent = 'Saving…';
        try { await idb.put(key, f); } catch { toast('Could not save that file (not enough space?)'); return; }
        return done({ type: 'file', ref: key, name: f.name }); }
      if (y) { const id = parseYouTube(y); if (!id) return toast('That doesn\'t look like a YouTube link'); return done({ type: 'youtube', ref: id }); }
      if (u) { if (!/^https?:\/\//.test(u)) return toast('Paste a full link starting with https://'); return done({ type: 'url', ref: u }); }
      done(choice);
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
  let sc = sceneFor(t.id, state.context);
  if (!sc) { toast('Make or play a scene first, then you can set videos per song'); return openPanel('scenes'); }
  const o = sc.songs?.[t.id] || {};
  const v = await pickVideo(o.video, `Video for "${t.name}" in ${sc.name}`, true);
  if (v === undefined) return;
  sc.songs = sc.songs || {}; sc.songs[t.id] = { ...(sc.songs[t.id] || {}), name: t.name, artist: t.artist, image: t.image, video: v || undefined };
  saveScenes(); currentVisualKey = ''; showVisual(visualFor(t.id, state.context)); toast('Saved for this song');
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
  const text = JSON.stringify({ scenes, defaultVideo: settings.defaultVideo });
  try { await navigator.clipboard.writeText(text); toast('Scenes copied. Open the page on your other device and tap Paste scenes.'); }
  catch { prompt('Copy this text:', text); }
};
$('#import').onclick = async () => {
  let text; try { text = await navigator.clipboard.readText(); } catch { text = prompt('Paste the scenes text here:'); }
  try { const j = JSON.parse(text); if (!Array.isArray(j.scenes)) throw 0;
    for (const s of j.scenes) { const i = scenes.findIndex((x) => x.id === s.id); if (i >= 0) scenes[i] = s; else scenes.push(s); }
    if (j.defaultVideo) settings.defaultVideo = j.defaultVideo; saveScenes(); saveSettings(); renderScenes(); toast(`Added ${j.scenes.length} scenes`);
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
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  showVisual(settings.defaultVideo);
  loadYT();   // get the YouTube player ready early so music videos start faster
  try { await handleRedirect(); } catch (e) { toast(e.message, 6000); }
  if (!settings.clientId || !store.get('token')) return showWelcome();
  startSdk();
  poll(); setInterval(poll, 3000);
  if (!scenes.length) openPanel('scenes');
})();
