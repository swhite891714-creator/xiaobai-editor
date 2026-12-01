// 小白剪輯 · AI 短影音工作室（多軌版 v3）
// 全部在瀏覽器裡執行：每個片段各自一個 <video>/<audio>，由主時鐘同步，畫到 canvas 上；
// 匯出用 MediaRecorder，AI 字幕用 Whisper（whisper-worker.js），精華與節拍用自己寫的音訊分析。
// v3：文字軌與文字動畫、關鍵影格、變速、調色與風格濾鏡、配樂自動避讓、剪接點淡化、匯出前檢查、專案檔。

// ================= 小工具 =================
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const uid = () => Math.random().toString(36).slice(2, 9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const fmt = t => { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = t - m * 60; return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`; };
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FONT = '"PingFang TC","Noto Sans TC","Microsoft JhengHei",sans-serif';
const ease = p => p * p * (3 - 2 * p);
const easeOut = p => 1 - Math.pow(1 - p, 3);
const easeBack = p => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2); };

function toast(msg, type = 'info', ms = 3800) {
  const d = document.createElement('div');
  d.className = 'toast ' + type; d.textContent = msg;
  $('#toasts').appendChild(d);
  setTimeout(() => d.remove(), ms);
}
// 危險動作：按第一次變紅色，3 秒內再按一次才執行
function armed(btn, action, label = '再按一次確認') {
  if (btn.dataset.armed) {
    clearTimeout(btn._t); delete btn.dataset.armed; btn.textContent = btn.dataset.orig; btn.classList.remove('armed');
    action();
  } else {
    btn.dataset.armed = 1; btn.dataset.orig = btn.textContent; btn.textContent = label; btn.classList.add('armed');
    btn._t = setTimeout(() => { delete btn.dataset.armed; btn.textContent = btn.dataset.orig; btn.classList.remove('armed'); }, 3000);
  }
}
// 線上版（claude.ai 頁面）不能直接下載，要透過平台的 downloads 功能
const ONLINE = !!window.__ONLINE_ARTIFACT;
// 公開的兩個版本（claude.ai、GitHub 網頁版）不提供 AI 語音辨識字幕，只有自己電腦上的版本保留
const PUBLIC = ONLINE || /github\.io$/.test(location.hostname);
// 兩個版本共用同一份程式；每次更新都改這個版本號，兩邊畫面右上會顯示，方便確認是不是同一版
const APP_VERSION = 'v3.6 · 2026-12-01';
async function download(blob, name) {
  if (ONLINE) {
    const dl = window.claude?.use ? await window.claude.use('downloads') : null;
    if (!dl) { toast('這個檢視畫面不能存檔，請用電腦瀏覽器打開這個頁面', 'err', 7000); return false; }
    try { await dl.save({ filename: name, data: blob }); return true; }
    catch (e) {
      if (e?.code === 'declined') toast('已取消存檔', 'warn');
      else if (e?.code === 'rate_limited') toast('存檔視窗已經開著，請先處理那個視窗', 'warn');
      else toast('存檔失敗：' + (e?.message || e?.code || e), 'err', 7000);
      return false;
    }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return true;
}

// ================= 狀態 =================
// 軌道：主影片軌（片段自動接在一起，可加轉場）、疊加影片軌（子母畫面）、文字軌、音訊軌
const DEFAULT_SET = {
  ratio: '9:16', fit: 'blur', origVol: 1, monitor: true,
  title: { text: '', sub: '', dur: 3, color: '#ffd23f' }, watermark: '',
  sub: { size: 44, color: '#ffffff', box: true, pos: 0.8, style: 'box', hl: '#ffd23f' },
  duck: { on: true, level: 0.35 },
};
const newTracks = () => [{ id: 'v1', kind: 'video', main: true, name: '主影片' }, { id: 'a1', kind: 'audio', name: '音訊 1' }];
const S = { media: [], tracks: newTracks(), clips: [], subs: [], set: structuredClone(DEFAULT_SET) };
const PCM = new Map(); // mediaId -> Float32Array(16kHz 單聲道)
const TEXTBOX = new Map(); // clipId -> 文字在畫面上的範圍（拖曳用）
let sel = null, dirty = false, pps = 40; // sel = {type:'clip'|'trans', id}
const multi = new Set(); // 一次選多段（Shift／⌘ 點選、框選、全選）
const selIds = () => { const s = new Set(multi); if (sel?.type === 'clip') s.add(sel.id); return s; };
const media = id => S.media.find(m => m.id === id);
const track = id => S.tracks.find(t => t.id === id);
const mainTrack = () => S.tracks.find(t => t.main);
const selectedClip = () => sel?.type === 'clip' ? S.clips.find(c => c.id === sel.id) : null;
const spd = c => c.speed || 1;
const clen = c => (c.out - c.in) / spd(c); // 片段在時間軸上的長度（已算變速）
const mdur = c => c.mediaId ? (media(c.mediaId)?.duration ?? Infinity) : Infinity;

// ---- 復原／重做 ----
const undoStack = [], redoStack = [];
const snap = () => JSON.stringify({ tracks: S.tracks, clips: S.clips, subs: S.subs, set: S.set });
function pushUndo() { undoStack.push(snap()); if (undoStack.length > 150) undoStack.shift(); redoStack.length = 0; }
function restoreSnap(str) {
  const o = JSON.parse(str);
  S.tracks = o.tracks; S.clips = o.clips; S.subs = o.subs; S.set = o.set;
  if (sel?.type === 'clip' && !selectedClip()) sel = null;
  for (const id of [...multi]) if (!S.clips.some(c => c.id === id)) multi.delete(id);
  if (sel?.type === 'trans' && !S.clips.find(c => c.id === sel.id)) sel = null;
  T = clamp(T, 0, total()); changed(); syncMedia(false);
}
function undo() { if (!undoStack.length) return toast('沒有可以復原的動作', 'warn'); stop(); redoStack.push(snap()); restoreSnap(undoStack.pop()); toast('已復原上一步'); }
function redo() { if (!redoStack.length) return toast('沒有可以重做的動作', 'warn'); stop(); undoStack.push(snap()); restoreSnap(redoStack.pop()); toast('已重做'); }
function mut(fn) { pushUndo(); fn(); changed(); }
let lastSoft = 0;
function soft(fn) { const n = Date.now(); if (n - lastSoft > 900) pushUndo(); lastSoft = n; fn(); dirty = true; syncMedia(false); draw(); saveSoon(); }
function changed() { dirty = true; renderAll(); saveSoon(); }

// ================= 版面計算 =================
function layout() {
  const items = [], main = mainTrack(); let prev = null;
  for (const c of S.clips) {
    if (c.trackId !== main.id) continue;
    const len = clen(c);
    let td = 0;
    if (prev && c.trans && c.trans.type !== 'none') td = Math.max(0, Math.min(c.trans.dur, len / 2, (prev.end - prev.start) / 2));
    const start = prev ? prev.end - td : 0;
    const it = { c, tr: main, start, end: start + len, td, tdOut: 0, main: true, idx: prev ? prev.idx + 1 : 0 };
    if (prev) prev.tdOut = td;
    items.push(it); prev = it;
  }
  for (const c of S.clips) {
    if (c.trackId === main.id) continue;
    const tr = track(c.trackId); if (!tr) continue;
    const s = c.start || 0;
    items.push({ c, tr, start: s, end: s + clen(c), td: 0, tdOut: 0, main: false });
  }
  return items;
}
// 影片總長以畫面為準：配樂超過影片結尾的部分不算（匯出時會被切掉）
const total = () => { const its = layout(), v = its.filter(i => i.tr.kind !== 'audio'); return (v.length ? v : its).reduce((a, it) => Math.max(a, it.end), 0); };
const mainEnd = () => layout().filter(i => i.main).reduce((a, it) => Math.max(a, it.end), 0);
function addTrack(kind) {
  const n = S.tracks.filter(t => t.kind === kind && !t.main).length + 1;
  const tr = { id: uid(), kind, name: kind === 'video' ? `疊加 ${n}` : kind === 'text' ? `文字 ${n}` : `音訊 ${n}` };
  S.tracks.push(tr); return tr;
}
function freeTrackOf(kind, s, e) {
  for (const tr of S.tracks.filter(t => t.kind === kind && !t.main)) {
    const busy = S.clips.some(c => c.trackId === tr.id && (c.start || 0) < e - 1e-6 && (c.start || 0) + clen(c) > s + 1e-6);
    if (!busy) return tr;
  }
  return addTrack(kind);
}
function placeFree(c) {
  const len = clen(c);
  for (let k = 0; k < 60; k++) {
    const hit = S.clips.find(o => o !== c && o.trackId === c.trackId && c.start < (o.start || 0) + clen(o) - 1e-6 && c.start + len > (o.start || 0) + 1e-6);
    if (!hit) return;
    c.start = (hit.start || 0) + clen(hit);
  }
}

// ================= 關鍵影格 =================
const DEF = { cx: 0.5, cy: 0.5, zoom: 1, px: 0.7, py: 0.27, ps: 0.45, opacity: 1, x: 0.5, y: 0.4, scale: 1 };
function kfKeys(c, tr) {
  if (tr.kind === 'text') return ['x', 'y', 'scale', 'opacity'];
  if (tr.main) return ['cx', 'cy', 'zoom'];
  if (tr.kind === 'video') return (c.mode || 'pip') === 'pip' ? ['px', 'py', 'ps', 'opacity'] : ['opacity'];
  return [];
}
// 某個屬性在片段第 tl 秒的值（有關鍵影格就內插）
function pv(c, key, tl) {
  const base = c[key] ?? DEF[key];
  const ks = c.kf ? c.kf.filter(k => k[key] != null) : null;
  if (!ks || !ks.length) return base;
  if (tl <= ks[0].t) return ks[0][key];
  const last = ks[ks.length - 1]; if (tl >= last.t) return last[key];
  for (let i = 0; i < ks.length - 1; i++) {
    if (tl < ks[i + 1].t) { const p = (tl - ks[i].t) / (ks[i + 1].t - ks[i].t || 1); return ks[i][key] + (ks[i + 1][key] - ks[i][key]) * ease(p); }
  }
  return base;
}
function setKf(c, keys, tl, vals) {
  tl = clamp(tl, 0, clen(c));
  c.kf = c.kf || [];
  let k = c.kf.find(x => Math.abs(x.t - tl) < 0.04);
  if (!k) { k = { t: +tl.toFixed(3) }; for (const key of keys) k[key] = pv(c, key, tl); c.kf.push(k); }
  Object.assign(k, vals);
  c.kf.sort((a, b) => a.t - b.t);
}
const clipLocal = c => { const it = layout().find(i => i.c === c); return it ? clamp(T - it.start, 0, it.end - it.start) : 0; };

// ================= 調色與風格濾鏡 =================
const LOOKS = {
  none: { n: '原色' }, product: { n: '商品亮白', b: 0.1, c: 0.08, s: 0.05, temp: -0.05 },
  warm: { n: '溫暖木質', b: 0.03, c: 0.05, s: 0.1, temp: 0.35 }, fresh: { n: '清爽', b: 0.06, c: 0.02, s: 0.12, temp: -0.2 },
  vivid: { n: '鮮豔', c: 0.15, s: 0.35 }, soft: { n: '柔和', b: 0.06, c: -0.12, s: -0.05 },
  film: { n: '復古底片', c: -0.05, s: -0.2, sepia: 0.35, vig: 0.35 }, stage: { n: '舞台燈光', b: -0.03, c: 0.18, s: 0.15, temp: 0.15, vig: 0.45 },
  mono: { n: '黑白', c: 0.12, gray: 1, vig: 0.2 },
};
function gradeOf(c) {
  const g = c.grade || {}, L = LOOKS[g.look || 'none'] || {};
  return { b: (L.b || 0) + (g.b || 0), c: (L.c || 0) + (g.c || 0), s: (L.s || 0) + (g.s || 0), temp: (L.temp || 0) + (g.temp || 0), vig: Math.max(L.vig || 0, g.vig || 0), sepia: L.sepia || 0, gray: L.gray || 0 };
}
function filterStr(G) {
  let f = '';
  if (G.b) f += `brightness(${(1 + G.b).toFixed(3)}) `;
  if (G.c) f += `contrast(${(1 + G.c).toFixed(3)}) `;
  if (G.s) f += `saturate(${Math.max(0, 1 + G.s).toFixed(3)}) `;
  if (G.sepia) f += `sepia(${G.sepia}) `;
  if (G.gray) f += `grayscale(${G.gray}) `;
  return f.trim();
}
// 色溫和暗角：畫在指定範圍上
function gradeOverlay(g, G, x, y, w, h) {
  if (G.temp) {
    g.save(); g.globalCompositeOperation = 'soft-light';
    g.fillStyle = G.temp > 0 ? `rgba(255,140,40,${Math.min(0.9, G.temp * 0.7)})` : `rgba(40,120,255,${Math.min(0.9, -G.temp * 0.7)})`;
    g.fillRect(x, y, w, h); g.restore();
  }
  if (G.vig) {
    const cx = x + w / 2, cy = y + h / 2, r = Math.hypot(w, h) / 2;
    const gr = g.createRadialGradient(cx, cy, r * 0.45, cx, cy, r);
    gr.addColorStop(0, 'rgba(0,0,0,0)'); gr.addColorStop(1, `rgba(0,0,0,${G.vig})`);
    g.save(); g.fillStyle = gr; g.fillRect(x, y, w, h); g.restore();
  }
}

// ================= 文字樣式 =================
const TEXT_STYLES = {
  plain: { n: '白字黑框', color: '#ffffff', stroke: '#000000', weight: 900 },
  label: { n: '黃底標籤', color: '#111111', bg: '#ffd23f', weight: 900 },
  price: { n: '紅底價格', color: '#ffffff', bg: '#e5484d', weight: 900 },
  dark: { n: '黑底白字', color: '#ffffff', bg: 'rgba(0,0,0,.66)', weight: 700 },
  neon: { n: '霓虹光', color: '#ffffff', glow: '#22c3a6', weight: 800 },
  outline: { n: '彩色描邊', color: '#ffd23f', stroke: '#6a2bd9', weight: 900 },
};
const TEXT_PRESETS = [
  { n: '一般文字', text: '輸入文字', style: 'plain', y: 0.5, size: 56 },
  { n: '價格標籤', text: '特價 $6,980', style: 'price', y: 0.7, size: 60 },
  { n: '重點標籤', text: '全單板面板', style: 'label', y: 0.62, size: 52 },
  { n: '規格說明', text: '尺寸 41 吋\n雲杉面板', style: 'dark', y: 0.66, size: 40, anim: { in: 'slideUp', out: 'fade' } },
  { n: '霓虹標題', text: '新品到貨', style: 'neon', y: 0.3, size: 70 },
  { n: '彩色大字', text: '超好聽！', style: 'outline', y: 0.45, size: 80 },
];
const ANIM_IN = [['none', '無'], ['fade', '淡入'], ['pop', '彈出'], ['slideUp', '往上滑入'], ['slideLeft', '從右滑入'], ['type', '打字機']];
const ANIM_OUT = [['none', '無'], ['fade', '淡出'], ['pop', '縮小消失'], ['slideDown', '往下滑出']];

// ================= 音訊路由 =================
// 片段 → 人聲匯流（影片原聲、分離人聲）或 配樂匯流（會被避讓）→ 音量標準化 → 限幅器 → 喇叭／錄影
let AC = null, master, monitor, recDest, voiceBus, musicBus, duckGain, normGain, limiter, analyser, abuf;
function ensureAC() {
  if (AC) return;
  AC = new AudioContext();
  voiceBus = AC.createGain(); musicBus = AC.createGain(); duckGain = AC.createGain(); normGain = AC.createGain();
  limiter = AC.createDynamicsCompressor();
  limiter.threshold.value = -4; limiter.knee.value = 0; limiter.ratio.value = 20; limiter.attack.value = 0.001; limiter.release.value = 0.15;
  master = AC.createGain(); monitor = AC.createGain(); recDest = AC.createMediaStreamDestination();
  analyser = AC.createAnalyser(); analyser.fftSize = 1024; abuf = new Float32Array(analyser.fftSize);
  voiceBus.connect(normGain); voiceBus.connect(analyser);
  musicBus.connect(duckGain); duckGain.connect(normGain);
  normGain.connect(limiter); limiter.connect(master);
  master.connect(monitor); monitor.connect(AC.destination); master.connect(recDest);
  for (const p of POOL.values()) hookPool(p);
}
function hookPool(p) {
  if (!AC || p.node) return;
  p.node = AC.createMediaElementSource(p.el); p.gain = AC.createGain(); p.gain.gain.value = 0;
  p.node.connect(p.gain); p.bus = null;
}
function routePool(p, duck) {
  if (!p.gain || p.bus === duck) return;
  try { p.gain.disconnect(); } catch (e) {}
  p.gain.connect(duck ? musicBus : voiceBus); p.bus = duck;
}
const isDuck = it => it.tr.kind === 'audio' && it.c.duck !== false;
function setG(p, v) {
  if (!p.gain) return;
  if (playing) p.gain.gain.setTargetAtTime(v, AC.currentTime, 0.012); // 平滑變化，避免爆音
  else { p.gain.gain.cancelScheduledValues(0); p.gain.gain.value = v; }
}
let duckOn = false;
function updateDuck() {
  if (!AC) return;
  let target = 1;
  if (S.set.duck?.on) {
    analyser.getFloatTimeDomainData(abuf);
    let s = 0; for (let i = 0; i < abuf.length; i++) s += abuf[i] * abuf[i];
    const rms = Math.sqrt(s / abuf.length);
    if (rms > 0.02) duckOn = true; else if (rms < 0.01) duckOn = false;
    if (duckOn) target = S.set.duck.level;
  }
  duckGain.gain.setTargetAtTime(target, AC.currentTime, target < 1 ? 0.08 : 0.35);
}

// ================= 播放元件池 =================
const POOL = new Map();
function poolFor(c, tr) {
  const kind = tr.kind === 'audio' ? 'audio' : 'video';
  let p = POOL.get(c.id);
  if (p && (p.kind !== kind || p.mediaId !== c.mediaId)) { releaseEl(c.id); p = null; }
  if (!p) {
    const m = media(c.mediaId);
    const el = document.createElement(kind);
    el.preload = 'auto'; el.playsInline = true; el.src = m.url;
    const cid = c.id;
    const refresh = () => { if (playing) return; draw(); const sc = selectedClip(); if (sc && sc.id === cid && $('#looks')) renderLookPreviews(sc); };
    el.addEventListener('seeked', refresh);
    el.addEventListener('loadeddata', refresh);
    $('#hidden').appendChild(el);
    p = { el, kind, mediaId: c.mediaId, used: 0 };
    POOL.set(c.id, p); hookPool(p);
  }
  p.used = performance.now();
  return p;
}
function releaseEl(key) {
  const p = POOL.get(key); if (!p) return;
  p.el.pause();
  try { p.gain?.disconnect(); p.node?.disconnect(); } catch (e) {}
  p.el.removeAttribute('src'); p.el.load(); p.el.remove();
  POOL.delete(key);
}
const CUTFADE = 0.03; // 每個剪接點 30 毫秒淡入淡出，切換時不會「啪」一聲
function gainFor(it) {
  if (it.tr.muted) return 0;
  let g = it.c.vol ?? 1; if (it.main) g *= S.set.origVol;
  const fi = Math.max(it.main ? it.td : (it.c.fadeIn || 0), CUTFADE), fo = Math.max(it.main ? it.tdOut : (it.c.fadeOut || 0), CUTFADE);
  g *= clamp((T - it.start) / fi, 0, 1) * clamp((it.end - T) / fo, 0, 1);
  return g;
}
function syncMedia(isPlaying) {
  const keep = new Set();
  for (const it of layout()) {
    if (it.tr.kind === 'text' || !it.c.mediaId) continue;
    const active = T >= it.start && T < it.end;
    const near = !active && T >= it.start - 1.5 && T < it.start;
    if (!active && !near) continue;
    keep.add(it.c.id);
    const p = poolFor(it.c, it.tr), el = p.el, sp = spd(it.c);
    if (el.playbackRate !== sp) { el.playbackRate = sp; el.preservesPitch = it.c.pitch !== false; }
    routePool(p, isDuck(it));
    if (active) {
      const local = it.c.in + (T - it.start) * sp;
      if (isPlaying) {
        if (el.paused) { if (Math.abs(el.currentTime - local) > 0.05) el.currentTime = local; el.play().catch(() => {}); }
        else if (Math.abs(el.currentTime - local) > 0.3 * Math.max(1, sp)) el.currentTime = local;
      } else {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - local) > 0.02) el.currentTime = local;
      }
      setG(p, gainFor(it));
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - it.c.in) > 0.05 && !el.seeking) el.currentTime = it.c.in;
      setG(p, 0);
    }
  }
  for (const [key, p] of POOL) {
    if (keep.has(key)) continue;
    if (!p.el.paused) p.el.pause();
    setG(p, 0);
    if (!S.clips.some(c => c.id === key) || performance.now() - p.used > 8000) releaseEl(key);
  }
}

// ================= 播放引擎（主時鐘） =================
let T = 0, playing = false, raf = 0, onEnd = null, lastNow = 0, stallSince = 0;
function seek(t) {
  const was = playing; if (playing) stop();
  T = clamp(t, 0, total());
  syncMedia(false); draw(); updateTime();
  if (!was && selectedClip()?.kf?.length) renderProps();
  if (was) play();
}
async function play() {
  if (!S.clips.length) return toast('時間軸還是空的，先匯入影片', 'warn');
  ensureAC(); if (AC.state !== 'running') await AC.resume();
  if (T >= total() - 0.05) T = 0;
  syncMedia(false);
  const waits = layout().filter(it => T >= it.start && T < it.end).map(it => POOL.get(it.c.id)?.el).filter(el => el && el.seeking)
    .map(el => new Promise(r => { const to = setTimeout(r, 1200); el.addEventListener('seeked', () => { clearTimeout(to); r(); }, { once: true }); }));
  await Promise.all(waits);
  playing = true; lastNow = performance.now(); stallSince = 0;
  syncMedia(true);
  $('#btnPlay').textContent = '⏸ 暫停';
  cancelAnimationFrame(raf); raf = requestAnimationFrame(loop);
}
function stop() {
  playing = false; cancelAnimationFrame(raf);
  for (const p of POOL.values()) p.el.pause();
  $('#btnPlay').textContent = '▶ 播放';
}
function stalled(items) {
  for (const it of items) {
    if (it.tr.kind !== 'video' || T < it.start || T >= it.end) continue;
    const p = POOL.get(it.c.id);
    if (p && (p.el.seeking || p.el.readyState < 3)) return true;
  }
  return false;
}
function loop() {
  if (!playing) return;
  const now = performance.now(), dt = Math.min(0.1, (now - lastNow) / 1000); lastNow = now;
  const items = layout();
  if (stalled(items)) { if (!stallSince) stallSince = now; } else stallSince = 0;
  if (!stallSince || now - stallSince > 600) T += dt;
  const tot = total();
  if (T >= tot) { T = tot; stop(); draw(); updateTime(); if (onEnd) onEnd(); return; }
  syncMedia(true); updateDuck(); draw(); updateTime();
  raf = requestAnimationFrame(loop);
}

// ================= 畫面繪製 =================
const cv = $('#cv'), ctx = cv.getContext('2d');
const small = document.createElement('canvas'), sctx = small.getContext('2d');
const RATIOS = { '9:16': [720, 1280], '1:1': [960, 960], '4:5': [864, 1080], '16:9': [1280, 720] };
const TRANS = [['none', '無'], ['fade', '交叉溶解'], ['black', '黑場過渡'], ['white', '閃白'], ['slide', '向左推'], ['up', '向上推'], ['zoom', '放大衝入'], ['wipe', '擦除'], ['circle', '圓形展開'], ['blur', '模糊過渡']];
function applyRatio() {
  const [w, h] = RATIOS[S.set.ratio] || RATIOS['9:16'];
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  small.width = Math.max(8, Math.round(w / 24)); small.height = Math.max(8, Math.round(h / 24));
}
const elOf = it => { const el = POOL.get(it.c.id)?.el; return el && el.readyState >= 2 && el.videoWidth ? el : null; };
function draw() {
  applyRatio();
  const W = cv.width, H = cv.height;
  ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  const act = layout().filter(it => T >= it.start && T < it.end);
  if (!S.clips.length) {
    ctx.fillStyle = '#555'; ctx.textAlign = 'center'; ctx.font = `600 ${W / 22}px ${FONT}`;
    ctx.fillText('匯入影片開始剪輯', W / 2, H / 2);
  }
  TEXTBOX.clear();
  const vts = S.tracks.filter(t => t.kind === 'video');
  for (const tr of [mainTrack(), ...vts.filter(t => !t.main), ...S.tracks.filter(t => t.kind === 'text')]) {
    if (tr.hidden) continue;
    const its = act.filter(it => it.tr === tr).sort((a, b) => a.start - b.start);
    if (tr.main) { if (its.length >= 2) drawTransition(its[0], its[1]); else if (its[0]) drawFull(its[0]); }
    else if (tr.kind === 'text') for (const it of its) drawText(it);
    else for (const it of its) drawOverlay(it);
  }
  drawTitle(W, H); drawSub(W, H); drawWatermark(W, H);
  // 選取的子母畫面／文字加虛線框，方便拖曳
  const c = selectedClip();
  if (c && !playing && !rec) {
    const it = act.find(i => i.c === c);
    let r = null;
    if (it && it.tr.kind === 'text') r = TEXTBOX.get(c.id);
    else if (it && !it.main && it.tr.kind === 'video' && (c.mode || 'pip') === 'pip') { const el = elOf(it); if (el) r = pipRect(c, el, T - it.start); }
    if (r) { ctx.save(); ctx.setLineDash([12, 8]); ctx.lineWidth = 3; ctx.strokeStyle = '#22c3a6'; ctx.strokeRect(r.x - 4, r.y - 4, r.w + 8, r.h + 8); ctx.restore(); }
  }
  updatePlayhead();
}
// 畫一個影片畫面（主軌或全畫面疊加）：含模糊背景、位置縮放、調色
function drawVideo(g, v, c, W, H, tl, extraFilter = '') {
  const vw = v.videoWidth, vh = v.videoHeight; if (!vw) return;
  const z = pv(c, 'zoom', tl), cx = pv(c, 'cx', tl), cy = pv(c, 'cy', tl);
  const G = gradeOf(c), f = (extraFilter + ' ' + filterStr(G)).trim();
  const cover = Math.max(W / vw, H / vh), contain = Math.min(W / vw, H / vh);
  g.save();
  if (f) g.filter = f;
  if (S.set.fit === 'blur') {
    const sw = small.width, sh = small.height, sc = Math.max(sw / vw, sh / vh);
    sctx.drawImage(v, (sw - vw * sc) / 2, (sh - vh * sc) / 2, vw * sc, vh * sc);
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    g.drawImage(small, 0, 0, W, H);
    g.fillStyle = 'rgba(0,0,0,.35)'; g.fillRect(0, 0, W, H);
  }
  const s = (S.set.fit === 'crop' ? cover : contain) * z;
  const dw = vw * s, dh = vh * s;
  g.drawImage(v, (W - dw) * cx, (H - dh) * cy, dw, dh);
  g.restore();
  gradeOverlay(g, G, 0, 0, W, H);
}
function drawFull(it, o = {}) {
  const el = elOf(it); if (!el) return;
  const W = cv.width, H = cv.height;
  ctx.save(); ctx.globalAlpha = o.alpha ?? 1;
  if (o.dx || o.dy || (o.scale && o.scale !== 1)) {
    ctx.translate(W / 2 + (o.dx || 0), H / 2 + (o.dy || 0)); const s = o.scale || 1; ctx.scale(s, s); ctx.translate(-W / 2, -H / 2);
  }
  drawVideo(ctx, el, it.c, W, H, T - it.start, o.blur ? `blur(${o.blur.toFixed(1)}px)` : '');
  ctx.restore();
}
function drawTransition(A, B) {
  const W = cv.width, H = cv.height, type = B.c.trans?.type || 'fade';
  const p = clamp((T - B.start) / (B.td || 1e-3), 0, 1), e = ease(p);
  switch (type) {
    case 'black': case 'white': {
      const col = type === 'black' ? '0,0,0' : '255,255,255';
      if (p < 0.5) { drawFull(A); ctx.fillStyle = `rgba(${col},${p * 2})`; } else { drawFull(B); ctx.fillStyle = `rgba(${col},${(1 - p) * 2})`; }
      ctx.fillRect(0, 0, W, H); break;
    }
    case 'slide': drawFull(A, { dx: -e * W }); drawFull(B, { dx: (1 - e) * W }); break;
    case 'up': drawFull(A, { dy: -e * H }); drawFull(B, { dy: (1 - e) * H }); break;
    case 'zoom': drawFull(A, { scale: 1 + e * 0.5 }); drawFull(B, { alpha: e, scale: 1.25 - 0.25 * e }); break;
    case 'wipe': drawFull(A); ctx.save(); ctx.beginPath(); ctx.rect(0, 0, W * e, H); ctx.clip(); drawFull(B); ctx.restore(); break;
    case 'circle': drawFull(A); ctx.save(); ctx.beginPath(); ctx.arc(W / 2, H / 2, e * Math.hypot(W, H) / 2, 0, Math.PI * 2); ctx.clip(); drawFull(B); ctx.restore(); break;
    case 'blur': drawFull(A, { blur: e * 24 }); drawFull(B, { alpha: e, blur: (1 - e) * 24 }); break;
    default: drawFull(A); drawFull(B, { alpha: e });
  }
}
function pipRect(c, el, tl) {
  const W = cv.width, H = cv.height, w = W * pv(c, 'ps', tl), h = w * (el.videoHeight / el.videoWidth);
  return { x: pv(c, 'px', tl) * W - w / 2, y: pv(c, 'py', tl) * H - h / 2, w, h };
}
function fadeAlpha(it) {
  const fi = it.c.fadeIn || 0, fo = it.c.fadeOut || 0;
  let a = 1;
  if (fi) a *= clamp((T - it.start) / fi, 0, 1);
  if (fo) a *= clamp((it.end - T) / fo, 0, 1);
  return a;
}
function drawOverlay(it) {
  const el = elOf(it); if (!el) return;
  const tl = T - it.start, a = pv(it.c, 'opacity', tl) * fadeAlpha(it); if (a <= 0) return;
  if ((it.c.mode || 'pip') === 'full') { drawFull(it, { alpha: a }); return; }
  const r = pipRect(it.c, el, tl), k = cv.width / 720, rad = it.c.round === false ? 0 : 16 * k, G = gradeOf(it.c), f = filterStr(G);
  ctx.save(); ctx.globalAlpha = a;
  ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 22 * k;
  rrect(r.x, r.y, r.w, r.h, rad); ctx.fillStyle = '#000'; ctx.fill();
  ctx.shadowBlur = 0; ctx.clip();
  if (f) ctx.filter = f;
  ctx.drawImage(el, r.x, r.y, r.w, r.h);
  ctx.filter = 'none';
  gradeOverlay(ctx, G, r.x, r.y, r.w, r.h);
  ctx.restore();
  if (it.c.border) { ctx.save(); ctx.globalAlpha = a; ctx.lineWidth = 5 * k; ctx.strokeStyle = '#fff'; rrect(r.x, r.y, r.w, r.h, rad); ctx.stroke(); ctx.restore(); }
}
// 文字片段：樣式＋入場出場動畫＋關鍵影格
function drawText(it) {
  const c = it.c, W = cv.width, H = cv.height, k = W / 720, tl = T - it.start, len = it.end - it.start;
  const st = TEXT_STYLES[c.style] || TEXT_STYLES.plain, A = c.anim || {};
  const ad = Math.min(0.45, len / 3), pin = clamp(tl / ad, 0, 1), pout = clamp((len - tl) / ad, 0, 1);
  let alpha = pv(c, 'opacity', tl), sc = pv(c, 'scale', tl), dx = 0, dy = 0, reveal = 1;
  switch (A.in) {
    case 'fade': alpha *= pin; break;
    case 'pop': sc *= 0.3 + 0.7 * easeBack(pin); alpha *= Math.min(1, pin * 2.5); break;
    case 'slideUp': dy += (1 - easeOut(pin)) * H * 0.06; alpha *= pin; break;
    case 'slideLeft': dx += (1 - easeOut(pin)) * W * 0.3; alpha *= pin; break;
    case 'type': reveal = clamp(tl / Math.max(0.5, Math.min(len * 0.6, [...(c.text || '')].length * 0.08)), 0, 1); break;
  }
  switch (A.out) {
    case 'fade': alpha *= pout; break;
    case 'pop': sc *= 0.5 + 0.5 * pout; alpha *= pout; break;
    case 'slideDown': dy += (1 - pout) * H * 0.06; alpha *= pout; break;
  }
  if (alpha <= 0.001) return;
  const chars = [...(c.text || '')], shown = chars.slice(0, Math.ceil(chars.length * reveal)).join('');
  const fs = (c.size || 56) * k, lh = fs * 1.28, color = c.color || st.color;
  ctx.save();
  ctx.font = `${st.weight} ${fs}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const lines = (c.text || '').split('\n'), shownLines = shown.split('\n');
  const widths = lines.map(l => ctx.measureText(l).width), bw = Math.max(1, ...widths);
  const cx = pv(c, 'x', tl) * W + dx, cy = pv(c, 'y', tl) * H + dy, bh = lines.length * lh;
  TEXTBOX.set(c.id, { x: cx - (bw * sc) / 2 - 14 * k, y: cy - (bh * sc) / 2 - 8 * k, w: bw * sc + 28 * k, h: bh * sc + 16 * k });
  ctx.translate(cx, cy); ctx.scale(sc, sc); ctx.globalAlpha = clamp(alpha, 0, 1);
  lines.forEach((ln, i) => {
    const y = -bh / 2 + lh * (i + 0.5), txt = shownLines[i] ?? '';
    if (st.bg) { ctx.fillStyle = st.bg; rrect(-widths[i] / 2 - 16 * k, y - lh / 2 + 2 * k, widths[i] + 32 * k, lh - 4 * k, 10 * k); ctx.fill(); }
    if (!txt) return;
    // 打字機效果：靠左對齊目前的字，讓它一個字一個字出現
    const x = A.in === 'type' && reveal < 1 ? -widths[i] / 2 + ctx.measureText(txt).width / 2 : 0;
    if (st.stroke) { ctx.lineJoin = 'round'; ctx.lineWidth = fs * 0.16; ctx.strokeStyle = st.stroke; ctx.strokeText(txt, x, y); }
    if (st.glow) { ctx.shadowColor = st.glow; ctx.shadowBlur = 24 * k; }
    ctx.fillStyle = color; ctx.fillText(txt, x, y);
    if (st.glow) { ctx.fillText(txt, x, y); ctx.shadowBlur = 0; }
  });
  ctx.restore();
}
function rrect(x, y, w, h, r) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); }
function textOn(hex) {
  const n = parseInt(hex.slice(1), 16), r = n >> 16, g = (n >> 8) & 255, b = n & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) > 150 ? '#111' : '#fff';
}
function drawTitle(W, H) {
  const t = S.set.title; if (!t.text || T > t.dur) return;
  const a = Math.min(1, T / 0.3 + 0.001, (t.dur - T) / 0.3); if (a <= 0) return;
  const k = W / 720, y = H * (W > H ? 0.16 : 0.13);
  ctx.save(); ctx.globalAlpha = a; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  let fs = 62 * k; ctx.font = `900 ${fs}px ${FONT}`;
  while (ctx.measureText(t.text).width > W * 0.86 && fs > 22 * k) { fs -= 2 * k; ctx.font = `900 ${fs}px ${FONT}`; }
  const tw = ctx.measureText(t.text).width;
  ctx.fillStyle = t.color; rrect(W / 2 - tw / 2 - 26 * k, y - fs * 0.78, tw + 52 * k, fs * 1.56, 16 * k); ctx.fill();
  ctx.fillStyle = textOn(t.color); ctx.fillText(t.text, W / 2, y + 2 * k);
  if (t.sub) {
    let fs2 = 40 * k; ctx.font = `800 ${fs2}px ${FONT}`;
    while (ctx.measureText(t.sub).width > W * 0.9 && fs2 > 18 * k) { fs2 -= 2 * k; ctx.font = `800 ${fs2}px ${FONT}`; }
    const y2 = y + fs * 0.78 + fs2 * 1.0;
    ctx.lineJoin = 'round'; ctx.lineWidth = 9 * k; ctx.strokeStyle = 'rgba(0,0,0,.85)'; ctx.strokeText(t.sub, W / 2, y2);
    ctx.fillStyle = '#fff'; ctx.fillText(t.sub, W / 2, y2);
  }
  ctx.restore();
}
function wrap(text, maxW) {
  const lines = []; let line = '';
  for (const ch of text) {
    if (ch === '\n') { lines.push(line); line = ''; continue; }
    if (ctx.measureText(line + ch).width > maxW && line) { lines.push(line); line = ch; } else line += ch;
  }
  if (line) lines.push(line);
  return lines;
}
function curSub() { return S.subs.find(s => T >= s.start && T < s.end); }
// 字幕切成短短的幾段（大字分段樣式用）
function chunkText(t) {
  const out = [];
  for (const tok of t.split(/[\s，,。！？!?、；;]+/).filter(Boolean)) {
    if (/^[\x00-\x7f]+$/.test(tok)) { out.push(tok); continue; }
    const ch = [...tok]; const n = Math.ceil(ch.length / 4), sz = Math.ceil(ch.length / n);
    for (let i = 0; i < ch.length; i += sz) out.push(ch.slice(i, i + sz).join(''));
  }
  return out.length ? out : [t];
}
function drawSub(W, H) {
  const s = curSub(); if (!s || !s.text.trim()) return;
  const st = S.set.sub, style = st.style || 'box', k = W / 720, hl = st.hl || '#ffd23f';
  const p = clamp((T - s.start) / Math.max(0.01, s.end - s.start), 0, 1);
  let text = s.text.trim(), fs = st.size * k, sc = 1, color = st.color;
  if (style === 'chunk') {
    const parts = chunkText(text), i = Math.min(parts.length - 1, Math.floor(p * parts.length));
    text = parts[i]; fs *= 1.4; color = hl;
    sc = 0.8 + 0.2 * easeBack(clamp((p * parts.length - i) * 5, 0, 1));
  }
  if (style === 'pop') sc = 0.6 + 0.4 * easeBack(clamp((T - s.start) / 0.18, 0, 1));
  ctx.save(); ctx.font = `900 ${fs}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.translate(W / 2, H * st.pos); ctx.scale(sc, sc);
  const lines = wrap(text, W * 0.86 / sc), lh = fs * 1.3;
  const totalChars = lines.reduce((a, l) => a + [...l].length, 0);
  const hlN = style === 'karaoke' ? Math.round(totalChars * p) : 0;
  let y = -(lines.length - 1) * lh / 2, counted = 0;
  for (const ln of lines) {
    const w = ctx.measureText(ln).width, n = [...ln].length;
    if (st.box && style !== 'chunk') { ctx.fillStyle = 'rgba(0,0,0,.6)'; rrect(-w / 2 - 14 * k, y - lh / 2, w + 28 * k, lh, 10 * k); ctx.fill(); }
    else { ctx.lineJoin = 'round'; ctx.lineWidth = fs * (style === 'chunk' ? 0.22 : 0.18); ctx.strokeStyle = 'rgba(0,0,0,.92)'; ctx.strokeText(ln, 0, y); }
    ctx.fillStyle = color; ctx.fillText(ln, 0, y + 1);
    // 卡拉 OK：已經唸到的字換成強調色
    const done = clamp(hlN - counted, 0, n);
    if (done > 0) { ctx.textAlign = 'left'; ctx.fillStyle = hl; ctx.fillText([...ln].slice(0, done).join(''), -w / 2, y + 1); ctx.textAlign = 'center'; }
    counted += n; y += lh;
  }
  ctx.restore();
}
function drawWatermark(W, H) {
  const t = S.set.watermark; if (!t) return;
  const k = W / 720; ctx.save();
  ctx.font = `700 ${24 * k}px ${FONT}`; ctx.textAlign = 'right'; ctx.textBaseline = 'bottom';
  ctx.globalAlpha = 0.8; ctx.shadowColor = 'rgba(0,0,0,.8)'; ctx.shadowBlur = 6 * k;
  ctx.fillStyle = '#fff'; ctx.fillText(t, W - 22 * k, H - 22 * k);
  ctx.restore();
}
// 在預覽畫面上直接拖曳文字或子母畫面（有關鍵影格時，會記在播放頭的關鍵影格上）
cv.addEventListener('pointerdown', e => {
  if (playing) return;
  const rect = cv.getBoundingClientRect(), sx = cv.width / rect.width, sy = cv.height / rect.height;
  const toC = ev => ({ x: (ev.clientX - rect.left) * sx, y: (ev.clientY - rect.top) * sy });
  const p0 = toC(e), inR = r => r && p0.x >= r.x && p0.x <= r.x + r.w && p0.y >= r.y && p0.y <= r.y + r.h;
  const act = layout().filter(it => !it.tr.hidden && T >= it.start && T < it.end);
  const order = S.tracks.map(t => t.id);
  const cand = act.filter(it => it.tr.kind === 'text' || (!it.main && it.tr.kind === 'video' && (it.c.mode || 'pip') === 'pip'))
    .sort((a, b) => (b.tr.kind === 'text') - (a.tr.kind === 'text') || order.indexOf(b.tr.id) - order.indexOf(a.tr.id));
  const hit = cand.find(it => it.tr.kind === 'text' ? inR(TEXTBOX.get(it.c.id)) : (() => { const el = elOf(it); return el && inR(pipRect(it.c, el, T - it.start)); })());
  if (!hit) return;
  e.preventDefault();
  const c = hit.c, isText = hit.tr.kind === 'text', kx = isText ? 'x' : 'px', ky = isText ? 'y' : 'py', tl = T - hit.start;
  (multi.clear(), sel = { type: 'clip', id: c.id }); renderTimeline(); renderProps();
  pushUndo();
  const o = { x: pv(c, kx, tl), y: pv(c, ky, tl) };
  const mv = ev => {
    const q = toC(ev), nx = clamp(o.x + (q.x - p0.x) / cv.width, 0, 1), ny = clamp(o.y + (q.y - p0.y) / cv.height, 0, 1);
    if (c.kf?.length) setKf(c, kfKeys(c, hit.tr), tl, { [kx]: nx, [ky]: ny }); else { c[kx] = nx; c[ky] = ny; }
    draw();
  };
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); changed(); };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
});

// ================= 匯入素材 =================
async function importFiles(files, auto = true) {
  const list = [...files].filter(f => /^(video|audio)\//.test(f.type) || /\.(mp4|mov|m4v|webm|mkv|mp3|m4a|wav|aac|ogg|flac)$/i.test(f.name));
  if (!list.length) { if (auto) toast('沒有可以用的影片或音樂檔', 'warn'); return 0; }
  let added = 0;
  for (const f of list) {
    if (S.media.some(m => m.name === f.name && m.size === f.size)) { if (!auto) continue; }
    if (f.size > 1.5e9) toast(`「${f.name}」超過 1.5GB，電腦記憶體可能不夠，建議先剪短再匯入`, 'warn', 6000);
    try { await addMedia(f, auto); added++; }
    catch (e) { toast(`「${f.name}」無法開啟：${e.message}`, 'err', 7000); }
  }
  if (added && auto) { toast(`已匯入 ${added} 個檔案`); checkRestore(); }
  return added;
}
async function addMedia(file, auto = true) {
  const isAudio = file.type.startsWith('audio/') || /\.(mp3|m4a|wav|aac|ogg|flac)$/i.test(file.name);
  const url = URL.createObjectURL(file);
  const el = document.createElement(isAudio ? 'audio' : 'video');
  el.preload = 'auto'; el.playsInline = true; el.muted = true; el.src = url;
  $('#hidden').appendChild(el);
  try {
    await new Promise((res, rej) => {
      const to = setTimeout(() => rej(new Error('讀取逾時，格式可能不支援（例如部分 iPhone HEVC 影片，可改用 Safari 開啟本工具）')), 15000);
      el.onloadedmetadata = () => { clearTimeout(to); res(); };
      el.onerror = () => { clearTimeout(to); rej(new Error('瀏覽器不支援這個格式')); };
    });
    if (!isFinite(el.duration)) { el.currentTime = 1e9; await waitSeek(el, 3000); el.currentTime = 0; }
    if (!isFinite(el.duration) || el.duration <= 0) throw new Error('讀不到影片長度');
    if (!isAudio && !el.videoWidth) throw new Error('沒有畫面（可能是純音訊或格式不支援）');
    const m = { id: uid(), name: file.name, size: file.size, type: isAudio ? 'audio' : 'video', duration: el.duration, file, url, thumb: '', transcript: null, analysis: null };
    if (!isAudio) {
      await new Promise(r => { if (el.readyState >= 2) r(); else el.addEventListener('loadeddata', r, { once: true }); setTimeout(r, 3000); });
      el.currentTime = Math.min(1, el.duration / 3); await waitSeek(el);
      const c = document.createElement('canvas'); c.width = 160; c.height = Math.round(160 * el.videoHeight / el.videoWidth) || 90;
      c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
      m.thumb = c.toDataURL('image/jpeg', 0.7);
      m.w = el.videoWidth; m.h = el.videoHeight;
    }
    S.media.push(m);
    if (!auto || restoreState === 'pending') { renderAll(); return; }
    if (m.type === 'video') mut(() => S.clips.push({ id: uid(), trackId: mainTrack().id, mediaId: m.id, in: 0, out: m.duration }));
    else addMusic(m, false, true);
  } finally { el.removeAttribute('src'); el.load(); el.remove(); }
}
function waitSeek(v, ms = 1500) { return new Promise(res => { const to = setTimeout(res, ms); v.addEventListener('seeked', () => { clearTimeout(to); res(); }, { once: true }); }); }
function removeMedia(id) {
  stop();
  mut(() => { S.clips = S.clips.filter(c => c.mediaId !== id); });
  S.media = S.media.filter(m => m.id !== id);
  PCM.delete(id);
  for (const [k, p] of POOL) if (p.mediaId === id) releaseEl(k);
  T = clamp(T, 0, total()); renderAll();
}
function placeMedia(m, where, t) {
  if (!m) return;
  stop();
  mut(() => {
    let tr = where;
    if (where === 'overlay') tr = freeTrackOf('video', t, t + m.duration);
    else if (where === 'audio') tr = freeTrackOf('audio', t, t + m.duration);
    if (tr && tr.kind === 'text') { toast('文字軌只能放文字，已改放到其他軌', 'warn'); tr = null; }
    if (!tr) tr = m.type === 'video' ? mainTrack() : freeTrackOf('audio', t, t + m.duration);
    if (tr.kind === 'video' && m.type === 'audio') { toast('音樂檔不能放到影片軌，已改放到音訊軌', 'warn'); tr = freeTrackOf('audio', t, t + m.duration); }
    const c = { id: uid(), trackId: tr.id, mediaId: m.id, in: 0, out: m.duration };
    if (tr.main) {
      const its = layout().filter(i => i.main);
      const idx = its.filter(i => (i.start + i.end) / 2 < t).length;
      const mains = its.map(i => i.c); mains.splice(idx, 0, c);
      S.clips = [...mains, ...S.clips.filter(x => x.trackId !== tr.id)];
    } else {
      c.start = Math.max(0, t);
      if (tr.kind === 'video') c.mode = 'pip';
      S.clips.push(c); placeFree(c);
    }
    (multi.clear(), sel = { type: 'clip', id: c.id });
  });
}
function addMusic(m, muteMain, quiet) {
  const tot = mainEnd() || m.duration;
  let pieces = 0;
  mut(() => {
    const tr = freeTrackOf('audio', 0, Math.min(m.duration, tot));
    let t = 0, last = null;
    while (t < tot - 0.05 && pieces < 60) {
      const l = Math.min(m.duration, tot - t);
      last = { id: uid(), trackId: tr.id, mediaId: m.id, start: t, in: 0, out: l, fadeIn: pieces === 0 ? 0.3 : 0 };
      S.clips.push(last); t += l; pieces++;
    }
    if (last) last.fadeOut = Math.min(2, (last.out - last.in) / 2);
    if (muteMain) mainTrack().muted = true;
  });
  if (!quiet) toast(`已把「${m.name}」的聲音放到音訊軌${pieces > 1 ? `（重複接了 ${pieces} 次）` : ''}${muteMain ? '，主影片原聲已關閉' : ''}`);
}
function addText(pre) {
  stop();
  mut(() => {
    const tr = freeTrackOf('text', T, T + 3);
    const c = { id: uid(), trackId: tr.id, kind: 'text', start: T, in: 0, out: 3, text: pre.text, style: pre.style, size: pre.size || 56, x: 0.5, y: pre.y ?? 0.5, anim: structuredClone(pre.anim || { in: 'pop', out: 'fade' }) };
    S.clips.push(c); placeFree(c); (multi.clear(), sel = { type: 'clip', id: c.id });
  });
  toast('已加入文字：在右邊改內容，或直接在預覽畫面拖曳位置');
  setTimeout(() => { const ta = $('#pText'); if (ta) { ta.focus(); ta.select(); } }, 50);
}

// ================= 自動存檔、還原與專案檔 =================
const SAVE_KEY = 'xiaobai-editor-project-v2';
let restoreState = 'unknown', saveTimer = 0, savedProject = null;
function projectData() {
  return {
    app: 'xiaobai-editor', version: 3, savedAt: Date.now(),
    media: S.media.map(m => ({ id: m.id, name: m.name, size: m.size, type: m.type, duration: m.duration, transcript: m.transcript })),
    tracks: S.tracks, clips: S.clips, subs: S.subs, set: S.set,
  };
}
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveProject, 600); }
function saveProject() {
  if (restoreState === 'pending') return;
  if (!S.clips.length && !S.subs.length) return;
  try { localStorage.setItem(SAVE_KEY, JSON.stringify(projectData())); } catch (e) { /* 空間滿或被擋就略過 */ }
}
function loadSaved() { try { return JSON.parse(localStorage.getItem(SAVE_KEY) || 'null'); } catch { return null; } }
function beforeFirstImport(files) {
  if (restoreState === 'unknown') {
    savedProject = loadSaved();
    const names = new Set([...files].map(f => f.name + '|' + f.size));
    const hit = savedProject && savedProject.media.some(m => names.has(m.name + '|' + m.size));
    restoreState = hit ? 'pending' : 'done';
  }
}
function checkRestore() { if (restoreState === 'pending') $('#banner').classList.add('show'); }
// 把專案資料套用到目前的素材上（用檔名＋大小對應，對不到就用檔名）
function applyProject(sp) {
  const map = {};
  for (const om of sp.media) {
    const m = S.media.find(x => x.name === om.name && x.size === om.size) || S.media.find(x => x.name === om.name);
    if (m) { map[om.id] = m.id; if (om.transcript && !m.transcript) m.transcript = om.transcript; }
  }
  pushUndo();
  S.tracks = sp.tracks?.length ? sp.tracks : newTracks();
  S.clips = sp.clips.filter(c => (!c.mediaId || map[c.mediaId]) && S.tracks.some(t => t.id === c.trackId)).map(c => c.mediaId ? { ...c, mediaId: map[c.mediaId] } : c);
  S.subs = sp.subs || [];
  S.set = { ...structuredClone(DEFAULT_SET), ...sp.set };
  return sp.media.filter(m => !map[m.id]);
}
function finishRestore(yes) {
  $('#banner').classList.remove('show');
  const sp = savedProject; restoreState = 'done';
  if (yes && sp) {
    const missing = applyProject(sp);
    if (missing.length) toast(`還原了，但缺少這些素材：${missing.map(m => m.name).join('、')}，請再匯入`, 'warn', 8000);
    else toast('已還原上次的剪輯進度');
  } else {
    mut(() => { for (const m of S.media) if (m.type === 'video') S.clips.push({ id: uid(), trackId: mainTrack().id, mediaId: m.id, in: 0, out: m.duration }); });
    S.media.filter(m => m.type === 'audio').forEach(m => addMusic(m, false, true));
  }
  T = 0; changed(); seek(0);
}
$('#btnSaveProj').onclick = async () => {
  if (!S.clips.length) return toast('時間軸是空的，沒有東西可以存', 'warn');
  const name = `${(S.set.title.text || '小白剪輯').replace(/[\\/:*?"<>|\n]/g, '')}_專案.json`;
  const ok = await download(new Blob([JSON.stringify(projectData())], { type: 'application/json' }), name);
  if (ok) toast(`已存成「${name}」。影片檔不會包在裡面，請保留原始檔案，下次開啟時一起選取`, 'info', 8000);
};
$('#btnOpenProj').onclick = () => { toast('請選取專案檔（.json），可以連同用到的影片、音樂一起選', 'info', 5000); $('#projFile').click(); };
$('#projFile').onchange = async e => {
  const files = [...e.target.files]; e.target.value = '';
  const pf = files.find(f => /\.json$/i.test(f.name));
  if (!pf) return toast('沒有選到專案檔（.json）', 'warn');
  let sp;
  try { sp = JSON.parse(await pf.text()); } catch { return toast('專案檔壞掉或格式不對', 'err'); }
  if (sp.app !== 'xiaobai-editor' || !Array.isArray(sp.clips)) return toast('這不是小白剪輯的專案檔', 'err');
  restoreState = 'done'; $('#banner').classList.remove('show');
  await importFiles(files.filter(f => f !== pf), false);
  stop();
  const missing = applyProject(sp);
  T = 0; sel = null; changed(); seek(0);
  if (missing.length) toast(`專案已開啟，但缺少：${missing.map(m => m.name).join('、')}。請按「開啟專案」連同這些檔案再選一次`, 'warn', 10000);
  else toast('專案已開啟（原本的內容可以按 ⌘Z 回復）');
};

// ================= 剪輯動作 =================
function splitAtPlayhead() {
  const items = layout();
  let c = selectedClip(), it = c && items.find(i => i.c === c);
  if (!it || !(T > it.start + 0.1 && T < it.end - 0.1)) { it = items.find(i => i.main && T > i.start + 0.1 && T < i.end - 0.1); c = it?.c; }
  if (!it) return toast('播放頭要放在片段中間才能分割', 'warn');
  const tl = T - it.start, at = c.in + tl * spd(c);
  stop();
  mut(() => {
    const n = { ...structuredClone(c), id: uid(), in: at };
    delete n.trans; delete n.fadeIn; delete c.fadeOut;
    if (!it.main) n.start = T;
    if (c.kf?.length) { n.kf = c.kf.filter(k => k.t >= tl).map(k => ({ ...k, t: k.t - tl })); c.kf = c.kf.filter(k => k.t < tl); }
    c.out = at; S.clips.splice(S.clips.indexOf(c) + 1, 0, n); sel = { type: 'clip', id: n.id };
  });
}
function moveClip(dir) {
  const c = selectedClip(); if (!c) return toast('先點選一個片段', 'warn');
  if (!track(c.trackId).main) return toast('其他軌道的片段請直接拖曳到想要的位置', 'warn');
  const mains = S.clips.filter(x => x.trackId === c.trackId), i = mains.indexOf(c), j = i + dir;
  if (j < 0 || j >= mains.length) return;
  stop();
  mut(() => { mains.splice(i, 1); mains.splice(j, 0, c); S.clips = [...mains, ...S.clips.filter(x => x.trackId !== c.trackId)]; });
}
function deleteSel() {
  if (sel?.type === 'trans') {
    const c = S.clips.find(x => x.id === sel.id); if (!c) return;
    stop(); mut(() => { delete c.trans; sel = null; }); toast('已移除轉場'); return;
  }
  const ids = selIds(); if (!ids.size) return;
  stop(); mut(() => { S.clips = S.clips.filter(x => !ids.has(x.id)); sel = null; multi.clear(); });
  seek(clamp(T, 0, total()));
  toast(ids.size > 1 ? `已刪除 ${ids.size} 段（可按 ⌘Z 復原）` : '已刪除（可按 ⌘Z 復原）');
}
function detachAudio() {
  const c = selectedClip();
  if (!c || track(c.trackId).kind !== 'video') return toast('先點選一個影片片段', 'warn');
  if (c.vol === 0) return toast('這個片段已經是靜音（可能已經分離過了）', 'warn');
  const it = layout().find(i => i.c === c);
  stop();
  mut(() => {
    const tr = freeTrackOf('audio', it.start, it.end);
    S.clips.push({ id: uid(), trackId: tr.id, mediaId: c.mediaId, start: it.start, in: c.in, out: c.out, vol: c.vol ?? 1, speed: c.speed, duck: false });
    c.vol = 0;
  });
  toast('已把聲音分離到音訊軌（算人聲，不會被避讓），原片段已靜音');
}
function fillToEnd(c) {
  const target = mainEnd(); const it = layout().find(i => i.c === c);
  if (!target || it.end >= target - 0.05) return toast('已經到影片結尾了', 'warn');
  let n = 0;
  mut(() => {
    let t = it.end, last = c; delete c.fadeOut;
    while (t < target - 0.05 && n < 60) {
      const l = Math.min(clen(c), target - t);
      last = { id: uid(), trackId: c.trackId, mediaId: c.mediaId, start: t, in: c.in, out: c.in + l * spd(c), vol: c.vol, speed: c.speed, duck: c.duck };
      S.clips.push(last); placeFree(last); t = last.start + l; n++;
    }
    last.fadeOut = Math.min(2, clen(last) / 2);
  });
  toast(`已重複接上 ${n} 段到影片結尾，最後淡出`);
}

// ================= 時間軸 =================
const tlwrap = $('#tlwrap'), tlinner = $('#tlinner');
const ROWH = { main: 80, video: 64, audio: 52, text: 40, sub: 34 };
let lockPps = 0;
function calcPps() {
  if (lockPps) { pps = lockPps; return; }
  const fit = Math.max(8, (tlwrap.clientWidth - 60) / Math.max(total(), 5));
  pps = fit * parseFloat($('#tlZoom').value);
}
function displayTracks() {
  return [...S.tracks.filter(t => t.kind === 'text').reverse(), ...S.tracks.filter(t => t.kind === 'video' && !t.main).reverse(), mainTrack(), ...S.tracks.filter(t => t.kind === 'audio')];
}
const rowH = tr => tr.main ? ROWH.main : ROWH[tr.kind];
const ICON = tr => tr.main ? '🎬' : tr.kind === 'video' ? '🖼' : tr.kind === 'text' ? '🔤' : '🎵';
function renderTimeline() {
  calcPps();
  const items = layout(), tot = items.reduce((a, it) => Math.max(a, it.end), 0);
  const width = Math.max(tlwrap.clientWidth, tot * pps + 160);
  tlinner.style.width = width + 'px';
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const step = steps.find(s => s * pps >= 70) || 600;
  let h = '';
  for (let t = 0; t * pps < width; t += step) h += `<div class="tk" style="left:${t * pps}px">${fmt(t).replace(/\.0$/, '')}</div>`;
  $('#ruler').innerHTML = h;
  const dts = displayTracks();
  $('#tlhead').innerHTML = '<div class="hrow" style="height:25px"></div>' + dts.map(tr => {
    const used = S.clips.some(c => c.trackId === tr.id);
    return `<div class="hrow${tr.main ? ' main' : ''}" style="height:${rowH(tr)}px" data-track="${tr.id}">
      <span title="${esc(tr.name)}">${ICON(tr)} ${esc(tr.name)}</span>
      <span class="row" style="gap:0;flex-wrap:nowrap">
        ${tr.kind !== 'text' ? `<button class="ib" data-act="mute" title="${tr.muted ? '取消靜音' : '這條軌靜音'}">${tr.muted ? '🔇' : '🔊'}</button>` : ''}
        ${tr.kind !== 'audio' ? `<button class="ib" data-act="hide" title="${tr.hidden ? '顯示畫面' : '隱藏畫面'}">${tr.hidden ? '🚫' : '👁'}</button>` : ''}
        ${!tr.main ? `<button class="ib" data-act="del" title="${used ? '軌道上還有片段，要先清空才能刪除' : '刪除這條軌道'}">✕</button>` : ''}
      </span></div>`;
  }).join('') + `<div class="hrow" style="height:${ROWH.sub}px"><span>💬 字幕</span></div>`;
  $('#rows').innerHTML = dts.map(tr => `<div class="track${tr.main ? ' main' : ''}" data-track="${tr.id}" style="height:${rowH(tr)}px">${clipsHTML(tr, items)}</div>`).join('')
    + `<div class="track" id="trS" style="height:${ROWH.sub}px">${S.subs.map((s, i) => `<div class="sblk" data-i="${i}" style="left:${s.start * pps}px;width:${Math.max(4, (s.end - s.start) * pps)}px" title="${esc(s.text)}">${esc(s.text)}</div>`).join('')}</div>`;
  updatePlayhead();
}
function clipsHTML(tr, items) {
  const its = items.filter(it => it.tr === tr), ON = selIds();
  if (!its.length) return `<div class="empty-tl">${tr.main ? '匯入影片後會接在這裡' : tr.kind === 'video' ? '把素材拖到這裡＝疊加畫面（子母畫面）' : tr.kind === 'text' ? '從左邊「文字」分頁加文字' : '把影片或音樂拖到這裡＝只用聲音'}</div>`;
  let h = its.map(it => {
    const c = it.c, m = media(c.mediaId), cls = tr.main ? 'v' : tr.kind === 'audio' ? 'a' : tr.kind === 'text' ? 't' : 'o';
    const on = ON.has(c.id);
    const bg = (tr.kind === 'video') && m?.thumb ? `background-image:url(${m.thumb})` : '';
    const label = tr.kind === 'text' ? `🔤 ${esc((c.text || '').replace(/\n/g, ' '))}` : `${tr.kind === 'audio' ? '♪ ' : ''}${esc(m?.name || '')}`;
    const tag = (c.vol === 0 ? ' 🔇' : '') + (spd(c) !== 1 ? ` · ${spd(c)}x` : '') + (c.grade?.look && c.grade.look !== 'none' ? ' · 🎨' : '') + (tr.kind === 'video' && !tr.main ? ((c.mode || 'pip') === 'pip' ? ' · 子母畫面' : ' · 全畫面') : '');
    const kfs = (c.kf || []).map(k => `<i class="kfd" style="left:${k.t * pps}px"></i>`).join('');
    return `<div class="clip ${cls}${on ? ' sel' : ''}" data-id="${c.id}" title="點一下＝選取｜拖曳＝移動（可上下換軌）｜拖兩側白色把手＝修剪｜Shift／⌘＋點＝多選" style="left:${it.start * pps}px;width:${Math.max(6, (it.end - it.start) * pps)}px;${bg}">
      <div class="h l"></div><div class="h r"></div>${kfs}<div class="lb">${label} · ${(it.end - it.start).toFixed(1)}s${tag}</div></div>`;
  }).join('');
  if (tr.main) h += its.filter(it => it.idx > 0).map(it => {
    const name = TRANS.find(x => x[0] === it.c.trans?.type)?.[1] || '轉場';
    return `<div class="tmk${it.td > 0 ? ' has' : ''}${sel?.type === 'trans' && sel.id === it.c.id ? ' sel' : ''}" data-trans="${it.c.id}" style="left:${(it.start + it.td / 2) * pps}px" title="${it.td > 0 ? name + ' ' + it.td.toFixed(1) + ' 秒' : '點這裡加轉場'}">${it.td > 0 ? '⧓' : '+'}</div>`;
  }).join('');
  return h;
}
function updatePlayhead() { $('#playhead').style.left = (T * pps) + 'px'; }
function updateTime() {
  $('#time').textContent = `${fmt(T)} / ${fmt(total())}`;
  if (playing) {
    const x = T * pps;
    if (x < tlwrap.scrollLeft || x > tlwrap.scrollLeft + tlwrap.clientWidth - 40) tlwrap.scrollLeft = x - 60;
  }
  highlightSubRow();
}
const xToT = ev => (ev.clientX - tlinner.getBoundingClientRect().left) / pps;
function rowAt(y) {
  const r = $$('#rows .track[data-track]').find(el => { const b = el.getBoundingClientRect(); return y >= b.top && y < b.bottom; });
  return r ? track(r.dataset.track) : null;
}
function markRow(tr) { $$('#rows .track').forEach(el => el.classList.toggle('dropover', !!tr && el.dataset.track === tr.id)); }

$('#ruler').addEventListener('pointerdown', e => {
  e.preventDefault(); seek(xToT(e));
  let pend = null, r = 0;
  const mv = ev => { pend = ev; if (!r) r = requestAnimationFrame(() => { r = 0; seek(xToT(pend)); }); };
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
});
$('#rows').addEventListener('pointerdown', e => {
  const tm = e.target.closest('.tmk');
  if (tm) { e.preventDefault(); multi.clear(); sel = { type: 'trans', id: tm.dataset.trans }; const it = layout().find(i => i.c.id === tm.dataset.trans); renderTimeline(); renderProps(); if (it) seek(Math.max(0, it.start - 0.5)); return; }
  const sb = e.target.closest('.sblk');
  if (sb) { seek(S.subs[+sb.dataset.i].start + 0.01); showTab('ai'); return; }
  const blk = e.target.closest('.clip');
  if (!blk) { e.preventDefault(); startMarquee(e); return; }
  const c = S.clips.find(x => x.id === blk.dataset.id); if (!c) return;
  e.preventDefault();
  if (e.target.classList.contains('h')) return startTrim(e, c, e.target.classList.contains('l') ? 'l' : 'r');
  startDrag(e, c, blk);
});
function startTrim(e, c, side) {
  stop(); pushUndo(); (multi.clear(), sel = { type: 'clip', id: c.id }); lockPps = pps;
  const x0 = e.clientX, o = { in: c.in, out: c.out, start: c.start || 0 }, dur = mdur(c), sp = spd(c);
  const free = !track(c.trackId).main;
  let lo = 0, hi = Infinity;
  if (free) for (const x of S.clips) {
    if (x === c || x.trackId !== c.trackId) continue;
    const xs = x.start || 0, xe = xs + clen(x);
    if (xe <= o.start + 1e-6) lo = Math.max(lo, xe);
    if (xs >= o.start + (o.out - o.in) / sp - 1e-6) hi = Math.min(hi, xs);
  }
  document.body.classList.add('dragging-ui');
  let pend = null, rafT = 0;
  const mv = ev => { pend = ev; if (!rafT) rafT = requestAnimationFrame(apply); };
  const apply = () => {
    rafT = 0; const ev = pend; if (!ev) return;
    const d = (ev.clientX - x0) / lockPps; // 時間軸上的秒數
    if (side === 'l') {
      let ni = clamp(o.in + d * sp, 0, c.out - 0.2 * sp);
      if (free) { ni = Math.max(ni, o.in - (o.start - lo) * sp); c.start = o.start + (ni - o.in) / sp; }
      c.in = ni;
    } else {
      let no = clamp(o.out + d * sp, c.in + 0.2 * sp, dur);
      if (free) no = Math.min(no, c.in + (hi - (c.start || 0)) * sp);
      c.out = no;
    }
    const it = layout().find(i => i.c === c);
    T = side === 'l' ? it.start : Math.max(it.start, it.end - 0.04);
    syncMedia(false); renderTimeline(); draw(); updateTime();
  };
  const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); if (rafT) { cancelAnimationFrame(rafT); apply(); } document.body.classList.remove('dragging-ui'); lockPps = 0; changed(); };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
}
// 點選片段：一般點＝只選這段；⌘／Ctrl 點＝加選或取消；Shift 點＝同一軌整排選起來
function clickSelect(c, ev) {
  const mod = ev.metaKey || ev.ctrlKey, prev = selectedClip();
  if (ev.shiftKey && prev && prev.trackId === c.trackId && prev !== c) {
    const its = layout().filter(i => i.c.trackId === c.trackId).sort((a, b) => a.start - b.start);
    const a = its.findIndex(i => i.c === prev), b = its.findIndex(i => i.c === c);
    for (let i = Math.min(a, b); i <= Math.max(a, b); i++) multi.add(its[i].c.id);
  } else if (mod || ev.shiftKey) {
    if (prev) multi.add(prev.id);
    if (multi.has(c.id) && multi.size > 1) {
      multi.delete(c.id);
      const n = [...multi][0]; sel = n ? { type: 'clip', id: n } : null;
      renderTimeline(); renderProps(); return;
    }
    multi.add(c.id);
  } else multi.clear();
  sel = { type: 'clip', id: c.id };
  renderTimeline(); renderProps();
  if (!mod && !ev.shiftKey) seek(xToT(ev));
  else if (selIds().size > 1) toast(`已選取 ${selIds().size} 段`, 'info', 1500);
}
// 在時間軸空白處拖曳＝框選
function startMarquee(e) {
  const x0 = e.clientX, y0 = e.clientY, add = e.shiftKey || e.metaKey || e.ctrlKey; let box = null;
  const hits = r => $$('#rows .clip').filter(el => { const b = el.getBoundingClientRect(); return !(b.right < r.left || b.left > r.right || b.bottom < r.top || b.top > r.bottom); }).map(el => el.dataset.id);
  const mv = ev => {
    if (!box && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
    if (!box) { box = document.createElement('div'); box.className = 'marquee'; document.body.appendChild(box); }
    Object.assign(box.style, { left: Math.min(x0, ev.clientX) + 'px', top: Math.min(y0, ev.clientY) + 'px', width: Math.abs(ev.clientX - x0) + 'px', height: Math.abs(ev.clientY - y0) + 'px' });
    const inBox = new Set(hits(box.getBoundingClientRect())), keep = add ? selIds() : new Set();
    $$('#rows .clip').forEach(el => el.classList.toggle('sel', inBox.has(el.dataset.id) || keep.has(el.dataset.id)));
  };
  const up = ev => {
    removeEventListener('pointermove', mv); removeEventListener('pointerup', up);
    if (!box) { if (!add) { sel = null; multi.clear(); } renderTimeline(); renderProps(); seek(xToT(ev)); return; }
    const ids = hits(box.getBoundingClientRect()); box.parentNode.removeChild(box);
    if (add && sel?.type === 'clip') multi.add(sel.id); else if (!add) multi.clear();
    ids.forEach(id => multi.add(id));
    const first = [...multi][0]; sel = first ? { type: 'clip', id: first } : null;
    renderTimeline(); renderProps();
    if (multi.size > 1) toast(`已選取 ${multi.size} 段，按「刪除」或 Delete 鍵兩下可以一次刪掉`, 'info', 3500);
  };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
}
function snapStart(c, s) {
  const len = clen(c), thr = 8 / pps;
  const cands = [0, T];
  for (const it of layout()) if (it.c !== c) cands.push(it.start, it.end);
  let best = s, bd = thr;
  for (const x of cands) {
    if (Math.abs(s - x) < bd) { bd = Math.abs(s - x); best = x; }
    if (Math.abs(s + len - x) < bd) { bd = Math.abs(s + len - x); best = x - len; }
  }
  return Math.max(0, best);
}
function showSnap(t) {
  let ln = $('#snapline'); if (!ln) { tlinner.insertAdjacentHTML('beforeend', '<div id="snapline"></div>'); ln = $('#snapline'); }
  if (t == null) { ln.style.display = 'none'; return; }
  ln.style.left = t * pps + 'px'; ln.style.display = 'block';
}
function startDrag(e, c, blk) {
  const it0 = layout().find(i => i.c === c), tr0 = track(c.trackId);
  const x0 = e.clientX, y0 = e.clientY; let moved = false;
  const mv = ev => {
    const dx = ev.clientX - x0, dy = ev.clientY - y0;
    if (!moved && Math.hypot(dx, dy) > 3) { moved = true; blk.classList.add('dragging'); document.body.classList.add('dragging-ui'); }
    if (!moved) return;
    const target = rowAt(ev.clientY) || tr0; markRow(target);
    let sx = dx;
    if (!target.main) {
      // 自由軌：拖曳時就吸附到播放頭、其他片段的頭尾，並顯示黃色虛線
      const raw = Math.max(0, it0.start + dx / pps), ns = snapStart(c, raw);
      sx = (ns - it0.start) * pps;
      showSnap(Math.abs(ns - raw) > 1e-6 ? (layout().some(i => i.c !== c && (Math.abs(i.start - ns) < 1e-6 || Math.abs(i.end - ns) < 1e-6)) || Math.abs(T - ns) < 1e-6 || ns === 0 ? ns : ns + clen(c)) : null);
    } else showSnap(null);
    blk.style.transform = `translate(${sx}px,${dy}px)`;
  };
  const up = ev => {
    removeEventListener('pointermove', mv); removeEventListener('pointerup', up); markRow(null); showSnap(null); document.body.classList.remove('dragging-ui');
    if (!moved) { clickSelect(c, ev); return; }
    const target = rowAt(ev.clientY) || tr0;
    const isText = tr0.kind === 'text';
    if ((target.kind === 'text') !== isText) { toast(isText ? '文字只能放在文字軌' : '影片和聲音不能放到文字軌', 'warn'); renderTimeline(); return; }
    const m = media(c.mediaId);
    if (target.kind === 'video' && m?.type === 'audio') { toast('音樂檔不能放到影片軌', 'warn'); renderTimeline(); return; }
    const newStart = Math.max(0, it0.start + (ev.clientX - x0) / pps);
    stop();
    mut(() => {
      if (target.main) {
        const center = newStart + clen(c) / 2;
        const others = layout().filter(i => i.main && i.c !== c);
        const idx = others.filter(i => (i.start + i.end) / 2 < center).length;
        c.trackId = target.id; delete c.start; delete c.mode;
        const mains = others.map(i => i.c); mains.splice(idx, 0, c);
        S.clips = [...mains, ...S.clips.filter(x => x.trackId !== target.id)];
      } else {
        if (tr0.main) delete c.trans;
        if (target.kind === 'video' && !c.mode) c.mode = 'pip';
        c.trackId = target.id;
        c.start = snapStart(c, newStart);
        placeFree(c);
      }
      (multi.clear(), sel = { type: 'clip', id: c.id });
    });
  };
  addEventListener('pointermove', mv); addEventListener('pointerup', up);
}
$('#rows').addEventListener('dragover', e => {
  if (!e.dataTransfer.types.includes('application/x-media')) return;
  e.preventDefault(); e.stopPropagation(); markRow(rowAt(e.clientY));
});
$('#rows').addEventListener('dragleave', e => { if (!e.relatedTarget || !$('#rows').contains(e.relatedTarget)) markRow(null); });
$('#rows').addEventListener('drop', e => {
  const id = e.dataTransfer.getData('application/x-media'); if (!id) return;
  e.preventDefault(); e.stopPropagation(); markRow(null);
  placeMedia(media(id), rowAt(e.clientY), Math.max(0, xToT(e)));
});
$('#tlhead').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const tr = track(b.closest('.hrow').dataset.track); if (!tr) return;
  if (b.dataset.act === 'mute') mut(() => { tr.muted = !tr.muted; });
  if (b.dataset.act === 'hide') mut(() => { tr.hidden = !tr.hidden; });
  if (b.dataset.act === 'del') {
    if (S.clips.some(c => c.trackId === tr.id)) return toast('這條軌道上還有片段，請先刪除或移走', 'warn');
    armed(b, () => mut(() => { S.tracks = S.tracks.filter(t => t !== tr); }), '刪?');
  }
});
$('#tlZoom').addEventListener('input', renderTimeline);
addEventListener('resize', () => renderTimeline());

// ================= 右側：設定面板 =================
function sl(key, label, min, max, step, val, show, attr = 'data-key') {
  return `<div class="field"><label>${label} <b data-show="${key}">${show(val)}</b></label><input type="range" ${attr}="${key}" min="${min}" max="${max}" step="${step}" value="${val}"></div>`;
}
const pct = v => Math.round(v * 100) + '%', sec = v => (+v).toFixed(1) + ' 秒', xx = v => (+v).toFixed(2) + 'x', none = () => '', sgn = v => (v > 0 ? '+' : '') + Math.round(v * 100);
const SHOW = { vol: pct, opacity: pct, ps: pct, zoom: xx, scale: xx, fadeIn: sec, fadeOut: sec, size: v => Math.round(v), b: sgn, c: sgn, s: sgn, temp: sgn, vig: pct };
// 綁定面板上的輸入：有關鍵影格的屬性，改的是播放頭位置的關鍵影格
function bindProps(c, tr) {
  const keys = kfKeys(c, tr);
  $$('#props [data-key]').forEach(inp => {
    const key = inp.dataset.key;
    if (inp.type === 'checkbox') inp.addEventListener('change', () => mut(() => { c[key] = inp.checked; }));
    else if (inp.tagName === 'SELECT') inp.addEventListener('change', () => mut(() => { c[key] = inp.value; }));
    else if (inp.type === 'color') inp.addEventListener('input', () => soft(() => { c[key] = inp.value; }));
    else inp.addEventListener('input', () => {
      const v = parseFloat(inp.value); if (isNaN(v)) return;
      soft(() => { if (keys.includes(key) && c.kf?.length) setKf(c, keys, clipLocal(c), { [key]: v }); else c[key] = v; });
      const b = $(`#props [data-show="${key}"]`); if (b && SHOW[key]) b.textContent = SHOW[key](v);
    });
  });
  $$('#props [data-gkey]').forEach(inp => inp.addEventListener('input', () => {
    const key = inp.dataset.gkey, v = parseFloat(inp.value);
    soft(() => { c.grade = c.grade || {}; c.grade[key] = v; });
    const b = $(`#props [data-show="${key}"]`); if (b && SHOW[key]) b.textContent = SHOW[key](v);
  }));
  $$('#props [data-anim]').forEach(inp => inp.addEventListener('change', () => mut(() => { c.anim = c.anim || {}; c.anim[inp.dataset.anim] = inp.value; })));
}
function timeFields(c, free, isText) {
  if (isText) return `<div class="box"><div class="row"><div class="field" style="flex:1"><label>開始（秒）</label><input type="number" step="0.1" id="pStart" value="${(c.start || 0).toFixed(2)}"></div>
    <div class="field" style="flex:1"><label>顯示多久（秒）</label><input type="number" step="0.1" min="0.3" id="pDur" value="${(c.out - c.in).toFixed(2)}"></div></div></div>`;
  return `<div class="box">
    ${free ? `<div class="field"><label>在時間軸第幾秒開始</label><input type="number" step="0.1" id="pStart" value="${(c.start || 0).toFixed(2)}"></div>` : ''}
    <div class="row"><div class="field" style="flex:1"><label>素材從（秒）</label><input type="number" step="0.1" id="pIn" value="${c.in.toFixed(2)}"></div>
    <div class="field" style="flex:1"><label>到（秒）</label><input type="number" step="0.1" id="pOut" value="${c.out.toFixed(2)}"></div></div>
    <div class="hint">時間軸上長度 ${clen(c).toFixed(2)} 秒${spd(c) !== 1 ? `（${spd(c)}x 速度）` : ''}／素材全長 ${mdur(c).toFixed(1)} 秒</div></div>`;
}
function bindTimeFields(c) {
  const num = (id, fn) => $('#' + id)?.addEventListener('change', e => {
    const v = parseFloat(e.target.value); if (isNaN(v)) return renderProps();
    mut(() => fn(v));
  });
  num('pIn', v => { const nv = clamp(v, 0, c.out - 0.2); if (nv !== v) toast('超出範圍，已自動修正', 'warn'); c.in = nv; });
  num('pOut', v => { const nv = clamp(v, c.in + 0.2, mdur(c)); if (nv !== v) toast('超出範圍，已自動修正', 'warn'); c.out = nv; });
  num('pStart', v => { c.start = Math.max(0, v); placeFree(c); });
  num('pDur', v => { c.out = c.in + clamp(v, 0.3, 600); placeFree(c); });
}
function speedBox(c) {
  const list = [0.25, 0.5, 0.75, 1, 1.5, 2, 3];
  return `<div class="box"><b>變速</b><div class="speeds" style="margin-top:6px">${list.map(v => `<button data-speed="${v}" class="${spd(c) === v ? 'on' : ''}">${v}x</button>`).join('')}</div>
    <label class="row"><input type="checkbox" data-key="pitch"${c.pitch !== false ? ' checked' : ''}> 變速時保持原本音調</label>
    <p class="hint" style="margin:4px 0 0">慢動作適合撥弦、按鍵特寫；變速後片段在時間軸上的長度會跟著變。</p></div>`;
}
function kfBox(c, tr) {
  const keys = kfKeys(c, tr); if (!keys.length) return '';
  const list = (c.kf || []).map((k, i) => `<div class="kfrow"><span>◆ 第 ${k.t.toFixed(2)} 秒</span><span class="row" style="gap:4px"><button class="sm" data-kfgo="${i}">跳過去</button><button class="sm danger" data-kfdel="${i}">刪除</button></span></div>`).join('');
  return `<div class="box"><b>關鍵影格</b> <span class="hint">讓位置、大小${keys.includes('opacity') ? '、透明度' : ''}隨時間變化</span>
    <div class="split" style="margin:8px 0"><button id="kfAdd" class="sm">◆ 在播放頭加關鍵影格</button>${c.kf?.length ? '<button id="kfClear" class="sm danger">清除全部</button>' : ''}</div>
    ${list || '<p class="hint" style="margin:0">做法：播放頭移到開頭按「加關鍵影格」，再移到後面調整上面的滑桿，就會自動加第二個並產生動畫。</p>'}
    ${tr.main ? `<div class="row" style="margin-top:8px;gap:4px"><span class="hint">快速套用：</span><button class="sm" data-kfq="in">慢慢放大</button><button class="sm" data-kfq="out">慢慢縮小</button><button class="sm" data-kfq="pan">左右平移</button></div>` : ''}</div>`;
}
function gradeBox(c) {
  const g = c.grade || {};
  return `<div class="box"><b>調色與風格濾鏡</b>
    <div class="looks" id="looks" style="margin-top:8px">${Object.entries(LOOKS).map(([k, L]) => `<button data-look="${k}" class="${(g.look || 'none') === k ? 'on' : ''}"><canvas width="90" height="120" data-lookcv="${k}"></canvas>${L.n}</button>`).join('')}</div>
    ${sl('b', '亮度', -0.5, 0.5, 0.01, g.b || 0, sgn, 'data-gkey')}${sl('c', '對比', -0.5, 0.5, 0.01, g.c || 0, sgn, 'data-gkey')}
    ${sl('s', '飽和度', -1, 1, 0.01, g.s || 0, sgn, 'data-gkey')}${sl('temp', '色溫（冷 ← → 暖）', -0.6, 0.6, 0.01, g.temp || 0, sgn, 'data-gkey')}
    ${sl('vig', '暗角', 0, 0.8, 0.01, g.vig || 0, pct, 'data-gkey')}
    <div class="split"><button id="gReset" class="sm">調色重設</button><button id="gAll" class="sm">套用到全部影片片段</button></div></div>`;
}
// 用目前畫面預覽每一種風格，方便並排比較
function renderLookPreviews(c) {
  const it = layout().find(i => i.c === c), el = it && elOf(it);
  $$('#props [data-lookcv]').forEach(cvs => {
    const g = cvs.getContext('2d'); g.fillStyle = '#111'; g.fillRect(0, 0, cvs.width, cvs.height);
    if (!el) return;
    const tmp = { ...c, grade: { ...(c.grade || {}), look: cvs.dataset.lookcv } };
    const vw = el.videoWidth, vh = el.videoHeight, s = Math.max(cvs.width / vw, cvs.height / vh);
    const G = gradeOf(tmp), f = filterStr(G);
    g.save(); if (f) g.filter = f; g.drawImage(el, (cvs.width - vw * s) / 2, (cvs.height - vh * s) / 2, vw * s, vh * s); g.restore();
    gradeOverlay(g, G, 0, 0, cvs.width, cvs.height);
  });
  if (!el) { const lk = $('#looks'); if (lk && !lk.dataset.hinted) { lk.dataset.hinted = 1; lk.insertAdjacentHTML('afterend', '<p class="hint">把播放頭移到這個片段上，就能看到每種風格的預覽。</p>'); } }
}
function renderProps() {
  const box = $('#props');
  if (sel?.type === 'trans') return renderTransProps(box);
  if (selIds().size > 1) return renderMultiProps(box);
  const c = selectedClip();
  if (!c) {
    box.innerHTML = `<h3>設定</h3><p class="hint">點時間軸上的片段或轉場方塊，可以在這裡調整。</p>
      <div class="box"><b>小技巧</b><p class="hint">
      • <b>主影片</b>：片段自動接在一起，中間的 <b>＋</b> 方塊加轉場<br>
      • <b>疊加軌</b>：素材拖上去＝子母畫面，可在預覽畫面直接拖位置<br>
      • <b>文字</b>：左邊「文字」分頁加價格、規格、重點標籤<br>
      • <b>音訊軌</b>：影片拖上去只用聲音；說話時配樂自動變小<br>
      • 片段可以上下拖到別的軌道<br>
      • 拖兩側白色把手修剪、<kbd>S</kbd> 分割、<kbd>⌘Z</kbd> 復原</p></div>`;
    return;
  }
  const tr = track(c.trackId), m = media(c.mediaId), tl = clipLocal(c);
  const v = key => +pv(c, key, tl).toFixed(3);
  let h;
  if (tr.kind === 'text') {
    h = `<h3>文字</h3>
      <div class="field"><label>內容（可以換行）</label><textarea id="pText" rows="2">${esc(c.text || '')}</textarea></div>
      <div class="box"><b>樣式</b><div class="tgrid" style="margin-top:6px">${Object.entries(TEXT_STYLES).map(([k, s]) => `<button data-style="${k}" class="${(c.style || 'plain') === k ? 'on' : ''}">${s.n}</button>`).join('')}</div>
        <div class="row" style="justify-content:space-between">${sl('size', '字級', 20, 160, 1, c.size || 56, SHOW.size).replace('class="field"', 'class="field" style="flex:1"')}
        <div class="field"><label>文字顏色</label><input type="color" data-key="color" value="${c.color || (TEXT_STYLES[c.style] || TEXT_STYLES.plain).color.slice(0, 7)}"></div></div></div>
      <div class="box"><b>動畫</b><div class="row" style="margin-top:6px">
        <div class="field" style="flex:1"><label>出現</label><select data-anim="in">${ANIM_IN.map(([k, n]) => `<option value="${k}"${(c.anim?.in || 'none') === k ? ' selected' : ''}>${n}</option>`).join('')}</select></div>
        <div class="field" style="flex:1"><label>消失</label><select data-anim="out">${ANIM_OUT.map(([k, n]) => `<option value="${k}"${(c.anim?.out || 'none') === k ? ' selected' : ''}>${n}</option>`).join('')}</select></div></div></div>
      <div class="box">${sl('x', '左右位置', 0, 1, 0.01, v('x'), none)}${sl('y', '上下位置', 0, 1, 0.01, v('y'), none)}${sl('scale', '縮放', 0.3, 3, 0.01, v('scale'), xx)}${sl('opacity', '不透明度', 0, 1, 0.01, v('opacity'), pct)}
        <p class="hint" style="margin:0">也可以直接在預覽畫面拖曳文字。</p></div>
      ${timeFields(c, true, true)}${kfBox(c, tr)}`;
  } else {
    h = `<h3>${tr.main ? '主影片片段' : tr.kind === 'video' ? '疊加畫面' : '聲音片段'}</h3>
      <div class="hint" style="margin-bottom:8px;word-break:break-all">${esc(m?.name || '')}${m?.type === 'video' && tr.kind === 'audio' ? '（只用聲音）' : ''}</div>`;
    h += timeFields(c, !tr.main, false);
    if (tr.main) {
      h += `<div class="box">${sl('cx', '畫面左右位置', 0, 1, 0.01, v('cx'), none)}${sl('cy', '畫面上下位置', 0, 1, 0.01, v('cy'), none)}
        ${sl('zoom', '放大', 1, 3, 0.01, v('zoom'), xx)}${sl('vol', '這段的音量', 0, 2, 0.05, c.vol ?? 1, pct)}
        <div class="split"><button id="pReset" class="sm">畫面位置重設</button><button id="pDetach" class="sm">分離音訊</button></div></div>
        ${kfBox(c, tr)}${speedBox(c)}${gradeBox(c)}
        <p class="hint">轉場：點時間軸上兩段影片中間的 ＋ 方塊。</p>`;
    } else if (tr.kind === 'video') {
      const pip = (c.mode || 'pip') === 'pip';
      h += `<div class="box"><div class="field"><label>顯示方式</label><select data-key="mode"><option value="pip"${pip ? ' selected' : ''}>子母畫面（小視窗）</option><option value="full"${!pip ? ' selected' : ''}>全畫面（蓋過主影片）</option></select></div>
        ${pip ? sl('ps', '大小', 0.15, 1, 0.01, v('ps'), pct) + sl('px', '左右位置', 0, 1, 0.01, v('px'), none) + sl('py', '上下位置', 0, 1, 0.01, v('py'), none)
          + `<label class="row"><input type="checkbox" data-key="border"${c.border ? ' checked' : ''}> 白色外框</label><label class="row" style="margin-bottom:8px"><input type="checkbox" data-key="round"${c.round !== false ? ' checked' : ''}> 圓角</label>` : ''}
        ${sl('opacity', '不透明度', 0.1, 1, 0.01, v('opacity'), pct)}${sl('fadeIn', '淡入', 0, 3, 0.1, c.fadeIn || 0, sec)}${sl('fadeOut', '淡出', 0, 3, 0.1, c.fadeOut || 0, sec)}
        ${sl('vol', '這段的音量', 0, 2, 0.05, c.vol ?? 1, pct)}
        <div class="split"><span class="hint">${pip ? '也可以在預覽畫面直接拖曳' : ''}</span><button id="pDetach" class="sm">分離音訊</button></div></div>
        ${kfBox(c, tr)}${speedBox(c)}${gradeBox(c)}`;
    } else {
      h += `<div class="box">${sl('vol', '音量', 0, 2, 0.05, c.vol ?? 1, pct)}${sl('fadeIn', '淡入', 0, 5, 0.1, c.fadeIn || 0, sec)}${sl('fadeOut', '淡出', 0, 5, 0.1, c.fadeOut || 0, sec)}
        <label class="row" style="margin-bottom:8px"><input type="checkbox" data-key="duck"${c.duck !== false ? ' checked' : ''}> 這段是配樂：有人說話時自動變小</label>
        <button id="pFill" class="sm" style="width:100%">重複接到影片結尾</button></div>${speedBox(c)}`;
    }
  }
  box.innerHTML = h;
  bindProps(c, tr);
  bindTimeFields(c);
  // 文字內容
  $('#pText')?.addEventListener('input', e => { soft(() => { c.text = e.target.value; }); renderTimeline(); });
  $$('#props [data-style]').forEach(b => b.onclick = () => mut(() => { c.style = b.dataset.style; delete c.color; }));
  // 變速
  $$('#props [data-speed]').forEach(b => b.onclick = () => {
    const nv = parseFloat(b.dataset.speed);
    if (c.mediaId && c.in + clen(c) * nv > mdur(c) + 0.01 && nv > spd(c)) { /* 加快只會變短，不會超出 */ }
    stop(); mut(() => { if (c.kf?.length) { const r = spd(c) / nv; c.kf.forEach(k => k.t *= r); } c.speed = nv; if (nv === 1) delete c.speed; if (c.start != null) placeFree(c); });
    toast(nv < 1 ? `已設成 ${nv}x 慢動作` : nv > 1 ? `已設成 ${nv}x 快轉` : '已恢復正常速度');
  });
  // 關鍵影格
  const keys = kfKeys(c, tr);
  if ($('#kfAdd')) $('#kfAdd').onclick = () => {
    const it = layout().find(i => i.c === c);
    if (!(T >= it.start && T <= it.end)) return toast('先把播放頭移到這個片段上', 'warn');
    mut(() => setKf(c, keys, T - it.start, {})); toast('已加關鍵影格。移動播放頭再調整滑桿，就會產生動畫');
  };
  if ($('#kfClear')) $('#kfClear').onclick = e => armed(e.target, () => mut(() => { delete c.kf; }), '再按一次清除');
  $$('#props [data-kfgo]').forEach(b => b.onclick = () => { const it = layout().find(i => i.c === c); seek(it.start + c.kf[+b.dataset.kfgo].t); });
  $$('#props [data-kfdel]').forEach(b => b.onclick = () => mut(() => { c.kf.splice(+b.dataset.kfdel, 1); if (!c.kf.length) delete c.kf; }));
  $$('#props [data-kfq]').forEach(b => b.onclick = () => {
    const L = clen(c), q = b.dataset.kfq, cx = c.cx ?? 0.5, cy = c.cy ?? 0.5;
    mut(() => {
      if (q === 'in') c.kf = [{ t: 0, cx, cy, zoom: 1 }, { t: L, cx, cy, zoom: 1.25 }];
      if (q === 'out') c.kf = [{ t: 0, cx, cy, zoom: 1.25 }, { t: L, cx, cy, zoom: 1 }];
      if (q === 'pan') c.kf = [{ t: 0, cx: 0.2, cy, zoom: 1.3 }, { t: L, cx: 0.8, cy, zoom: 1.3 }];
    });
    toast('已套用，按播放看看效果');
  });
  // 調色
  $$('#props [data-look]').forEach(b => b.onclick = () => mut(() => { c.grade = { ...(c.grade || {}), look: b.dataset.look }; }));
  if ($('#gReset')) $('#gReset').onclick = () => mut(() => { delete c.grade; });
  if ($('#gAll')) $('#gAll').onclick = e => armed(e.target, () => {
    mut(() => { for (const x of S.clips) if (x !== c && track(x.trackId)?.kind === 'video') x.grade = structuredClone(c.grade || {}); });
    toast('已把這個調色套用到全部影片片段');
  }, '會覆蓋其他片段的調色，再按一次');
  if ($('#looks')) renderLookPreviews(c);
  if ($('#pReset')) $('#pReset').onclick = () => mut(() => { delete c.cx; delete c.cy; delete c.zoom; delete c.kf; });
  if ($('#pDetach')) $('#pDetach').onclick = detachAudio;
  if ($('#pFill')) $('#pFill').onclick = () => fillToEnd(c);
}
function renderMultiProps(box) {
  const ids = selIds(), list = S.clips.filter(c => ids.has(c.id)), its = layout().filter(i => ids.has(i.c.id));
  const sum = its.reduce((a, i) => a + i.end - i.start, 0), withAudio = list.filter(c => c.mediaId);
  box.innerHTML = `<h3>已選取 ${list.length} 段</h3><p class="hint">合計 ${sum.toFixed(1)} 秒</p>
    <div class="box"><div class="split"><button id="mClear" class="sm">取消選取</button><button id="mDel" class="sm danger">🗑 刪除這 ${list.length} 段</button></div></div>
    ${withAudio.length ? `<div class="box"><b>一起調整</b>${sl('mvol', '音量', 0, 2, 0.05, withAudio[0].vol ?? 1, pct)}</div>` : ''}
    <div class="box"><b>多選小技巧</b><p class="hint">• <b>Shift＋點</b>：同一軌從上一段到這一段整排選起來<br>• <b>⌘＋點</b>：加選或取消某一段<br>• <b>在時間軸空白處拖曳</b>：框選<br>• <b>⌘A</b>：全選　<b>Esc</b>：取消選取<br>• 刪錯了按 <b>⌘Z</b> 復原</p></div>`;
  $('#mClear').onclick = () => { multi.clear(); sel = null; renderTimeline(); renderProps(); };
  $('#mDel').onclick = e => armed(e.target, deleteSel, `確定刪除 ${list.length} 段？再按一次`);
  $('#props [data-key="mvol"]')?.addEventListener('input', e => {
    const v = parseFloat(e.target.value);
    soft(() => withAudio.forEach(c => { c.vol = v; }));
    const b = $('#props [data-show="mvol"]'); if (b) b.textContent = pct(v);
  });
}
function renderTransProps(box) {
  const items = layout(), it = items.find(i => i.c.id === sel.id);
  if (!it || !it.idx) { sel = null; return renderProps(); }
  const prev = items.find(i => i.main && i.idx === it.idx - 1);
  const cur = it.c.trans?.type || 'none', dur = it.c.trans?.dur ?? 0.6;
  const maxD = Math.max(0.2, Math.min(it.end - it.start, prev.end - prev.start) / 2);
  box.innerHTML = `<h3>轉場</h3>
    <div class="hint" style="margin-bottom:8px">${esc(media(prev.c.mediaId)?.name || '')} → ${esc(media(it.c.mediaId)?.name || '')}</div>
    <div class="tgrid">${TRANS.map(([k, n]) => `<button data-t="${k}" class="${cur === k ? 'on' : ''}">${n}</button>`).join('')}</div>
    <div class="field"><label>轉場時間 <b id="tDurShow">${(+dur).toFixed(1)} 秒</b></label><input type="range" id="tDurR" min="0.2" max="${Math.min(2, maxD).toFixed(1)}" step="0.1" value="${Math.min(dur, maxD)}"></div>
    <p class="hint">轉場會讓前後兩段重疊一點點，所以影片總長會稍微變短。</p>
    <div class="split" style="margin-top:10px"><button id="tAll" class="sm">套用到所有片段之間</button><button id="tDel" class="sm danger">移除轉場</button></div>`;
  $$('#props [data-t]').forEach(b => b.onclick = () => {
    const k = b.dataset.t;
    mut(() => { if (k === 'none') delete it.c.trans; else it.c.trans = { type: k, dur: parseFloat($('#tDurR').value) || 0.6 }; });
    if (k !== 'none') seek(Math.max(0, layout().find(i => i.c === it.c).start - 0.6));
  });
  $('#tDurR').addEventListener('input', e => {
    const v = parseFloat(e.target.value); $('#tDurShow').textContent = v.toFixed(1) + ' 秒';
    if (!it.c.trans) return;
    soft(() => { it.c.trans.dur = v; }); renderTimeline();
  });
  $('#tAll').onclick = e => {
    if (cur === 'none') return toast('先選一種轉場，再套用到全部', 'warn');
    armed(e.target, () => {
      mut(() => { S.clips.filter(c => c.trackId === mainTrack().id).forEach((c, i) => { if (i > 0) c.trans = { ...it.c.trans }; }); });
      toast('已套用到所有片段之間');
    }, '會覆蓋其他轉場，再按一次');
  };
  $('#tDel').onclick = () => mut(() => { delete it.c.trans; });
}

// ================= 左側面板 =================
function showTab(t) {
  $$('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === t));
  $$('.pane').forEach(p => p.classList.toggle('show', p.id === 'p-' + t));
}
$$('#tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));
$('#textPresets').innerHTML = TEXT_PRESETS.map((p, i) => `<button data-tp="${i}">＋ ${p.n}</button>`).join('');
$('#textPresets').addEventListener('click', e => { const b = e.target.closest('[data-tp]'); if (b) addText(TEXT_PRESETS[+b.dataset.tp]); });

function renderMedia() {
  $('#mediaList').innerHTML = S.media.map(m => `
    <div class="mcard" data-id="${m.id}" draggable="true" title="可以直接拖到時間軸的任何一條軌道">
      <div class="th" style="${m.thumb ? `background-image:url(${m.thumb})` : ''}">${m.type === 'audio' ? '♪' : ''}</div>
      <div style="min-width:0">
        <div class="nm" title="${esc(m.name)}">${esc(m.name)}</div>
        <div class="meta">${m.type === 'audio' ? '音樂' : `影片 ${m.w}×${m.h}`} · ${fmt(m.duration)} ${m.transcript ? '· 已辨識字幕' : ''}</div>
        ${m.type === 'video' ? `<div class="row" style="margin-top:4px;gap:4px"><button class="sm" data-act="main">＋ 主影片</button><button class="sm" data-act="pip">＋ 子母畫面</button></div>` : ''}
        <div class="split" style="margin-top:4px">
          <button class="sm" data-act="music">${m.type === 'video' ? '聲音當配樂' : '＋ 當配樂'}</button>
          <button class="sm danger" data-act="rm">移除</button>
        </div>
      </div>
    </div>`).join('');
  const vids = S.media.filter(m => m.type === 'video');
  const fill = (el, list, empty) => { const keep = el.value; el.innerHTML = list.map(m => `<option value="${m.id}">${m.type === 'audio' ? '♪ ' : '🎬 '}${esc(m.name)}（${fmt(m.duration)}）</option>`).join('') || `<option value="">${empty}</option>`; if ([...el.options].some(o => o.value === keep)) el.value = keep; };
  fill($('#hlSrc'), vids, '（先匯入影片）');
  fill($('#musicSrc'), [...S.media.filter(m => m.type === 'audio'), ...vids], '（先匯入影片或音樂）');
}
$('#mediaList').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const id = b.closest('.mcard').dataset.id, m = media(id);
  if (b.dataset.act === 'main') { placeMedia(m, mainTrack(), Infinity); toast('已接到主影片最後面'); }
  if (b.dataset.act === 'pip') { placeMedia(m, 'overlay', T); toast(`已從 ${fmt(T)} 開始疊加子母畫面，可在預覽畫面拖曳位置`); }
  if (b.dataset.act === 'music') addMusic(m, false);
  if (b.dataset.act === 'rm') {
    const used = S.clips.filter(c => c.mediaId === id).length;
    armed(b, () => removeMedia(id), used ? `會刪掉 ${used} 個片段，再按一次` : '再按一次移除');
  }
});
$('#mediaList').addEventListener('dragstart', e => {
  const card = e.target.closest('.mcard'); if (!card) return;
  e.dataTransfer.setData('application/x-media', card.dataset.id); e.dataTransfer.effectAllowed = 'copy';
});

function renderSettings() {
  const st = S.set;
  st.duck = st.duck || { on: true, level: 0.35 };
  $('#tTitle').value = st.title.text; $('#tSub').value = st.title.sub; $('#tDur').value = st.title.dur; $('#tColor').value = st.title.color;
  $('#tWm').value = st.watermark;
  $('#subStyle').value = st.sub.style || 'box'; $('#subHl').value = st.sub.hl || '#ffd23f'; $('#subSize').value = st.sub.size; $('#subColor').value = st.sub.color; $('#subPos').value = st.sub.pos; $('#subBox').checked = st.sub.box;
  $('#origVol').value = st.origVol; $('#vOrig').textContent = Math.round(st.origVol * 100) + '%';
  $('#duckOn').checked = st.duck.on; $('#duckLevel').value = st.duck.level; $('#vDuck').textContent = Math.round(st.duck.level * 100) + '%';
  $('#fit').value = st.fit; $('#monitor').checked = st.monitor;
  $$('#ratioBtns button').forEach(b => b.classList.toggle('on', b.dataset.r === st.ratio));
}
const bindInput = (id, set, ev = 'input') => $('#' + id).addEventListener(ev, e => {
  const el = e.target; const v = el.tagName === 'SELECT' ? el.value : el.type === 'checkbox' ? el.checked : (el.type === 'range' || el.type === 'number') ? parseFloat(el.value) : el.value;
  if (typeof v === 'number' && isNaN(v)) return;
  soft(() => set(v));
  if (id === 'origVol') $('#vOrig').textContent = Math.round(v * 100) + '%';
  if (id === 'duckLevel') $('#vDuck').textContent = Math.round(v * 100) + '%';
});
bindInput('tTitle', v => S.set.title.text = v); bindInput('tSub', v => S.set.title.sub = v);
bindInput('tDur', v => S.set.title.dur = clamp(v, 0.5, 30)); bindInput('tColor', v => S.set.title.color = v);
bindInput('tWm', v => S.set.watermark = v);
bindInput('subSize', v => S.set.sub.size = v); bindInput('subColor', v => S.set.sub.color = v);
bindInput('subPos', v => S.set.sub.pos = v); bindInput('subStyle', v => S.set.sub.style = v, 'change'); bindInput('subHl', v => S.set.sub.hl = v); bindInput('subBox', v => S.set.sub.box = v, 'change');
bindInput('origVol', v => S.set.origVol = v);
bindInput('duckOn', v => S.set.duck.on = v, 'change'); bindInput('duckLevel', v => S.set.duck.level = v);
bindInput('monitor', v => S.set.monitor = v, 'change');
$('#fit').addEventListener('change', e => mut(() => S.set.fit = e.target.value));
$$('#ratioBtns button').forEach(b => b.onclick = () => mut(() => S.set.ratio = b.dataset.r));
$('#btnTemplate').onclick = () => {
  mut(() => { S.set.ratio = '9:16'; S.set.fit = 'blur'; S.set.title.dur = Math.max(S.set.title.dur, 3); S.set.sub.box = true; S.set.sub.size = 44; S.set.sub.pos = 0.8; });
  toast('已套用：9:16 直式、模糊背景、開頭字卡 3 秒。記得填商品名稱！');
  $('#tTitle').focus();
};
$('#btnAddMusic').onclick = () => {
  const m = media($('#musicSrc').value); if (!m) return toast('先匯入影片或音樂', 'warn');
  addMusic(m, $('#musicMuteMain').checked);
};

// ================= AI 字幕 =================
let toTW = s => s;
import('https://cdn.jsdelivr.net/npm/opencc-js@1.4.2/dist/esm/full.js')
  .then(m => { toTW = m.default.Converter({ from: 'cn', to: 'tw' }); })
  .catch(() => console.warn('簡轉繁元件載入失敗'));

async function getPCM(m) {
  if (PCM.has(m.id)) return PCM.get(m.id);
  const buf = await m.file.arrayBuffer();
  const ac = new AudioContext();
  let audio;
  try { audio = await ac.decodeAudioData(buf); } finally { ac.close(); }
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(audio.duration * 16000)), 16000);
  const src = off.createBufferSource(); src.buffer = audio; src.connect(off.destination); src.start();
  const r = await off.startRendering();
  const pcm = r.getChannelData(0);
  PCM.set(m.id, pcm);
  return pcm;
}
let worker = null, asrBusy = false;
function transcribe(pcm, model, language, onStatus) {
  return new Promise((res, rej) => {
    if (!worker) worker = new Worker('whisper-worker.js', { type: 'module' });
    const files = {};
    worker.onmessage = e => {
      const d = e.data;
      if (d.type === 'status') onStatus(d.text);
      else if (d.type === 'progress') {
        const p = d.p;
        if (p.status === 'progress' && p.total > 1e6) { files[p.file] = p; const arr = Object.values(files); const done = arr.reduce((a, x) => a + x.loaded, 0), all = arr.reduce((a, x) => a + x.total, 0); onStatus(`下載模型 ${(done / 1e6).toFixed(0)} / ${(all / 1e6).toFixed(0)} MB（只有第一次需要）`); }
      }
      else if (d.type === 'done') res(d);
      else if (d.type === 'error') rej(new Error(d.message));
    };
    worker.onerror = e => { rej(new Error(e.message || '辨識元件載入失敗，請確認網路連線')); worker = null; };
    const copy = pcm.slice();
    worker.postMessage({ type: 'run', audio: copy, model, language }, [copy.buffer]);
  });
}
const JUNK = /Amara|不吝|點點欄目|点点栏目|订阅|訂閱|打赏|打賞|明镜|明鏡|索兰娅|字幕由|字幕志愿|请不吝|請不吝/;
const BRACKET = /^\s*([\(\[（【「].*[\)\]）】」]|[\s♪♫…\.。，,!！?？-]+)\s*$/;
$('#btnASR').onclick = async () => {
  if (PUBLIC) return toast('這個版本不提供 AI 辨識，請用手動輸入或貼講稿', 'warn');
  if (asrBusy) return;
  const ids = [...new Set(S.clips.filter(c => c.mediaId && track(c.trackId)?.kind === 'video').map(c => c.mediaId))].filter(id => media(id)?.type === 'video');
  if (!ids.length) return toast('時間軸上還沒有影片', 'warn');
  const todo = ids.map(media).filter(m => !m.transcript);
  if (!todo.length) { buildSubsConfirm(); return; }
  asrBusy = true; const btn = $('#btnASR'); btn.disabled = true;
  const st = $('#asrStatus'), t0 = Date.now();
  const model = $('#asrModel').value, lang = $('#asrLang').value;
  try {
    for (const [k, m] of todo.entries()) {
      const pre = `(${k + 1}/${todo.length}) ${m.name}：`;
      st.textContent = pre + '讀取聲音…';
      let pcm;
      try { pcm = await getPCM(m); } catch (e) { toast(`「${m.name}」讀不到聲音，略過`, 'warn'); continue; }
      const out = await transcribe(pcm, model, lang, txt => { st.textContent = pre + txt + `（已經過 ${Math.round((Date.now() - t0) / 1000)} 秒）`; });
      m.transcript = out.chunks
        .map(c => ({ s: c.timestamp[0] ?? 0, e: c.timestamp[1] ?? m.duration, text: (lang === 'english' ? c.text : toTW(c.text)).trim() }))
        .filter(c => c.text && !JUNK.test(c.text) && !BRACKET.test(c.text) && c.e > c.s);
    }
    st.textContent = `辨識完成，花了 ${Math.round((Date.now() - t0) / 1000)} 秒。`;
    const had = S.subs.length;
    buildSubs();
    toast(had ? '字幕已重新產生，原本的字幕被取代了，按 ⌘Z 可以還原' : '字幕已產生，可以在左邊逐句修改', had ? 'warn' : 'info', 6000);
  } catch (e) {
    st.textContent = '辨識失敗：' + e.message;
    toast('辨識失敗：' + e.message, 'err', 8000);
  } finally { asrBusy = false; btn.disabled = false; renderMedia(); }
};
function maxChars() { return { '9:16': 14, '4:5': 16, '1:1': 16, '16:9': 22 }[S.set.ratio] || 16; }
function splitSub(start, end, text) {
  const max = maxChars();
  text = text.replace(/\s+/g, ' ').trim();
  if ([...text].length <= max) return [{ start, end, text: text.replace(/[，,。、]$/, '') }];
  const parts = text.split(/(?<=[，,。！？!?；;、])\s*/).filter(Boolean);
  const out = [];
  for (const p of parts) {
    const ch = [...p];
    if (ch.length <= max) out.push(p);
    else { const n = Math.ceil(ch.length / max), sz = Math.ceil(ch.length / n); for (let i = 0; i < ch.length; i += sz) out.push(ch.slice(i, i + sz).join('')); }
  }
  const merged = [];
  for (const p of out) { if (merged.length && [...merged[merged.length - 1] + p].length <= max) merged[merged.length - 1] += p; else merged.push(p); }
  const totalLen = merged.reduce((a, p) => a + [...p].length, 0);
  let t = start;
  return merged.map(p => { const d = (end - start) * [...p].length / totalLen; const r = { start: t, end: t + d, text: p.replace(/[，,。、]$/, '') }; t += d; return r; });
}
function buildSubs() {
  const out = [];
  for (const r of layout().filter(i => i.main)) {
    const m = media(r.c.mediaId); if (!m?.transcript) continue;
    const sp = spd(r.c);
    for (const ch of m.transcript) {
      const s = Math.max(ch.s, r.c.in), e = Math.min(ch.e, r.c.out);
      if (e - s < 0.25) continue;
      out.push(...splitSub(r.start + (s - r.c.in) / sp, r.start + (e - r.c.in) / sp, ch.text));
    }
  }
  if (!out.length) return toast('主影片的片段範圍裡沒有辨識到說話內容', 'warn');
  mut(() => { S.subs = out; });
}
function buildSubsConfirm() {
  if (!S.subs.length) return buildSubs();
  armed($('#btnSubRebuild'), () => buildSubs(), '會蓋掉手改的字幕，再按一次');
  toast('影片都已辨識過。要依目前剪輯重排字幕，請按「依目前剪輯重排字幕」（會覆蓋手動修改）', 'warn', 6000);
}
$('#btnSubRebuild').onclick = e => {
  if (!S.media.some(m => m.transcript)) return toast('還沒辨識過，請先按「開始辨識」', 'warn');
  armed(e.target, () => buildSubs(), '會蓋掉手改的字幕，再按一次');
};
$('#btnSubAdd').onclick = () => {
  mut(() => { S.subs.push({ start: T, end: T + 2, text: '新字幕' }); S.subs.sort((a, b) => a.start - b.start); });
};
$('#btnSubClear').onclick = e => { if (!S.subs.length) return; armed(e.target, () => mut(() => { S.subs = []; }), '再按一次清空'); };
const srtTime = t => { const ms = Math.round(t * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}`; };
$('#btnSrt').onclick = () => {
  if (!S.subs.length) return toast('還沒有字幕', 'warn');
  const txt = S.subs.map((s, i) => `${i + 1}\n${srtTime(s.start)} --> ${srtTime(s.end)}\n${s.text}\n`).join('\n');
  download(new Blob([txt], { type: 'text/plain;charset=utf-8' }), (S.set.title.text || '字幕') + (ONLINE ? '_srt字幕.txt' : '.srt'));
};
function renderSubs() {
  $('#subList').innerHTML = S.subs.length ? S.subs.map((s, i) => `
    <div class="subrow" data-i="${i}">
      <div class="split"><span class="tm" data-act="go">${fmt(s.start)} → ${fmt(s.end)}</span>
        <span class="row" style="gap:4px"><button class="sm" data-act="start" title="起點設為播放頭位置">起點←播放頭</button><button class="sm" data-act="end" title="終點設為播放頭位置">終點←播放頭</button></span></div>
      <textarea data-act="txt" rows="1">${esc(s.text)}</textarea>
      <div class="split"><span></span><button class="sm danger" data-act="del">刪除這句</button></div>
    </div>`).join('') : '<p class="hint">還沒有字幕。按上面「開始辨識」自動產生，或手動加一句。</p>';
}
function highlightSubRow() {
  const s = curSub(); const i = s ? S.subs.indexOf(s) : -1;
  $$('#subList .subrow').forEach(r => r.classList.toggle('cur', +r.dataset.i === i));
}
$('#subList').addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const i = +b.closest('.subrow').dataset.i, s = S.subs[i];
  if (b.dataset.act === 'go') seek(s.start + 0.01);
  if (b.dataset.act === 'start') { if (T >= s.end) return toast('起點不能晚於終點', 'warn'); mut(() => { s.start = T; }); }
  if (b.dataset.act === 'end') { if (T <= s.start) return toast('終點不能早於起點', 'warn'); mut(() => { s.end = T; }); }
  if (b.dataset.act === 'del') armed(b, () => mut(() => { S.subs.splice(i, 1); }), '再按一次刪除');
});
$('#subList').addEventListener('input', e => {
  if (e.target.dataset.act !== 'txt') return;
  const i = +e.target.closest('.subrow').dataset.i;
  soft(() => { S.subs[i].text = e.target.value; });
  renderTimeline();
});

// ================= 音訊分析：精華與節拍 =================
function fftMag(re, im, N, out) {
  for (let i = 1, j = 0; i < N; i++) {
    let bit = N >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= N; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), half = len >> 1;
    for (let i = 0; i < N; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k, b = a + half;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
  for (let k = 0; k < N / 2; k++) out[k] = Math.log1p(10 * Math.hypot(re[k], im[k]));
}
function analyzeAudio(x, sr = 16000) {
  const N = 512, hop = 320, fps = sr / hop;
  const n = Math.max(0, Math.floor((x.length - N) / hop) + 1);
  const rms = new Float32Array(n), flux = new Float32Array(n);
  const win = new Float32Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
  const re = new Float32Array(N), im = new Float32Array(N);
  let prev = new Float32Array(N / 2), cur = new Float32Array(N / 2);
  for (let f = 0; f < n; f++) {
    const o = f * hop; let s = 0;
    for (let i = 0; i < N; i++) { const v = x[o + i]; s += v * v; re[i] = v * win[i]; im[i] = 0; }
    rms[f] = Math.sqrt(s / N);
    fftMag(re, im, N, cur);
    let fl = 0; for (let k = 1; k < N / 2; k++) { const d = cur[k] - prev[k]; if (d > 0) fl += d; }
    flux[f] = fl; const t = prev; prev = cur; cur = t;
  }
  return { fps, rms, flux, n };
}
function trackBeats(flux, fps) {
  const n = flux.length; if (n < fps * 4) return { bpm: 0, beats: [] };
  const w = Math.round(fps * 0.5), P = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) P[i + 1] = P[i] + flux[i];
  const o = new Float32Array(n); let sd = 0;
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - w), b = Math.min(n, i + w + 1); o[i] = Math.max(0, flux[i] - (P[b] - P[a]) / (b - a)); sd += o[i] * o[i]; }
  sd = Math.sqrt(sd / n) || 1; for (let i = 0; i < n; i++) o[i] /= sd;
  const m = Math.min(n, Math.round(fps * 120)), lo = Math.floor(fps * 60 / 200), hi = Math.ceil(fps * 60 / 60), ac = [];
  let best = -1, bl = 0;
  for (let lag = lo; lag <= hi; lag++) {
    let s = 0; for (let i = lag; i < m; i++) s += o[i] * o[i - lag];
    ac[lag] = s; const bpm = 60 * fps / lag, wt = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.9, 2));
    if (s * wt > best) { best = s * wt; bl = lag; }
  }
  let per = bl;
  if (ac[bl - 1] != null && ac[bl + 1] != null) { const a = ac[bl - 1], b = ac[bl], c = ac[bl + 1], d = a - 2 * b + c; if (d < 0) per = bl + 0.5 * (a - c) / d; }
  const score = new Float32Array(n), back = new Int32Array(n).fill(-1), alpha = 60;
  for (let i = 0; i < n; i++) {
    let bs = -Infinity, bj = -1;
    const j0 = Math.max(0, Math.floor(i - 2 * per)), j1 = Math.floor(i - per / 2);
    for (let j = j0; j <= j1; j++) { const r = Math.log((i - j) / per); const s = score[j] - alpha * r * r; if (s > bs) { bs = s; bj = j; } }
    score[i] = o[i] + (bj >= 0 ? Math.max(bs, 0) : 0); back[i] = bj >= 0 && bs > 0 ? bj : -1;
  }
  let i = n - 1, bsc = -Infinity;
  for (let k = Math.max(0, n - Math.ceil(per)); k < n; k++) if (score[k] > bsc) { bsc = score[k]; i = k; }
  const beats = []; while (i >= 0) { beats.push(i / fps); i = back[i]; }
  beats.reverse();
  return { bpm: 60 * fps / per, beats };
}
async function getAnalysis(m) {
  if (m.analysis) return m.analysis;
  const pcm = await getPCM(m);
  await sleep(30);
  const an = analyzeAudio(pcm);
  m.analysis = { ...an, ...trackBeats(an.flux, an.fps) };
  return m.analysis;
}
const nearest = (arr, t) => { let b = arr[0], d = Infinity; for (const x of arr) { const dd = Math.abs(x - t); if (dd < d) { d = dd; b = x; } } return b; };
function findHighlights(an, dur, len, count, useBeat) {
  const { rms, flux, fps, n } = an;
  const pctl = (a, p) => { const s = Float32Array.from(a).sort(); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
  const db = Float32Array.from(rms, v => 20 * Math.log10(v + 1e-6));
  const lo = pctl(db, 0.1), hi = pctl(db, 0.98), fhi = pctl(flux, 0.98) || 1;
  const sw = Math.round(fps / 2), Pf = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) Pf[i + 1] = Pf[i] + clamp(flux[i] / fhi, 0, 1);
  const sc = new Float32Array(n);
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - sw), b = Math.min(n, i + sw + 1); sc[i] = 0.6 * clamp((db[i] - lo) / (hi - lo || 1), 0, 1) + 0.4 * (Pf[b] - Pf[a]) / (b - a); }
  const W = Math.round(len * fps), P = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) P[i + 1] = P[i] + sc[i];
  const picks = [];
  if (W >= n) picks.push({ s: 0, e: dur, score: P[n] / Math.max(1, n) });
  else {
    const gap = Math.round(fps), step = Math.max(1, Math.round(fps / 4));
    for (let k = 0; k < count; k++) {
      let best = -1, bi = -1;
      for (let i = 0; i + W <= n; i += step) {
        if (picks.some(p => i < p.i + W + gap && i + W + gap > p.i)) continue;
        const v = (P[i + W] - P[i]) / W; if (v > best) { best = v; bi = i; }
      }
      if (bi < 0) break;
      picks.push({ i: bi, s: bi / fps, e: (bi + W) / fps, score: best });
    }
  }
  if (useBeat && an.beats.length > 4) {
    for (const p of picks) {
      const s = nearest(an.beats, p.s); let e = nearest(an.beats, s + len);
      if (e - s < len * 0.6) e = s + len;
      p.s = s; p.e = Math.min(dur, e);
    }
  }
  picks.forEach(p => { p.s = clamp(p.s, 0, dur - 0.3); p.e = clamp(p.e, p.s + 0.3, dur); });
  picks.sort((a, b) => a.s - b.s);
  return { picks, curve: sc };
}
let hlPicks = null, hlMedia = null;
$('#btnHL').onclick = async () => {
  const m = media($('#hlSrc').value); if (!m) return toast('先匯入影片', 'warn');
  const len = clamp(parseFloat($('#hlLen').value) || 15, 2, 600), count = clamp(parseInt($('#hlCount').value) || 1, 1, 8);
  if (len * count > m.duration * 0.95) toast(`影片只有 ${m.duration.toFixed(0)} 秒，${count} 段 × ${len} 秒太長，會盡量挑`, 'warn');
  const btn = $('#btnHL'); btn.disabled = true; btn.textContent = '分析中…（長影片要等一下）';
  try {
    const an = await getAnalysis(m);
    const { picks, curve } = findHighlights(an, m.duration, len, count, $('#hlBeat').checked);
    hlPicks = picks; hlMedia = m;
    drawHL(curve, an, m.duration, picks);
    $('#hlInfo').innerHTML = `${an.bpm ? `偵測速度約 <b>${Math.round(an.bpm)} BPM</b>。` : ''}挑出 ${picks.length} 段：` +
      picks.map((p, i) => `<br>第 ${i + 1} 段 ${fmt(p.s)} → ${fmt(p.e)}（${(p.e - p.s).toFixed(1)} 秒）`).join('');
    $('#hlResult').style.display = 'block';
  } catch (e) { toast('分析失敗：' + e.message + '（影片可能沒有聲音）', 'err', 7000); }
  finally { btn.disabled = false; btn.textContent = '分析精華'; }
};
function drawHL(curve, an, dur, picks) {
  const c = $('#hlGraph'), g = c.getContext('2d'), W = c.width, H = c.height;
  g.clearRect(0, 0, W, H);
  g.fillStyle = 'rgba(34,195,166,.25)';
  for (const p of picks) g.fillRect(p.s / dur * W, 0, (p.e - p.s) / dur * W, H);
  const step = Math.max(1, Math.floor(curve.length / W));
  g.beginPath(); g.strokeStyle = '#22c3a6'; g.lineWidth = 2;
  for (let x = 0; x < W; x++) {
    const i = Math.floor(x / W * curve.length); let v = 0;
    for (let k = 0; k < step; k++) v = Math.max(v, curve[i + k] || 0);
    const y = H - 6 - v * (H - 12); x ? g.lineTo(x, y) : g.moveTo(x, y);
  }
  g.stroke();
  g.fillStyle = '#ffd23f'; g.font = 'bold 22px sans-serif';
  picks.forEach((p, i) => g.fillText(String(i + 1), p.s / dur * W + 6, 26));
}
function addHL(replace) {
  if (!hlPicks?.length) return;
  stop();
  mut(() => {
    const main = mainTrack().id;
    const clips = hlPicks.map(p => ({ id: uid(), trackId: main, mediaId: hlMedia.id, in: p.s, out: p.e }));
    const mains = replace ? [] : S.clips.filter(c => c.trackId === main);
    S.clips = [...mains, ...clips, ...S.clips.filter(c => c.trackId !== main)];
  });
  seek(replace ? 0 : T);
  toast(`已${replace ? '把主影片換成' : '加入'} ${hlPicks.length} 段精華（可按 ⌘Z 復原）`);
}
$('#btnHLReplace').onclick = e => armed(e.target, () => addHL(true), '會清掉主影片片段，再按一次');
$('#btnHLAppend').onclick = () => addHL(false);

$('#btnBeatSnap').onclick = async () => {
  const sc = selectedClip();
  const auds = sc && track(sc.trackId).kind === 'audio' ? [sc] : S.clips.filter(c => track(c.trackId)?.kind === 'audio');
  if (!auds.length) return toast('音訊軌上還沒有配樂', 'warn');
  if (!S.clips.some(c => c.trackId === mainTrack().id)) return toast('主影片是空的', 'warn');
  const btn = $('#btnBeatSnap'); btn.disabled = true; btn.textContent = '分析配樂節拍中…';
  try {
    const beats = []; let bpm = 0;
    for (const c of auds) {
      const an = await getAnalysis(media(c.mediaId)); bpm = bpm || an.bpm / spd(c) * 1;
      for (const b of an.beats) if (b >= c.in && b <= c.out) beats.push((c.start || 0) + (b - c.in) / spd(c));
    }
    if (beats.length < 8) return toast('配樂偵測不到穩定節拍', 'warn');
    beats.sort((a, b) => a - b);
    let changedN = 0;
    mut(() => {
      for (const c of S.clips.filter(x => x.trackId === mainTrack().id)) {
        const it = layout().find(i => i.c === c), md = mdur(c), sp = spd(c);
        const cands = beats.filter(b => b > it.start + 0.6 && c.in + (b - it.start) * sp <= md);
        if (!cands.length) continue;
        const out = c.in + (nearest(cands, it.end) - it.start) * sp;
        if (Math.abs(out - c.out) > 0.01) changedN++;
        c.out = out;
      }
    });
    toast(`配樂約 ${Math.round(bpm)} BPM，已調整 ${changedN} 個片段對齊節拍（可按 ⌘Z 復原）`);
  } catch (e) { toast('分析失敗：' + e.message, 'err'); }
  finally { btn.disabled = false; btn.textContent = '讓片段對齊配樂節拍'; }
};

// ================= 自動剪掉停頓（參考 auto-editor 的做法） =================
function autoThr(db) {
  const s = Float32Array.from(db).sort(), q = p => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  const floor = q(0.1), loud = q(0.9);
  return clamp(floor + (loud - floor) * 0.3, -55, -20);
}
$('#btnSil').onclick = async () => {
  const sc = selectedClip(), main = mainTrack();
  const targets = $('#silSel').checked ? (sc && sc.trackId === main.id ? [sc] : []) : S.clips.filter(c => c.trackId === main.id);
  if (!targets.length) return toast($('#silSel').checked ? '先點選一個主影片片段' : '主影片是空的', 'warn');
  const minSil = clamp(parseFloat($('#silMin').value) || 0.6, 0.2, 5), pad = clamp(parseFloat($('#silPad').value) || 0, 0, 1), mode = $('#silThr').value;
  const btn = $('#btnSil'); btn.disabled = true; btn.textContent = '分析聲音中…';
  const plan = []; let cutSec = 0, runsN = 0;
  try {
    for (const c of targets) {
      let an; try { an = await getAnalysis(media(c.mediaId)); } catch (e) { toast(`「${media(c.mediaId)?.name}」讀不到聲音，略過`, 'warn'); continue; }
      const db = Float32Array.from(an.rms, v => 20 * Math.log10(v + 1e-6)), thr = mode === 'auto' ? autoThr(db) : +mode, fps = an.fps;
      const f0 = Math.floor(c.in * fps), f1 = Math.min(an.n, Math.ceil(c.out * fps));
      const runs = []; let a = null;
      for (let f = f0; f <= f1; f++) {
        const quiet = f < f1 && db[f] < thr;
        if (quiet && a == null) a = f; if (!quiet && a != null) { if ((f - a) / fps >= minSil) runs.push([a / fps, f / fps]); a = null; }
      }
      // 停頓前後各保留一點，聽起來比較自然；影片開頭結尾的停頓整段剪掉
      const cuts = runs.map(([x, y]) => [x <= c.in + 0.01 ? c.in : x + pad, y >= c.out - 0.01 ? c.out : y - pad]).filter(([x, y]) => y - x > 0.05);
      if (!cuts.length) continue;
      const segs = []; let p0 = c.in;
      for (const [x, y] of cuts) { if (x - p0 >= 0.15) segs.push([p0, x]); p0 = y; }
      if (c.out - p0 >= 0.15) segs.push([p0, c.out]);
      if (!segs.length) continue;
      const kept = segs.reduce((s, [x, y]) => s + y - x, 0);
      cutSec += (c.out - c.in - kept) / spd(c); runsN += cuts.length;
      plan.push({ c, segs });
    }
    if (!plan.length) { $('#silInfo').textContent = '沒有找到明顯的停頓。可以把「多安靜算停頓」改成「嚴格」再試一次。'; return toast('沒有找到明顯的停頓', 'warn'); }
    stop();
    mut(() => {
      for (const { c, segs } of plan) {
        const idx = S.clips.indexOf(c);
        const pieces = segs.map(([x, y], i) => { const n = { ...structuredClone(c), id: i ? uid() : c.id, in: x, out: y }; if (i) delete n.trans; if (segs.length > 1) delete n.kf; return n; });
        S.clips.splice(idx, 1, ...pieces);
      }
    });
    seek(0);
    const msg = `剪掉 ${runsN} 段停頓，共 ${cutSec.toFixed(1)} 秒`;
    $('#silInfo').textContent = msg + '。不滿意可以按 ⌘Z 復原，或調整設定再試。' + (S.subs.length ? '字幕可到「AI 字幕」按「依目前剪輯重排字幕」重新對齊。' : '');
    toast(msg + '（可按 ⌘Z 復原）');
  } finally { btn.disabled = false; btn.textContent = '分析並剪掉停頓'; }
};

// ================= 錄旁白 =================
let voRec = null;
async function toggleVO() {
  if (voRec) { if (voRec.state !== 'inactive') voRec.stop(); return; }
  if (ONLINE) return toast('線上版不能使用麥克風，請用電腦上的版本錄旁白', 'warn', 6000);
  if (!S.clips.length) return toast('先匯入影片，再邊看邊錄旁白', 'warn');
  if (!navigator.mediaDevices?.getUserMedia) return toast('這個瀏覽器不支援錄音', 'err');
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
  catch (e) { return toast('無法使用麥克風：請在瀏覽器網址列旁允許麥克風後再試', 'err', 7000); }
  const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find(m => MediaRecorder.isTypeSupported(m));
  const r = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined), ch = [];
  r.ondataavailable = e => { if (e.data.size) ch.push(e.data); };
  voRec = r; setVOBtn(true);
  for (const n of [3, 2, 1]) { toast(`${n}…`, 'info', 900); await sleep(1000); if (voRec !== r) return; }
  ensureAC(); const mon = monitor.gain.value; if ($('#voMute').checked) monitor.gain.value = 0;
  if (T >= total() - 0.1) T = 0;
  await play();
  const t0 = T; r.start(250);
  toast('錄音中…再按一次「停止」結束', 'info', 3000);
  onEnd = () => { if (r.state !== 'inactive') r.stop(); };
  r.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    stop(); monitor.gain.value = mon; onEnd = null; voRec = null; setVOBtn(false);
    if (!ch.length) return toast('沒有錄到聲音', 'warn');
    const type = (r.mimeType || mime || 'audio/webm').split(';')[0], ext = type.includes('mp4') ? 'm4a' : 'webm';
    const now = new Date(), stamp = `${now.getHours()}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const file = new File(ch, `旁白_${stamp}.${ext}`, { type });
    try { await addMedia(file, false); } catch (e) { return toast('錄音存檔失敗：' + e.message, 'err'); }
    const m = S.media[S.media.length - 1];
    mut(() => { const tr = freeTrackOf('audio', t0, t0 + m.duration); const c = { id: uid(), trackId: tr.id, mediaId: m.id, start: t0, in: 0, out: m.duration, duck: false }; S.clips.push(c); placeFree(c); (multi.clear(), sel = { type: 'clip', id: c.id }); });
    toast(`旁白已放到音訊軌（${m.duration.toFixed(1)} 秒），配樂會自動避讓`);
  };
}
function setVOBtn(on) { for (const id of ['#btnVO', '#btnVO2']) { const b = $(id); if (!b) continue; b.classList.toggle('rec', on); b.textContent = on ? '■ 停止錄音' : (id === '#btnVO' ? '🎙 開始錄旁白' : '🎙 錄音'); } }
$('#btnVO').onclick = toggleVO; $('#btnVO2').onclick = toggleVO;

// ================= 一鍵帶貨包裝 =================
// 自己合成的提示音效（不用任何外部音效素材）
function wavFile(buf, name) {
  const d = buf.getChannelData(0), n = d.length, ab = new ArrayBuffer(44 + n * 2), v = new DataView(ab);
  const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, buf.sampleRate, true); v.setUint32(28, buf.sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, clamp(d[i], -1, 1) * 0x7fff, true);
  return new File([ab], name, { type: 'audio/wav' });
}
async function makeSfx() {
  const sr = 44100, off = new OfflineAudioContext(1, Math.round(sr * 0.4), sr);
  const o = off.createOscillator(), g = off.createGain();
  o.type = 'sine'; o.frequency.setValueAtTime(700, 0); o.frequency.exponentialRampToValueAtTime(1500, 0.07);
  g.gain.setValueAtTime(0.0001, 0); g.gain.exponentialRampToValueAtTime(0.5, 0.01); g.gain.exponentialRampToValueAtTime(0.0001, 0.32);
  const o2 = off.createOscillator(), g2 = off.createGain();
  o2.type = 'triangle'; o2.frequency.setValueAtTime(2100, 0.05);
  g2.gain.setValueAtTime(0.0001, 0); g2.gain.setValueAtTime(0.0001, 0.05); g2.gain.exponentialRampToValueAtTime(0.18, 0.06); g2.gain.exponentialRampToValueAtTime(0.0001, 0.38);
  o.connect(g); g.connect(off.destination); o2.connect(g2); g2.connect(off.destination);
  o.start(0); o.stop(0.4); o2.start(0.05); o2.stop(0.4);
  const buf = await off.startRendering();
  await addMedia(wavFile(buf, '提示音效.wav'), false);
  return S.media[S.media.length - 1];
}
$('#btnPack').onclick = async () => {
  const name = $('#pkName').value.trim(), price = $('#pkPrice').value.trim(), end = $('#pkEnd').value.trim();
  const points = $('#pkPoints').value.split('\n').map(x => x.trim()).filter(Boolean);
  if (!S.clips.some(c => c.trackId === mainTrack().id)) return toast('主影片是空的，先匯入商品影片', 'warn');
  if (!name && !price && !points.length) return toast('至少填商品名稱、價格或一個賣點', 'warn');
  let sfx = null;
  if ($('#pkSfx').checked) { sfx = S.media.find(m => m.name === '提示音效.wav') || await makeSfx().catch(() => null); }
  const look = $('#pkLook').checked;
  stop();
  mut(() => {
    S.clips = S.clips.filter(c => !c.pack);
    Object.assign(S.set, { ratio: '9:16', fit: 'blur' });
    S.set.duck = { on: true, level: S.set.duck?.level ?? 0.35 };
    if (name) Object.assign(S.set.title, { text: name, sub: '', dur: 2.5 });
    if (S.subs.length) S.set.sub.style = 'karaoke';
    // 先套調色和轉場（轉場會讓影片變短），再依實際長度排文字
    if (look) S.clips.filter(c => c.trackId === mainTrack().id).forEach((c, i) => {
      c.grade = { ...(c.grade || {}), look: 'product' };
      if (!c.kf?.length) { const L = clen(c), cx = c.cx ?? 0.5, cy = c.cy ?? 0.5; c.kf = i % 2 ? [{ t: 0, cx, cy, zoom: 1.15 }, { t: L, cx, cy, zoom: 1 }] : [{ t: 0, cx, cy, zoom: 1 }, { t: L, cx, cy, zoom: 1.15 }]; }
      if (i > 0 && !c.trans) c.trans = { type: 'fade', dur: 0.35 };
    });
    const tot = mainEnd(), t0 = name ? Math.min(2.6, tot * 0.25) : 0.3, endStart = end ? Math.max(t0 + 1, tot - 2.5) : tot;
    const slots = [];
    if (price) slots.push({ text: price, style: 'price', y: 0.7, size: 62, anim: { in: 'pop', out: 'fade' } });
    points.forEach(pt => slots.push({ text: pt, style: 'label', y: 0.66, size: 50, anim: { in: 'slideLeft', out: 'fade' } }));
    const span = (endStart - t0) / Math.max(1, slots.length);
    const texts = slots.map((sl, i) => ({ ...sl, start: t0 + i * span, dur: Math.max(0.5, span - 0.1) })); // 一次只出現一個，不重疊
    if (end) texts.push({ text: end, style: 'neon', y: 0.5, size: 54, anim: { in: 'pop', out: 'none' }, start: endStart, dur: Math.max(1, tot - endStart) });
    for (const x of texts) {
      const tr = freeTrackOf('text', x.start, x.start + x.dur);
      const c = { id: uid(), trackId: tr.id, kind: 'text', pack: true, start: x.start, in: 0, out: x.dur, text: x.text, style: x.style, size: x.size, x: 0.5, y: x.y, anim: x.anim };
      S.clips.push(c); placeFree(c);
      if (sfx) { const atr = freeTrackOf('audio', x.start, x.start + sfx.duration); S.clips.push({ id: uid(), trackId: atr.id, mediaId: sfx.id, pack: true, start: x.start, in: 0, out: sfx.duration, vol: 0.6, duck: false }); }
    }
    sel = null;
  });
  seek(0);
  toast('已套用帶貨包裝：字卡、價格、賣點、結尾引導' + (sfx ? '、提示音效' : '') + (look ? '、調色與動態' : '') + '。按播放看看，按 ⌘Z 可還原', 'info', 7000);
};

// ================= 貼講稿自動對齊字幕（兩個版本都能用） =================
// 找出主影片裡「有在說話」的時段（時間軸座標）
async function voicedSegments() {
  const segs = [];
  for (const it of layout().filter(i => i.main && !i.tr.muted && (i.c.vol ?? 1) > 0)) {
    let an; try { an = await getAnalysis(media(it.c.mediaId)); } catch (e) { continue; }
    const db = Float32Array.from(an.rms, v => 20 * Math.log10(v + 1e-6)), thr = autoThr(db), fps = an.fps, c = it.c, sp = spd(c);
    const f0 = Math.floor(c.in * fps), f1 = Math.min(an.n, Math.ceil(c.out * fps));
    let a = null, lastEnd = -1; const runs = [];
    for (let f = f0; f <= f1; f++) {
      const loud = f < f1 && db[f] >= thr;
      if (loud && a == null) a = f;
      if (!loud && a != null) { runs.push([a / fps, f / fps]); a = null; }
    }
    // 小於 0.35 秒的空隙算同一句，太短的聲音當雜音
    const merged = [];
    for (const r of runs) { const m = merged[merged.length - 1]; if (m && r[0] - m[1] < 0.35) m[1] = r[1]; else merged.push([...r]); }
    for (const [x, y] of merged) if (y - x >= 0.2) segs.push([it.start + (Math.max(x, c.in) - c.in) / sp, it.start + (Math.min(y, c.out) - c.in) / sp]);
  }
  segs.sort((a, b) => a[0] - b[0]);
  return segs;
}
$('#btnAlign').onclick = async () => {
  const text = $('#scriptText').value.trim();
  if (!text) return toast('先貼上講稿', 'warn');
  if (!S.clips.some(c => c.trackId === mainTrack().id)) return toast('主影片是空的', 'warn');
  const btn = $('#btnAlign'); btn.disabled = true; btn.textContent = '分析說話段落中…';
  try {
    const pieces = text.split('\n').map(x => x.trim()).filter(Boolean).flatMap(line => splitSub(0, 1, line).map(p => p.text)).filter(Boolean);
    let segs = await voicedSegments();
    if (!segs.length) { segs = [[0, mainEnd()]]; toast('找不到明顯的說話段落，改成平均分配在整支影片', 'warn'); }
    const V = segs.reduce((a, [x, y]) => a + y - x, 0), totalChars = pieces.reduce((a, p) => a + [...p].length, 0);
    const mapV = v => { for (const [x, y] of segs) { if (v <= y - x + 1e-6) return x + v; v -= y - x; } return segs[segs.length - 1][1]; };
    // 句尾剛好跨進下一段說話不到 0.3 秒，就讓它停在上一段結尾，避免字幕掛在停頓上
    const mapEnd = v => { let prev = null; for (const [x, y] of segs) { const L = y - x; if (v <= L + 1e-6) return prev && v < 0.3 ? prev : x + v; v -= L; prev = y; } return segs[segs.length - 1][1]; };
    let pos = 0; const out = [];
    for (const p of pieces) {
      const d = V * [...p].length / totalChars, s0 = mapV(pos + 0.001), e0 = mapEnd(pos + d);
      out.push({ start: s0, end: Math.max(e0, s0 + 0.4), text: p });
      pos += d;
    }
    const had = S.subs.length;
    mut(() => { S.subs = out; });
    toast(`已排好 ${out.length} 句字幕${had ? '（原本的字幕被取代，可按 ⌘Z 還原）' : ''}，可以在下面逐句微調時間`, had ? 'warn' : 'info', 6000);
  } catch (e) { toast('對齊失敗：' + e.message, 'err'); }
  finally { btn.disabled = false; btn.textContent = '自動對齊成字幕'; }
};

// ================= 手動輸入字幕：一句接一句 =================
$('#subQuick').addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.isComposing) return; // 注音選字時的 Enter 不算
  e.preventDefault();
  const text = e.target.value.trim(); if (!text) return;
  if (!S.clips.length) return toast('先匯入影片', 'warn');
  const dur = clamp([...text].length * 0.28, 1.2, 6);
  let start = T; const tot = total();
  if (start >= tot - 0.2) return toast('播放頭已經在影片結尾，先把播放頭移到要加字幕的地方', 'warn');
  const end = Math.min(start + dur, tot);
  mut(() => { S.subs.push({ start, end, text }); S.subs.sort((a, b) => a.start - b.start); });
  e.target.value = '';
  seek(end);
  setTimeout(() => $('#subQuick').focus(), 0);
});
// ================= 貼講稿＋跟著播放打點 =================
const scriptPieces = () => $('#scriptText').value.trim().split('\n').map(x => x.trim()).filter(Boolean).flatMap(line => splitSub(0, 1, line).map(p => p.text)).filter(Boolean);
let tap = null;
function tapShow() {
  if (!tap) { $('#tapStatus').textContent = ''; return; }
  const now = tap.cur ? `正在：「${tap.cur.text}」` : '準備好了，聽到第一句開始時按 Enter';
  const next = tap.i < tap.pieces.length ? `　下一句：「${tap.pieces[tap.i]}」` : '　（這是最後一句，講完按 Enter 或 Esc）';
  $('#tapStatus').textContent = `${tap.out.length + (tap.cur ? 1 : 0)} / ${tap.pieces.length}　${now}${next}`;
}
function tapPress() {
  if (!tap) return;
  if (tap.cur) { tap.cur.end = Math.max(T, tap.cur.start + 0.3); tap.out.push(tap.cur); tap.cur = null; }
  if (tap.i < tap.pieces.length) tap.cur = { start: T, text: tap.pieces[tap.i++] };
  else return finishTap();
  tapShow();
}
function finishTap() {
  if (!tap) return;
  if (tap.cur) { tap.cur.end = Math.max(T, tap.cur.start + 0.3); tap.out.push(tap.cur); }
  const out = tap.out; tap = null; onEnd = null; stop();
  $('#btnTap').textContent = '▶ 跟著播放打點'; $('#btnTap').classList.remove('rec'); tapShow();
  if (!out.length) return toast('沒有打到任何一句', 'warn');
  const had = S.subs.length;
  mut(() => { S.subs = out; });
  toast(`已排好 ${out.length} 句字幕${had ? '（原本的字幕被取代，可按 ⌘Z 還原）' : ''}`, had ? 'warn' : 'info', 5000);
}
$('#btnTap').onclick = async () => {
  if (tap) return tapPress();
  const pieces = scriptPieces();
  if (!pieces.length) return toast('先在上面貼上講稿（一行一句，或用標點分開）', 'warn');
  if (!S.clips.length) return toast('先匯入影片', 'warn');
  document.activeElement?.blur();
  tap = { pieces, i: 0, out: [], cur: null };
  $('#btnTap').textContent = '⏎ 下一句'; $('#btnTap').classList.add('rec');
  tapShow();
  if (T >= total() - 0.2) T = 0;
  onEnd = finishTap;
  await play();
  toast('播放中：每聽到新的一句就按 Enter，按 Esc 結束', 'info', 4000);
};

// ================= 公開版：用 Claude 寫文案、語音輸入（取代 AI 語音辨識） =================
let sampleFn = null;
if (PUBLIC) { $('#asrBox').hidden = true; $('[data-tab=ai]').textContent = '字幕'; }
if (ONLINE) (async () => {
  if (!window.claude?.use) return;
  const sm = await window.claude.use('sample').catch(() => null);
  if (sm) { sampleFn = sm; $('#aiCopyBox').hidden = false; }
})();
function setupDictation(d) {
  const b = $('#btnDictate'); b.hidden = false; let on = false;
  d.onFinal(({ text }) => { const ta = $('#scriptText'); ta.value += ta.value ? text : text.trimStart(); });
  d.onPartial(({ text }) => { $('#dictPartial').textContent = text ? '🎤 ' + text : ''; });
  d.onState(({ state }) => { on = state !== 'idle'; b.textContent = on ? '■ 停止語音輸入' : '🎤 用說的輸入'; b.classList.toggle('rec', on); if (!on) $('#dictPartial').textContent = ''; });
  b.onclick = () => {
    if (on) { d.stop(); return; }
    d.start().catch(e => {
      if (e?.code === 'not_granted') { b.hidden = true; toast('沒有允許麥克風，已關閉語音輸入', 'warn'); }
      else if (e?.code !== 'stopped') toast('語音輸入沒有啟動，可以再按一次試試', 'warn');
    });
  };
}
$('#btnAiCopy').onclick = async () => {
  if (!sampleFn) return;
  const name = $('#pkName').value.trim(), price = $('#pkPrice').value.trim(), note = $('#aiNote').value.trim();
  if (!name) return toast('先在下面填商品名稱', 'warn');
  const btn = $('#btnAiCopy'), st = $('#aiCopyStatus');
  btn.disabled = true; st.textContent = 'Claude 正在寫文案…（大約 10–40 秒）';
  try {
    let images;
    if ($('#aiFrame').checked && S.clips.length) {
      const lim = await sampleFn.limits().catch(() => null);
      if (lim?.images) { draw(); images = [await new Promise(r => cv.toBlob(r, 'image/jpeg', 0.8))]; }
    }
    const prompt = `你是台灣樂器行的短影音帶貨文案助理。請用台灣常用的繁體中文，為下面的商品寫 9:16 直式短影音上要出現的文字。
商品：${name}
${price ? `價格：${price}` : '價格：（沒有提供）'}
補充說明：${note || '無'}
${images ? '附圖是影片目前的畫面，可以參考商品的外觀。' : ''}
規則：不要編造規格數字、價格或保固內容；不確定的就寫一般性的優點。
只回覆一個 JSON 物件，格式如下：
{"price":"價格或優惠標語，12 字以內；沒有提供價格就寫不含數字的吸引人標語","points":["賣點，每個 10 字以內，共 3 到 4 個"],"cta":"結尾引導，14 字以內","script":"約 30 秒的口播講稿，100 字左右，口語、每句用全形逗號或句號分開"}`;
    const data = await sampleFn.json(prompt, images ? { images } : {});
    if (!price && data.price) $('#pkPrice').value = String(data.price);
    if (Array.isArray(data.points)) $('#pkPoints').value = data.points.map(String).join('\n');
    if (data.cta) $('#pkEnd').value = String(data.cta);
    if (data.script) $('#scriptText').value = String(data.script);
    st.textContent = '寫好了：確認或修改上面的欄位，再按「一鍵套用」。口播講稿放在「字幕」分頁，錄好旁白後可以「自動對齊成字幕」。';
  } catch (e) {
    const msg = { not_granted: '沒有允許使用 Claude，這個功能先關閉', rate_limited: '用得太頻繁，請等一下再試', invalid_json: 'Claude 回覆的格式不對，請再按一次', cancelled: '已取消' }[e?.code];
    st.textContent = msg || ('寫文案失敗：' + (e?.message || e?.code || e));
    if (e?.code === 'not_granted') $('#aiCopyBox').hidden = true;
  } finally { btn.disabled = false; }
};

// ================= 匯出前檢查 =================
// 用每個素材的音量分析，估算整支影片混音後的平均音量
async function estimateLoudness() {
  const items = layout().filter(i => i.c.mediaId && !i.tr.muted && (i.c.vol ?? 1) > 0 && (!i.main || S.set.origVol > 0));
  const tot = total(), an = {};
  for (const id of new Set(items.map(i => i.c.mediaId))) { try { an[id] = await getAnalysis(media(id)); } catch (e) { /* 沒聲音的素材略過 */ } }
  let sum = 0, n = 0, peak = 0;
  for (let t = 0; t < tot; t += 0.05) {
    let p = 0;
    for (const it of items) {
      if (t < it.start || t >= it.end) continue;
      const a = an[it.c.mediaId]; if (!a || !a.n) continue;
      let g = (it.c.vol ?? 1) * (it.main ? S.set.origVol : 1);
      if (isDuck(it) && S.set.duck?.on) g *= 0.7;
      const lt = it.c.in + (t - it.start) * spd(it.c), f = Math.min(a.n - 1, Math.max(0, Math.floor(lt * a.fps)));
      const r = a.rms[f] * g; p += r * r;
    }
    sum += p; n++; peak = Math.max(peak, Math.sqrt(p));
  }
  if (!n || sum <= 0) return null;
  return { db: 10 * Math.log10(sum / n), peakDb: 20 * Math.log10(peak + 1e-9) };
}
const TARGET_DB = -16; // 約等於短影音平台建議的 -14 LUFS
function preflight() {
  const out = [], items = layout(), tot = total(), add = (lv, text) => out.push({ lv, text });
  if (!items.some(i => i.tr.kind === 'video')) add('err', '時間軸上沒有影片');
  // 黑畫面：沒有主影片、也沒有全畫面疊加的時段
  const gaps = []; let g0 = null;
  for (let t = 0; t < tot; t += 0.1) {
    const vis = items.some(i => t >= i.start && t < i.end && !i.tr.hidden && i.tr.kind === 'video' && (i.main || i.c.mode === 'full'));
    if (!vis && g0 == null) g0 = t; if (vis && g0 != null) { gaps.push([g0, t]); g0 = null; }
  }
  if (g0 != null) gaps.push([g0, tot]);
  const big = gaps.filter(([a, b]) => b - a >= 0.2);
  if (big.length) add('warn', `有 ${big.length} 段沒有主畫面（會是黑色）：${big.slice(0, 3).map(([a, b]) => `${fmt(a)}–${fmt(b)}`).join('、')}`);
  const audible = items.some(i => i.c.mediaId && !i.tr.muted && (i.c.vol ?? 1) > 0 && (!i.main || S.set.origVol > 0));
  if (!audible) add('warn', '整支影片沒有聲音（所有軌道都靜音或音量是 0）');
  const tiny = items.filter(i => i.end - i.start < 0.3);
  if (tiny.length) add('warn', `有 ${tiny.length} 個片段短於 0.3 秒，可能是不小心剪出來的碎片`);
  if (S.subs.some(s => s.start >= tot)) add('warn', '有字幕在影片結束之後，看不到');
  if (items.some(i => i.tr.kind === 'text' && i.start >= tot)) add('warn', '有文字在影片結束之後，看不到');
  if (items.some(i => i.tr.kind === 'audio' && i.end > tot + 0.05)) add('info', '配樂比影片長，超出的部分會被切掉（結尾會自動淡出）');
  if (!S.set.title.text && S.set.ratio === '9:16') add('warn', '開頭字卡沒有填商品名稱');
  if (S.set.watermark === '') add('info', '沒有浮水印（店名），需要的話在「文字」分頁填');
  if (!out.some(o => o.lv !== 'info')) add('ok', '畫面、片段、文字都沒發現問題');
  return out;
}
let pendingNorm = 1;
$('#btnExport').onclick = async () => {
  if (!S.clips.length) return toast('時間軸是空的，沒有東西可以匯出', 'warn');
  stop();
  const ICON = { ok: '✅', info: 'ℹ️', warn: '⚠️', err: '⛔' };
  const list = preflight();
  const render = extra => { $('#chkList').innerHTML = [...list, ...extra].map(o => `<div class="ci"><b>${ICON[o.lv]}</b><span>${esc(o.text)}</span></div>`).join(''); };
  render([{ lv: 'info', text: '正在估算音量…' }]);
  $('#chkGo').disabled = list.some(o => o.lv === 'err');
  $('#chk').classList.add('show');
  pendingNorm = 1;
  try {
    const L = await estimateLoudness();
    if (!L) { render([{ lv: 'info', text: '估算不到音量（素材可能沒有聲音）' }]); $('#normRow').style.display = 'none'; return; }
    pendingNorm = clamp(Math.pow(10, (TARGET_DB - L.db) / 20), 0.3, 4);
    const lvl = L.db < -26 ? '偏小' : L.db > -10 ? '偏大' : '適中';
    render([{ lv: lvl === '適中' ? 'ok' : 'warn', text: `預估平均音量 ${L.db.toFixed(0)} dB（${lvl}），勾選下面的選項會自動調到 ${TARGET_DB} dB；最大聲的地方有防爆音保護` }]);
    $('#normRow').style.display = '';
  } catch (e) { render([{ lv: 'info', text: '音量估算失敗，仍可匯出' }]); }
};
$('#chkBack').onclick = () => $('#chk').classList.remove('show');
$('#chkGo').onclick = () => { $('#chk').classList.remove('show'); doExport($('#normOn').checked && $('#normRow').style.display !== 'none' ? pendingNorm : 1); };

// ================= 匯出 =================
let rec = null, exportHidden = false, cancelExport = false;
const MIMES = ['video/mp4;codecs=avc3.640028,mp4a.40.2', 'video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
async function doExport(norm) {
  if (typeof MediaRecorder === 'undefined') return toast('這個瀏覽器不支援匯出，請用 Chrome 或 Safari', 'err');
  const mime = MIMES.find(m => MediaRecorder.isTypeSupported(m));
  if (!mime) return toast('瀏覽器不支援任何影片格式匯出', 'err');
  const tot = total();
  stop(); ensureAC(); await AC.resume();
  sel = null; renderTimeline(); renderProps();
  const stream = cv.captureStream(30);
  recDest.stream.getAudioTracks().forEach(t => stream.addTrack(t));
  const chunks = [];
  rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 8_000_000, audioBitsPerSecond: 192_000 });
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  cancelExport = false; exportHidden = false;
  $('#mTitle').textContent = '匯出中…'; $('#mBar').style.width = '0%';
  $('#mText').textContent = '請停留在這個分頁，切走會讓影片卡頓。';
  $('#modal').classList.add('show');
  monitor.gain.value = S.set.monitor ? 1 : 0;
  normGain.gain.value = norm;
  const prog = setInterval(() => { $('#mBar').style.width = (T / tot * 100).toFixed(1) + '%'; $('#mText').textContent = `${fmt(T)} / ${fmt(tot)}　請停留在這個分頁`; }, 250);
  const finished = new Promise(res => { rec.onstop = res; });
  seek(0); await sleep(400);
  rec.start(500);
  onEnd = async () => { onEnd = null; await sleep(250); if (rec && rec.state !== 'inactive') rec.stop(); };
  await play();
  await finished;
  clearInterval(prog); monitor.gain.value = 1; normGain.gain.value = 1; onEnd = null;
  stream.getVideoTracks().forEach(t => t.stop());
  rec = null;
  $('#modal').classList.remove('show');
  if (cancelExport) { toast('已取消匯出', 'warn'); return; }
  const ext = mime.includes('mp4') ? 'mp4' : 'webm';
  const blob = new Blob(chunks, { type: mime.split(';')[0] });
  const name = `${(S.set.title.text || '小白剪輯').replace(/[\\/:*?"<>|\n]/g, '')}_${S.set.ratio.replace(':', 'x')}.${ext}`;
  const saved = await download(blob, name);
  if (!saved) { toast('影片已做好但沒有存下來，可以再按一次「匯出影片」', 'warn', 8000); return; }
  dirty = false;
  toast(`匯出完成：${name}（${(blob.size / 1e6).toFixed(1)} MB）${norm !== 1 ? `，音量已調整 ${norm > 1 ? '+' : ''}${(20 * Math.log10(norm)).toFixed(1)} dB` : ''}`, 'info', 8000);
  if (ext === 'webm') toast('這個瀏覽器只能輸出 webm，蝦皮上傳若不接受，可改用新版 Chrome 或 Safari 匯出 mp4', 'warn', 9000);
  if (exportHidden) toast('匯出途中切換過分頁，影片可能有卡頓，建議重新匯出一次', 'warn', 9000);
}
$('#btnCancelExport').onclick = e => armed(e.target, () => { cancelExport = true; stop(); onEnd = null; if (rec && rec.state !== 'inactive') rec.stop(); }, '再按一次取消');
document.addEventListener('visibilitychange', () => { if (document.hidden && rec && rec.state === 'recording') exportHidden = true; });

// ================= 按鈕與快捷鍵 =================
$('#btnImport').onclick = () => $('#file').click();
$('#drop').onclick = () => $('#file').click();
$('#file').onchange = e => { beforeFirstImport(e.target.files); importFiles(e.target.files); e.target.value = ''; };
addEventListener('dragover', e => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) $('#drop').classList.add('over'); });
addEventListener('dragleave', e => { if (!e.relatedTarget) $('#drop').classList.remove('over'); });
addEventListener('drop', e => { e.preventDefault(); $('#drop').classList.remove('over'); markRow(null); if (e.dataTransfer.files.length) { beforeFirstImport(e.dataTransfer.files); importFiles(e.dataTransfer.files); } });
$('#btnRestoreYes').onclick = () => finishRestore(true);
$('#btnRestoreNo').onclick = e => armed(e.target, () => finishRestore(false), '上次進度會被覆蓋，再按一次');
$('#btnPlay').onclick = () => playing ? stop() : play();
$('#btnHome').onclick = () => seek(0);
$('#btnSplit').onclick = splitAtPlayhead;
$('#btnLeft').onclick = () => moveClip(-1);
$('#btnRight').onclick = () => moveClip(1);
$('#btnDetach').onclick = detachAudio;
$('#btnAddV').onclick = () => { mut(() => addTrack('video')); toast('已新增疊加影片軌，把素材拖上去就是子母畫面'); };
$('#btnAddA').onclick = () => { mut(() => addTrack('audio')); toast('已新增音訊軌'); };
$('#btnDel').onclick = e => { const n = selIds().size; if (!sel && !n) return toast('先點選片段或轉場（可以框選多段）', 'warn'); armed(e.target, deleteSel, n > 1 ? `刪除 ${n} 段？再按一次` : '再按一次刪除'); };
$('#btnUndo').onclick = undo; $('#btnRedo').onclick = redo;
let delArmed = 0;
addEventListener('keydown', e => {
  if (tap) { if (e.key === 'Enter' || e.key === 'ArrowDown') { e.preventDefault(); tapPress(); return; } if (e.key === 'Escape') { e.preventDefault(); finishTap(); return; } if (e.code === 'Space') { e.preventDefault(); return; } }
  if ($('#help').classList.contains('show')) { if (e.key === 'Escape') $('#help').classList.remove('show'); return; }
  if (tourI >= 0) { if (e.key === 'Escape') endTour(); return; }
  if ($('#modal').classList.contains('show') || $('#chk').classList.contains('show')) return;
  const tag = document.activeElement?.tagName;
  const typing = tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && !['range', 'checkbox', 'color'].includes(document.activeElement.type));
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === 'z') { if (typing) return; e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); $('#btnSaveProj').click(); return; }
  if (typing) return;
  if (e.key === '?' || (e.shiftKey && e.key === '/')) { e.preventDefault(); openHelp(); return; }
  if (e.code === 'Space') { e.preventDefault(); playing ? stop() : play(); }
  else if (e.key === 's' || e.key === 'S') splitAtPlayhead();
  else if (e.key === 'ArrowLeft') { e.preventDefault(); seek(T - (e.shiftKey ? 1 : 1 / 30)); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); seek(T + (e.shiftKey ? 1 : 1 / 30)); }
  else if (e.key === 'Delete' || e.key === 'Backspace') {
    if (!sel && !multi.size) return;
    const n = selIds().size;
    if (Date.now() - delArmed < 2000) { delArmed = 0; deleteSel(); }
    else { delArmed = Date.now(); toast(n > 1 ? `再按一次 Delete，一次刪除 ${n} 段` : '再按一次 Delete 確認刪除', 'warn', 2000); }
  }
  else if (mod && e.key.toLowerCase() === 'a') { e.preventDefault(); S.clips.forEach(c => multi.add(c.id)); sel = S.clips[0] ? { type: 'clip', id: S.clips[0].id } : null; renderTimeline(); renderProps(); toast(`已全選 ${multi.size} 段`, 'info', 1800); }
  else if (e.key === 'Escape') { multi.clear(); sel = null; renderTimeline(); renderProps(); }
});
addEventListener('beforeunload', e => { if (dirty && S.clips.length) { e.preventDefault(); e.returnValue = ''; } });

// ================= 使用說明、新手導覽、即時提示 =================
const K = s => `<kbd>${s}</kbd>`;
const HELP = [
  { id: 'start', t: '快速上手（5 步）', h: `
    <h4>第一次用，照這 5 步就能做出一支影片</h4>
    <ol>
      <li><b>匯入</b>：按左上「＋ 匯入素材」，或把影片、音樂直接拖進視窗。影片會自動接到時間軸。</li>
      <li><b>剪掉不要的</b>：播放頭移到要切的地方按 ${K('S')} 分割，選起來按「🗑 刪除」兩下。講話的影片可以用「智能剪輯 → 自動剪掉停頓」。</li>
      <li><b>加文字</b>：「文字」分頁可以加價格、賣點標籤，或用「一鍵帶貨包裝」全部自動排好。</li>
      <li><b>加音樂</b>：匯入音樂會自動放到音訊軌；影片的聲音也能當配樂。有人說話時配樂會自動變小。</li>
      <li><b>匯出</b>：按右上「⤓ 匯出影片」，會先幫你檢查問題、調整音量，再輸出 mp4。</li>
    </ol>
    <p>按錯了隨時按 ${K('⌘Z')} 復原。進度會自動存在瀏覽器裡，也可以按「儲存專案」存成檔案。</p>` },
  { id: 'keys', t: '快捷鍵', h: `
    <table>
      <tr><td>${K('空白鍵')}</td><td>播放／暫停</td></tr>
      <tr><td>${K('S')}</td><td>在播放頭的位置分割片段</td></tr>
      <tr><td>${K('←')} ${K('→')}</td><td>往前／往後一格（1/30 秒）</td></tr>
      <tr><td>${K('Shift')}＋${K('←')} ${K('→')}</td><td>往前／往後 1 秒</td></tr>
      <tr><td>${K('Delete')} 兩下</td><td>刪除選取的片段（選幾段都只要確認一次）</td></tr>
      <tr><td>${K('⌘Z')}／${K('⇧⌘Z')}</td><td>復原／重做</td></tr>
      <tr><td>${K('⌘A')}</td><td>全選時間軸上的片段</td></tr>
      <tr><td>${K('Esc')}</td><td>取消選取</td></tr>
      <tr><td>${K('⌘S')}</td><td>儲存專案檔</td></tr>
      <tr><td>${K('?')}</td><td>打開這個使用說明</td></tr>
    </table>
    <h4>滑鼠操作</h4>
    <table>
      <tr><td>Shift＋點片段</td><td>同一軌從上一段到這一段整排選起來</td></tr>
      <tr><td>⌘＋點片段</td><td>加選或取消某一段</td></tr>
      <tr><td>時間軸空白處拖曳</td><td>框選多段</td></tr>
      <tr><td>拖曳片段</td><td>換順序，或上下拖到別條軌道</td></tr>
      <tr><td>拖片段兩側的白色把手</td><td>修剪頭尾</td></tr>
      <tr><td>點或拖時間尺</td><td>移動播放頭</td></tr>
      <tr><td>在預覽畫面拖文字／子母畫面</td><td>直接調整位置</td></tr>
    </table>` },
  { id: 'timeline', t: '時間軸與多軌', h: `
    <h4>四種軌道</h4>
    <ul>
      <li><b>🎬 主影片</b>：片段會自動一段接一段，中間不會有空白。</li>
      <li><b>🖼 疊加</b>：放在主影片上面，可以做子母畫面或插入其他畫面。按時間軸上方「＋ 影片軌」新增。</li>
      <li><b>🔤 文字</b>：加文字時自動建立。</li>
      <li><b>🎵 音訊</b>：配樂、旁白、分離出來的聲音。按「＋ 音訊軌」新增。</li>
    </ul>
    <h4>常用動作</h4>
    <ul>
      <li><b>分割</b>：播放頭移到位置按 ${K('S')}；有選片段就切那一段，沒選就切主影片。</li>
      <li><b>修剪</b>：拖片段兩側白色把手，或在右邊輸入「素材從／到」的秒數。</li>
      <li><b>刪除多段</b>：框選或 Shift／⌘ 點選，再按「🗑 刪除」兩下。</li>
      <li><b>分離音訊</b>：選影片片段按「分離音訊」，聲音會拆到音訊軌，可以單獨移動。</li>
      <li><b>軌道左邊的按鈕</b>：🔊 靜音、👁 隱藏畫面、✕ 刪除空的軌道。</li>
    </ul>` },
  { id: 'trans', t: '轉場', h: `
    <ul>
      <li>主影片兩段之間有一個 <b>＋</b> 小方塊，點它就能選轉場。</li>
      <li>有 10 種：交叉溶解、黑場、閃白、推移、放大衝入、擦除、圓形展開、模糊等，可以調秒數。</li>
      <li>「套用到所有片段之間」可以一次全部加上。</li>
      <li>轉場會讓前後兩段重疊一點，影片總長會稍微變短。</li>
    </ul>` },
  { id: 'clip', t: '片段設定（位置、變速、調色）', h: `
    <p>點時間軸上的片段，右邊就會出現它的設定：</p>
    <ul>
      <li><b>畫面位置／放大</b>：橫式影片放進直式畫面時，把樂器移到中間。</li>
      <li><b>變速</b>：0.25x～3x，慢動作適合撥弦、按鍵特寫，可以保持原本音調。</li>
      <li><b>調色與風格濾鏡</b>：9 種風格會用目前畫面並排預覽，點一下套用；也能手動調亮度、對比、飽和、色溫、暗角，再一鍵套用到全部片段。</li>
      <li><b>子母畫面</b>（疊加軌）：大小、位置、外框、圓角、淡入淡出，也可以改成「全畫面」。</li>
    </ul>` },
  { id: 'kf', t: '關鍵影格（讓畫面動起來）', h: `
    <ol>
      <li>點片段，把播放頭移到想開始動的地方，按右邊「◆ 在播放頭加關鍵影格」。</li>
      <li>把播放頭移到後面，調整位置、放大或透明度的滑桿，會自動加第二個關鍵影格。</li>
      <li>按播放，畫面就會在兩點之間平順地移動。</li>
    </ol>
    <p>主影片有「慢慢放大」「慢慢縮小」「左右平移」一鍵套用。時間軸片段上的黃色小菱形就是關鍵影格。</p>` },
  { id: 'text', t: '文字與字卡', h: `
    <ul>
      <li>「文字」分頁有 6 種範本：一般文字、價格標籤、重點標籤、規格說明、霓虹標題、彩色大字，會加在播放頭的位置。</li>
      <li>右邊可以改內容（可以換行）、樣式、字級、顏色，以及出現、消失的動畫（彈出、滑入、打字機……）。</li>
      <li>文字可以直接在預覽畫面拖曳位置。</li>
      <li><b>開頭字卡</b>：填商品名稱和副標題，影片一開始會出現。<b>浮水印</b>：右下角店名。</li>
    </ul>` },
  { id: 'pack', t: '一鍵帶貨包裝', h: `
    <ol>
      <li>在「文字」分頁填商品名稱、價格、賣點（一行一個）、結尾引導。${ONLINE ? '也可以先按「✨ 幫我寫文案」讓 Claude 寫好。' : ''}</li>
      <li>按「一鍵套用」：自動改成直式、加字卡、價格和賣點依序出現（有提示音效）、結尾引導、調色、慢慢放大、淡入淡出轉場。</li>
      <li>不滿意可以改欄位再按一次（會先清掉上次加的），或按 ${K('⌘Z')} 還原。</li>
    </ol>` },
  { id: 'music', t: '配樂、旁白與聲音', h: `
    <ul>
      <li><b>加配樂</b>：匯入音樂會自動放到音訊軌，比影片短會重複接上、結尾淡出。素材卡片上的「聲音當配樂」可以拿影片的聲音當配樂。</li>
      <li><b>自動避讓</b>：有人說話時配樂自動變小，可以在「配樂」分頁調整變小到多少；個別配樂片段可以在右邊關掉避讓。</li>
      <li><b>片段卡點</b>：讓主影片每段的結尾對齊音樂節拍。</li>
      <li><b>錄旁白</b>：${ONLINE ? '公開版不能使用麥克風錄音，請用電腦版或網頁版。' : '按「🎙 錄音」，倒數 3 秒後邊看邊講，再按一次停止，錄音會放到音訊軌。建議戴耳機。'}</li>
      <li>每個剪接點會自動加很短的淡入淡出，不會有「啪」聲。</li>
    </ul>` },
  { id: 'subs', t: '字幕', h: `
    <ul>
      <li><b>手動輸入</b>：在「輸入一句字幕」打字按 Enter，會加在播放頭位置，播放頭自動移到句尾，可以一句接一句打。</li>
      <li><b>貼講稿＋跟著播放打點</b>（時間最準）：貼上講稿，按「▶ 跟著播放打點」，影片開始播放，每聽到新的一句就按 ${K('Enter')}，按 ${K('Esc')} 結束。</li>
      <li><b>貼講稿自動對齊</b>：依聲音大小找出說話的段落，自動把講稿排上去，排完再微調。</li>
      ${PUBLIC ? '' : '<li><b>AI 自動上字幕</b>（只有電腦版）：「AI 字幕」分頁按「開始辨識」，第一次會下載模型。辨識可能有錯字，請記得檢查。</li>'}
      <li>每句字幕都可以修改文字，或用「起點／終點←播放頭」對準時間。</li>
      <li><b>字幕樣式</b>：一般、卡拉 OK（逐字變色）、彈出、大字分段，可以選強調色。</li>
      ${PUBLIC ? '' : '<li>剪輯改過之後，按「依目前剪輯重排字幕」讓 AI 字幕重新對齊。</li>'}
      <li>「下載字幕檔」可以存成 .srt，上傳到 YouTube 用。</li>
    </ul>` },
  { id: 'smart', t: '智能剪輯（剪停頓、找精華）', h: `
    <h4>自動剪掉停頓</h4>
    <ul><li>找出沒聲音、沒講話的地方剪掉，適合開箱、講解影片。剪太多就改「寬鬆」，剪太少就改「嚴格」。</li>
    <li>剪完會變成很多段；要刪其中幾段，用框選或 Shift 點選，再一次刪除。</li></ul>
    <h4>演奏／試音找精華</h4>
    <ul><li>分析音量和音符密度，挑出最精彩的段落，可以對齊節拍，再「加到時間軸」。</li></ul>` },
  { id: 'export', t: '畫面比例與匯出', h: `
    <ul>
      <li><b>畫面比例</b>：9:16（Reels／抖音）、1:1（蝦皮）、4:5（IG 貼文）、16:9（YouTube）。橫式影片放進直式畫面可以選模糊背景、裁切或黑邊。</li>
      <li><b>匯出前檢查</b>：會提醒黑畫面、沒聲音、太短的碎片、沒填商品名稱，並自動把音量調到短影音平台的標準。</li>
      <li>匯出是邊播邊錄，1 分鐘影片大約要 1 分鐘，<b>匯出時請停留在這個分頁</b>。</li>
    </ul>` },
  { id: 'project', t: '存檔與專案檔', h: `
    <ul>
      <li>進度會自動存在這個瀏覽器裡；下次匯入同樣的影片，會問你要不要接著剪。</li>
      <li><b>儲存專案</b>（${K('⌘S')}）會存成 .json 檔，換電腦或清掉瀏覽器資料也不怕。</li>
      <li><b>開啟專案</b>時，把專案檔和用到的影片、音樂<b>一起選取</b>。</li>
      <li>專案檔不包含影片本身，請保留原始檔案。</li>
    </ul>` },
  { id: 'faq', t: '常見問題', h: `
    <ul>
      <li><b>影片匯入失敗？</b>部分 iPhone 拍的 HEVC 影片 Chrome 打不開，可以改用 Safari，或先轉成一般 mp4。</li>
      <li><b>播放有點卡？</b>同時疊很多層畫面時比較吃效能；匯出的影片不受預覽卡頓影響，但匯出時不要切換分頁。</li>
      <li><b>匯出的是 webm？</b>代表瀏覽器不支援 mp4 錄製，請用新版 Chrome 或 Safari。</li>
      <li><b>刪錯了？</b>按 ${K('⌘Z')} 復原，最多可以回到 150 步前。</li>
    </ul>` },
];
const PANE_HELP = { 'p-media': 'start', 'p-ai': 'subs', 'p-hl': 'smart', 'p-text': 'text', 'p-music': 'music', 'p-out': 'export' };
function openHelp(id = 'start') {
  $('#helpSearch').value = '';
  renderHelp(id);
  $('#help').classList.add('show');
}
function renderHelp(id, q = '') {
  const list = q ? HELP.filter(x => (x.t + x.h.replace(/<[^>]+>/g, '')).toLowerCase().includes(q.toLowerCase())) : HELP;
  $('#helpNav').innerHTML = HELP.map(x => `<button data-h="${x.id}" class="${!q && x.id === id ? 'on' : ''}">${x.t}</button>`).join('');
  $('#helpContent').innerHTML = q
    ? (list.length ? list.map(x => `<h3>${x.t}</h3>${x.h}`).join('<hr style="border-color:#2a2c32">') : `<p class="hint">找不到「${esc(q)}」，換個關鍵字試試，例如：刪除、轉場、字幕、音量。</p>`)
    : `<h3>${HELP.find(x => x.id === id).t}</h3>${HELP.find(x => x.id === id).h}`;
  $('#helpContent').scrollTop = 0;
}
$('#btnHelp').onclick = () => openHelp();
$('#helpClose').onclick = () => $('#help').classList.remove('show');
$('#help').addEventListener('click', e => { if (e.target.id === 'help') $('#help').classList.remove('show'); });
$('#helpNav').addEventListener('click', e => { const b = e.target.closest('[data-h]'); if (b) { $('#helpSearch').value = ''; renderHelp(b.dataset.h); } });
$('#helpSearch').addEventListener('input', e => { const q = e.target.value.trim(); renderHelp('start', q); });
$('#helpTour').onclick = () => { $('#help').classList.remove('show'); startTour(); };
// 每個功能區標題旁邊加一個「?」，點了直接打開那一段說明
for (const [pane, id] of Object.entries(PANE_HELP)) {
  if (!$(`#${pane} h3`)) $(`#${pane}`).insertAdjacentHTML('afterbegin', '<h3>素材</h3>');
  const h3 = $(`#${pane} h3`);
  h3.insertAdjacentHTML('beforeend', `<button class="qh" data-helpid="${id}" title="這裡怎麼用？">?</button>`);
}
document.addEventListener('click', e => { const b = e.target.closest('[data-helpid]'); if (b) openHelp(b.dataset.helpid); });

// ---- 滑過按鈕時，在預覽下方顯示「這是做什麼的」 ----
const TIPS = {
  '#btnImport': '匯入影片或音樂（也可以直接把檔案拖進視窗）',
  '#btnOpenProj': '開啟之前存的專案檔，記得連同影片一起選取',
  '#btnSaveProj': '把目前的剪輯存成專案檔（⌘S），換電腦也能接著剪',
  '#btnExport': '匯出 mp4：會先檢查問題、自動調整音量',
  '#btnPlay': '播放／暫停（空白鍵）',
  '#btnHome': '回到影片開頭',
  '#btnSplit': '在播放頭的位置分割片段（快捷鍵 S）',
  '#btnLeft': '把選取的主影片片段往前移一格',
  '#btnRight': '把選取的主影片片段往後移一格',
  '#btnDetach': '把影片的聲音拆到音訊軌，可以單獨移動、修剪',
  '#btnVO2': '邊看影片邊錄旁白，錄好自動放到音訊軌',
  '#btnAddV': '新增疊加影片軌：做子母畫面或插入其他畫面',
  '#btnAddA': '新增音訊軌：放更多配樂或音效',
  '#tlZoom': '放大縮小時間軸，片段很多時拉大比較好點',
  '#btnDel': '刪除選取的片段或轉場（按兩下確認；可以先框選多段）',
  '#ruler': '點或拖曳這裡移動播放頭',
  '#cv': '預覽畫面：文字和子母畫面可以直接拖曳位置',
};
for (const [sel2, tip] of Object.entries(TIPS)) { const el = $(sel2); if (el && !el.title) el.title = tip; else if (el) el.title = tip; }
$$('#tabs button').forEach(b => { b.title = { media: '匯入的影片和音樂', ai: PUBLIC ? '手動輸入字幕、貼講稿對齊、打點' : 'AI 上字幕、手動輸入、貼講稿對齊', hl: '自動剪掉停頓、找演奏精華', text: '加文字、開頭字卡、一鍵帶貨包裝', music: '配樂、錄旁白、自動避讓、卡點', out: '畫面比例和匯出設定' }[b.dataset.tab] || ''; });
const TIP_DEFAULT = '空白鍵 播放　S 分割　Delete 兩下 刪除　⌘Z 復原　? 使用說明';
$('#tipbar').textContent = TIP_DEFAULT;
document.addEventListener('mouseover', e => {
  const el = e.target.closest('[title]');
  $('#tipbar').textContent = el && el.title ? '💡 ' + el.title : TIP_DEFAULT;
});

// ---- 第一次使用的新手導覽 ----
const TOUR = [
  ['#btnImport', '👋 歡迎使用小白剪輯！先從這裡<b>匯入影片和音樂</b>，也可以直接把檔案拖進視窗。影片會自動接到時間軸。'],
  ['#tabs', '左邊是<b>功能區</b>：字幕、智能剪輯（自動剪停頓、找精華）、文字（一鍵帶貨包裝）、配樂、畫面比例。每一區標題旁的 <b>?</b> 可以看說明。'],
  ['#stage', '中間是<b>預覽畫面</b>。按空白鍵播放；文字和子母畫面可以直接在畫面上拖曳。'],
  ['#tl', '下面是<b>時間軸</b>。拖片段換順序、拖兩側把手修剪、按 S 分割；在空白處拖曳可以<b>框選多段</b>一次刪除。'],
  ['#right', '點了片段之後，右邊會出現它的<b>設定</b>：位置、音量、變速、調色、關鍵影格、轉場。'],
  ['#btnExport', '做好了按這裡<b>匯出 mp4</b>，會先幫你檢查問題、調整音量。'],
  ['#btnHelp', '忘記怎麼用時，按這裡或鍵盤的 <b>?</b> 打開使用說明。滑鼠移到按鈕上，預覽下方也會告訴你它是做什麼的。'],
];
let tourI = -1;
function showTourStep() {
  const [sel3, text] = TOUR[tourI], el = $(sel3);
  if (!el) return nextTour();
  const r = el.getBoundingClientRect(), hole = $('#tourHole'), bub = $('#tourBubble');
  Object.assign(hole.style, { display: 'block', left: r.left - 6 + 'px', top: r.top - 6 + 'px', width: r.width + 12 + 'px', height: r.height + 12 + 'px' });
  $('#tourText').innerHTML = text; $('#tourStep').textContent = `${tourI + 1} / ${TOUR.length}`;
  $('#tourNext').textContent = tourI === TOUR.length - 1 ? '開始使用' : '下一步';
  bub.style.display = 'block';
  const bw = bub.offsetWidth, bh = bub.offsetHeight, vw = innerWidth, vh = innerHeight;
  let top = r.bottom + 14; if (top + bh > vh - 10) top = r.top - bh - 14; if (top < 10) top = Math.min(vh - bh - 10, r.top + 20);
  bub.style.left = clamp(r.left + r.width / 2 - bw / 2, 10, vw - bw - 10) + 'px'; bub.style.top = top + 'px';
}
function startTour() { tourI = 0; showTourStep(); }
function endTour() { tourI = -1; $('#tourHole').style.display = 'none'; $('#tourBubble').style.display = 'none'; try { localStorage.setItem('xiaobai-tour-done', '1'); } catch (e) {} }
function nextTour() { tourI++; if (tourI >= TOUR.length) endTour(); else showTourStep(); }
$('#tourNext').onclick = nextTour;
$('#tourSkip').onclick = endTour;
addEventListener('resize', () => { if (tourI >= 0) showTourStep(); });
let tourSeen = false; try { tourSeen = !!localStorage.getItem('xiaobai-tour-done'); } catch (e) { tourSeen = true; }
if (!tourSeen) setTimeout(startTour, 700);

// ================= 全部重畫 =================
// 三個地方用同一份程式：claude.ai 公開版、GitHub 網頁版、自己電腦上的電腦版
const EDITION = ONLINE ? '公開版' : /github\.io$/.test(location.hostname) ? '網頁版' : '電腦版';
$('#verTag').textContent = EDITION + ' ' + APP_VERSION;
function renderAll() { renderMedia(); renderSettings(); renderSubs(); renderTimeline(); renderProps(); draw(); updateTime(); }
renderAll();

// 給測試用
window.__editor = { startTour: () => startTour(), openHelp: id => openHelp(id), setSample: f => { sampleFn = f; $('#aiCopyBox').hidden = false; }, S, layout, importFiles: (f, a) => { beforeFirstImport(f); return importFiles(f, a); }, seek, play, stop, total, placeMedia, addMusic, addText, detachAudio, POOL, pv, preflight, estimateLoudness, projectData, applyProject, get T() { return T; }, select: id => { sel = { type: 'clip', id }; renderAll(); } };
