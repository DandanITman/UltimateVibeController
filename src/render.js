// Draws key faces as SVG, then rasterises them to the raw PNG/JPEG bytes the pad wants.

let Resvg = null;
try { ({ Resvg } = require('@resvg/resvg-js')); } catch { Resvg = null; }
let jpeg = null;
try { jpeg = require('jpeg-js'); } catch { jpeg = null; }

// Every face is drawn in a fixed 144-unit square, so all the coordinates below hold
// whatever the pad's real key size turns out to be. S is only the output raster size:
// the SVG viewBox stays at U and resvg scales it on the way out.
const U = 144;
let S = 144;
const { FONT_FILES, FONT_FAMILY } = require('./platform');

const COLORS = {
  idle: '#c7c9d1',
  working: '#3b82f6',
  done: '#22c55e',
  input: '#f5b014',
  error: '#ef4444',
  seen: '#8b8f99',
  empty: '#2a2c31',
};

const LABELS = { idle: 'idle', working: 'working', done: 'done', input: 'needs you', error: 'error', seen: 'seen' };

// 24x24 stroke icons in the Codex Micro line style.
const ICONS = {
  new: '<path d="M13 2 4.5 13.5H11l-1 8.5 8.5-11.5H12z" stroke-linejoin="round"/>',
  approve: '<circle cx="12" cy="12" r="9"/><path d="M8 12.4l2.8 2.8L16.2 9.8"/>',
  reject: '<circle cx="12" cy="12" r="9"/><path d="M9.2 9.2l5.6 5.6M14.8 9.2l-5.6 5.6"/>',
  ship: '<path d="M2.5 12H10l7.5-7.5"/><path d="M12.5 4.5h5v5"/><path d="M10 12l7.5 7.5"/><path d="M17.5 14.5v5h-5"/>',
  voice: '<rect x="9" y="2.5" width="6" height="11.5" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0"/><path d="M12 17.5V21.5"/>',
  next: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.6 2H4.4z" stroke-linejoin="round"/><path d="M10 20.8a2 2 0 0 0 4 0"/>',
  plan: '<rect x="4.5" y="3.5" width="15" height="18" rx="2.5"/><path d="M8.5 9h7M8.5 13h7M8.5 17h4"/>',
  review: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.3 15.3 20.5 20.5"/><path d="M8.6 9l-1.8 1.5 1.8 1.5M12.4 9l1.8 1.5-1.8 1.5"/>',
  page: '<rect x="3.5" y="7.5" width="12" height="12" rx="2"/><path d="M8.5 4.5h10a2 2 0 0 1 2 2v10"/>',
  stop: '<circle cx="12" cy="12" r="9"/><rect x="8.6" y="8.6" width="6.8" height="6.8" rx="1.2" fill="currentColor"/>',
  effort: '<path d="M4 16.5a8 8 0 1 1 16 0"/><path d="M12 16.5l4.2-5.2"/><circle cx="12" cy="16.5" r="1.4" fill="currentColor"/>',
  slot: '<rect x="3.5" y="3.5" width="17" height="17" rx="4"/><circle cx="12" cy="12" r="3" fill="currentColor"/>',
  folder: '<path d="M3 7.5a2 2 0 0 1 2-2h4.2l2 2.2H19a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" stroke-linejoin="round"/>',
  remote: '<rect x="2.5" y="4" width="19" height="12.5" rx="2"/><path d="M8.5 20.5h7M12 16.5v4"/>',
  plugin: '<path d="M12 2.5v19M2.5 12h19M5.3 5.3l13.4 13.4M18.7 5.3 5.3 18.7"/>',
  model: '<path d="M12 3 3.5 7.6v8.8L12 21l8.5-4.6V7.6z" stroke-linejoin="round"/><path d="M3.5 7.6 12 12.2l8.5-4.6M12 12.2V21"/>',
};

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

function wrap(text, maxChars, maxLines) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  let cur = '';
  for (let w of words) {
    while (w.length > maxChars) { // hard-split long words
      if (cur) { lines.push(cur); cur = ''; }
      lines.push(w.slice(0, maxChars)); w = w.slice(maxChars);
    }
    const next = cur ? `${cur} ${w}` : w;
    if (next.length > maxChars) { lines.push(cur); cur = w; } else cur = next;
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    let last = kept[maxLines - 1];
    if (last.length > maxChars - 1) last = last.slice(0, maxChars - 1);
    kept[maxLines - 1] = last.replace(/[\s.,;:-]+$/, '') + '…';
    return kept;
  }
  return lines;
}

function frame(inner, bg = '#0d0e10') {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${U} ${U}" font-family="${FONT_FAMILY}">` +
    `<rect width="${U}" height="${U}" fill="${bg}"/>${inner}</svg>`;
}

function icon(name, x, y, size, color, strokeW = 1.9) {
  const k = size / 24;
  return `<g transform="translate(${x} ${y}) scale(${k})" fill="none" stroke="${color}" color="${color}" stroke-width="${strokeW}" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</g>`;
}

// Light keycap face for command keys, like the white Codex Micro keys.
function commandFace(name, label, opts = {}) {
  const { accent = null, badge = null, dim = false } = opts;
  const bg = dim ? '#9a9ca3' : '#e9eaee';
  let inner = `<defs><radialGradient id="g" cx="50%" cy="38%" r="70%"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="${bg}"/></radialGradient></defs>` +
    `<rect width="${U}" height="${U}" fill="url(#g)"/>`;
  if (accent) inner += `<rect x="4" y="4" width="${U - 8}" height="${U - 8}" rx="18" fill="none" stroke="${accent}" stroke-width="8"/>`;
  inner += icon(name, 38, 26, 68, '#1c1d21', 1.7);
  if (label) inner += `<text x="72" y="124" text-anchor="middle" font-size="17" font-weight="600" fill="#5d6068" letter-spacing="1.5">${esc(label.toUpperCase())}</text>`;
  if (badge !== null) {
    inner += `<circle cx="116" cy="28" r="20" fill="${accent || COLORS.input}"/>` +
      `<text x="116" y="36" text-anchor="middle" font-size="22" font-weight="700" fill="#111">${esc(badge)}</text>`;
  }
  return frame(inner, bg);
}

function glyph(state, cx, cy, r, tick) {
  const c = COLORS[state];
  if (state === 'done' || state === 'seen') {
    const fill = state === 'done' ? c : 'none';
    const stroke = state === 'done' ? '#0d0e10' : c;
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${c}" stroke-width="3"/>` +
      `<path d="M${cx - r * 0.45} ${cy + r * 0.02}l${r * 0.3} ${r * 0.32} ${r * 0.6}-${r * 0.62}" fill="none" stroke="${stroke}" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;
  }
  if (state === 'input') {
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c}"/>` +
      `<path d="M${cx} ${cy - r * 0.5}v${r * 0.55}" stroke="#0d0e10" stroke-width="4.5" stroke-linecap="round"/>` +
      `<circle cx="${cx}" cy="${cy + r * 0.45}" r="2.6" fill="#0d0e10"/>`;
  }
  if (state === 'error') {
    const d = r * 0.4;
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${c}"/>` +
      `<path d="M${cx - d} ${cy - d}l${2 * d} ${2 * d}M${cx + d} ${cy - d}l-${2 * d} ${2 * d}" stroke="#0d0e10" stroke-width="4" stroke-linecap="round"/>`;
  }
  if (state === 'working') {
    // Three dots, one lit per tick.
    let out = '';
    for (let i = 0; i < 3; i++) {
      out += `<circle cx="${cx - r * 0.75 + i * r * 0.75}" cy="${cy}" r="${r * 0.28}" fill="${c}" opacity="${i === tick % 3 ? 1 : 0.3}"/>`;
    }
    return out;
  }
  return `<circle cx="${cx}" cy="${cy}" r="${r * 0.7}" fill="none" stroke="${c}" stroke-width="3"/>`;
}

function ago(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

// One agent slot: dark face with a state-colored glow, title and age.
function slotFace(slot, tick) {
  if (!slot) {
    return frame(`<rect x="10" y="10" width="${U - 20}" height="${U - 20}" rx="18" fill="none" stroke="${COLORS.empty}" stroke-width="3" stroke-dasharray="7 7"/>`);
  }
  const st = slot.state;
  const c = COLORS[st];
  const pulse = st === 'working' ? (tick % 2 ? 0.5 : 0.26) : st === 'input' || st === 'error' ? 0.5 : st === 'done' ? 0.42 : 0.12;
  let inner = `<defs><radialGradient id="g" cx="50%" cy="0%" r="110%"><stop offset="0" stop-color="${c}" stop-opacity="${pulse}"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></radialGradient></defs>` +
    `<rect width="${U}" height="${U}" fill="url(#g)"/>` +
    `<rect x="3" y="3" width="${U - 6}" height="${U - 6}" rx="16" fill="none" stroke="${c}" stroke-opacity="${st === 'seen' || st === 'idle' ? 0.35 : 0.95}" stroke-width="5"/>`;
  inner += glyph(st, 30, 30, 15, tick);
  inner += `<text x="${U - 14}" y="37" text-anchor="end" font-size="19" font-weight="600" fill="#9ea2ad">${esc(ago(Date.now() - slot.since))}</text>`;
  const lines = wrap(slot.title, 13, 3);
  const titleColor = st === 'seen' || st === 'idle' ? '#b9bcc5' : '#ffffff';
  lines.forEach((ln, i) => {
    inner += `<text x="14" y="${70 + i * 22}" font-size="19" font-weight="600" fill="${titleColor}">${esc(ln)}</text>`;
  });
  const foot = st === 'idle' || st === 'seen' ? slot.project : LABELS[st];
  inner += `<text x="14" y="${U - 12}" font-size="16" font-weight="600" fill="${st === 'idle' || st === 'seen' ? '#6f7380' : c}">${esc(String(foot || '').slice(0, 16))}</text>`;
  if (slot.index !== undefined) {
    inner += `<text x="${U - 14}" y="${U - 12}" text-anchor="end" font-size="15" font-weight="600" fill="#4b4f59">${slot.index + 1}</text>`;
  }
  return frame(inner);
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function effortFace(level, pending, tick, efforts = EFFORTS, accent = '#a78bfa') {
  const list = Array.isArray(efforts) && efforts.length ? efforts : EFFORTS;
  const idx = Math.max(0, list.indexOf(level));
  const c = pending ? COLORS.input : accent;
  let inner = `<text x="72" y="30" text-anchor="middle" font-size="15" font-weight="600" fill="#8a8e99" letter-spacing="2">REASONING</text>`;
  inner += `<text x="72" y="76" text-anchor="middle" font-size="${String(level || '').length > 5 ? 30 : 34}" font-weight="700" fill="#fff">${esc(level || '?')}</text>`;
  const n = list.length;
  const w = n > 5 ? 12 : 14;
  const gap = 6;
  const step = w + gap;
  const start = Math.round((U - (n * step - gap)) / 2);
  const grow = n > 5 ? 5 : 6;
  for (let i = 0; i < n; i++) {
    const h = 10 + i * grow;
    inner += `<rect x="${start + i * step}" y="${112 - h}" width="${w}" height="${h}" rx="3" fill="${i <= idx ? c : '#2c2e35'}"/>`;
  }
  if (pending) {
    inner += `<text x="72" y="134" text-anchor="middle" font-size="14" font-weight="600" fill="${c}" opacity="${tick % 2 ? 1 : 0.45}">PRESS KNOB</text>`;
  } else {
    inner += `<text x="72" y="134" text-anchor="middle" font-size="14" font-weight="600" fill="#5d6068">TURN KNOB</text>`;
  }
  return frame(inner);
}

// source: { label: 'THIS PC' | host, remote: bool, forced: bool, online: bool,
//           providerLabel?: 'CLAUDE' | 'CODEX', providerAccent?: '#...', providerForced?: bool }
function pageFace(page, pages, overflow, source) {
  const remote = source && source.remote;
  const bg = remote ? '#dfe9ff' : '#e9eaee';
  const hasProv = !!(source && source.providerLabel);
  let inner = '';
  if (hasProv) {
    const ptag = String(source.providerLabel).toUpperCase().slice(0, 11);
    const pcol = source.providerAccent || '#5d6068';
    const psize = ptag.length > 8 ? 11 : 13;
    inner += `<rect x="12" y="6" width="120" height="22" rx="11" fill="${pcol}"/>` +
      `<text x="72" y="21" text-anchor="middle" font-size="${psize}" font-weight="700" fill="#fff" letter-spacing="${ptag.length > 8 ? 0.6 : 1.2}">${esc(ptag)}${source.providerForced ? ' •' : ''}</text>`;
    inner += icon(remote ? 'remote' : 'page', 54, 32, 36, '#1c1d21', 1.8);
    inner += `<text x="72" y="90" text-anchor="middle" font-size="22" font-weight="700" fill="#1c1d21">${page === 0 ? '1–6' : '7–12'}</text>`;
    inner += `<text x="72" y="109" text-anchor="middle" font-size="13" font-weight="600" fill="#5d6068">${pages > 1 ? `PAGE ${page + 1}/${pages}` : 'SLOTS'}${overflow ? ` +${overflow}` : ''}</text>`;
  } else {
    inner += icon(remote ? 'remote' : 'page', 50, 10, 44, '#1c1d21', 1.8);
    inner += `<text x="72" y="84" text-anchor="middle" font-size="22" font-weight="700" fill="#1c1d21">${page === 0 ? '1–6' : '7–12'}</text>`;
    inner += `<text x="72" y="105" text-anchor="middle" font-size="14" font-weight="600" fill="#5d6068">${pages > 1 ? `PAGE ${page + 1}/${pages}` : 'SLOTS'}${overflow ? ` +${overflow}` : ''}</text>`;
  }
  if (source) {
    const tag = String(source.label || '').toUpperCase().slice(0, 12);
    const color = source.online === false ? COLORS.error : remote ? '#2563eb' : '#5d6068';
    inner += `<rect x="10" y="116" width="124" height="22" rx="11" fill="${color}"/>` +
      `<text x="72" y="132" text-anchor="middle" font-size="12" font-weight="700" fill="#fff" letter-spacing="1">${esc(tag)}${source.forced ? ' •' : ''}</text>`;
  }
  return frame(inner, bg);
}

// Project filter key. name '' = all projects.
function projectFace(name, index, total, needsHere, needsElsewhere) {
  const all = !name;
  let inner = icon('folder', 46, 10, 52, '#1c1d21', 1.8);
  const label = all ? 'ALL' : name;
  const size = label.length > 11 ? 16 : label.length > 8 ? 19 : 23;
  inner += `<text x="72" y="90" text-anchor="middle" font-size="${size}" font-weight="700" fill="#1c1d21">${esc(label.slice(0, 15))}</text>`;
  inner += `<text x="72" y="114" text-anchor="middle" font-size="14" font-weight="600" fill="#5d6068" letter-spacing="1">${all ? 'PROJECTS' : `PROJECT ${index + 1}/${total}`}</text>`;
  if (needsHere) {
    inner += `<circle cx="118" cy="26" r="17" fill="${COLORS.input}"/><text x="118" y="33" text-anchor="middle" font-size="19" font-weight="700" fill="#111">${needsHere}</text>`;
  }
  if (needsElsewhere && !all) {
    inner += `<rect x="12" y="122" width="120" height="17" rx="8.5" fill="${COLORS.input}" opacity="0.9"/>` +
      `<text x="72" y="135" text-anchor="middle" font-size="12" font-weight="700" fill="#111">+${needsElsewhere} ELSEWHERE</text>`;
  }
  return frame(inner, all ? '#e9eaee' : '#eef7ea');
}

// Model key. `pending` is a pick made on the deck that the session has not been told about yet.
const MODELS = ['opus', 'sonnet', 'haiku', 'fable'];
const MODEL_TINT = { opus: '#a78bfa', sonnet: '#38bdf8', haiku: '#34d399', fable: '#fb923c' };

// The session record stores a full id like "claude-opus-5" or "claude-sonnet-5-5".
const modelFamily = id => MODELS.find(m => String(id || '').toLowerCase().includes(m)) || '';

// "claude-opus-5" -> "opus 5", "claude-sonnet-5-5" -> "sonnet 5.5". Shows the version,
// because "opus" alone does not tell you which Opus you are on.
function modelLabel(id) {
  const s = String(id || '').toLowerCase();
  const fam = modelFamily(s);
  if (!fam) return s ? s.replace(/^claude-/, '').slice(0, 12) : '?';
  const ver = (s.split(fam)[1] || '').replace(/^[-_]/, '').replace(/[-_]/g, '.');
  return ver ? `${fam} ${ver}` : fam;
}

function modelFace(model, pending, provider = null) {
  const famFn = (provider && provider.modelFamily) || modelFamily;
  const lblFn = (provider && provider.modelLabel) || modelLabel;
  const list = (provider && provider.modelsList ? provider.modelsList() : (provider && provider.models)) || MODELS;
  const tints = (provider && provider.modelTint) || MODEL_TINT;
  const fam = famFn(model);
  const name = lblFn(model);
  const c = (typeof tints === 'function' ? tints(model, list) : tints[fam]) || (provider && provider.accent) || '#8a8e99';
  let inner = `<text x="72" y="28" text-anchor="middle" font-size="15" font-weight="600" fill="#8a8e99" letter-spacing="2">MODEL</text>`;
  inner += icon('model', 54, 36, 36, c, 1.8);
  const size = name.length > 9 ? 22 : name.length > 6 ? 26 : 31;
  inner += `<text x="72" y="104" text-anchor="middle" font-size="${size}" font-weight="700" fill="#fff">${esc(name)}</text>`;
  const pickerOnly = !!(provider && provider.modelPickerOnly);
  const n = list.length;
  if (n > 0) {
    let i = list.findIndex(m => String(m).toLowerCase() === String(model || '').toLowerCase());
    if (i === -1) i = list.findIndex(m => famFn(m) === fam);
    const step = n > 5 ? 10 : 12;
    const start = 72 - ((n - 1) * step) / 2;
    for (let k = 0; k < n; k++) {
      inner += `<circle cx="${start + k * step}" cy="120" r="${k === i ? 4.5 : 3}" fill="${k === i ? c : '#34363d'}"/>`;
    }
  }
  inner += pending
    ? `<text x="72" y="140" text-anchor="middle" font-size="13" font-weight="700" fill="${COLORS.input}">${pending === 'next' ? 'NEXT SESSION' : pending === 'saved' ? 'SAVED' : 'SENDING…'}</text>`
    : `<text x="72" y="140" text-anchor="middle" font-size="13" font-weight="600" fill="#5d6068">${pickerOnly ? 'TAP TO PICK' : 'TAP TO CHANGE'}</text>`;
  return frame(inner);
}

// The three small screens on the top strip. They are a fraction of a key's size, so these
// are deliberately plain: one big glyph, or for the knob a level readout you can read at a
// glance. Anything with body text is unreadable at that size.
function stripFace(action, data = {}) {
  const bar = data.providerAccent ? `<rect x="0" y="0" width="${U}" height="6" fill="${data.providerAccent}"/>` : '';
  if (action === 'effort') {
    const list = Array.isArray(data.efforts) && data.efforts.length ? data.efforts : EFFORTS;
    const level = data.level || 'high';
    const idx = Math.max(0, list.indexOf(level));
    const c = data.pending ? COLORS.input : (data.providerAccent || '#a78bfa');
    let inner = bar;
    inner += `<text x="72" y="38" text-anchor="middle" font-size="19" font-weight="600" fill="#8a8e99" letter-spacing="1">EFFORT</text>`;
    inner += `<text x="72" y="86" text-anchor="middle" font-size="${level.length > 5 ? 32 : 38}" font-weight="700" fill="#fff">${esc(level)}</text>`;
    // Bars standing on a common baseline, growing to the right (5 for Claude, 6 for Codex).
    const n = list.length;
    const w = n > 5 ? 14 : 16;
    const gap = n > 5 ? 4 : 6;
    const step = w + gap;
    const start = Math.round((U - (n * step - gap)) / 2);
    const grow = n > 5 ? 5 : 6;
    for (let i = 0; i < n; i++) {
      const h = 10 + i * grow;
      inner += `<rect x="${start + i * step}" y="${128 - h}" width="${w}" height="${h}" rx="3" fill="${i <= idx ? c : '#2c2e35'}"/>`;
    }
    return frame(inner);
  }
  // Voice goes red and says LISTENING while dictation is running, so the state is visible
  // rather than something you have to remember.
  const live = action === 'voice' && data.listening;
  // While Voice is opening a closed app, before dictation can start.
  const opening = action === 'voice' && !live && data.opening;
  const tint = live ? '#ef4444' : opening ? COLORS.input : ({ voice: '#38bdf8', stop: '#ef4444' }[action] || '#c7c9d1');
  const label = live ? 'LISTENING' : opening ? 'OPENING' : ({ voice: 'VOICE', stop: 'STOP' }[action] || '');
  let inner = bar;
  if (live) inner += `<rect width="144" height="144" fill="${tint}" opacity="${data.tick % 2 ? 0.22 : 0.1}"/>`;
  inner += icon(action, 36, 18, 72, tint, 2.1);
  if (label) {
    inner += `<text x="72" y="128" text-anchor="middle" font-size="${label.length > 6 ? 17 : 20}" font-weight="700" fill="${tint}" letter-spacing="${label.length > 6 ? 1 : 2}">${label}</text>`;
  }
  return frame(inner);
}

function offlineFace(label) {
  return frame(`<rect x="10" y="10" width="${U - 20}" height="${U - 20}" rx="18" fill="none" stroke="${COLORS.error}" stroke-opacity="0.6" stroke-width="3" stroke-dasharray="7 7"/>` +
    `<text x="72" y="68" text-anchor="middle" font-size="17" font-weight="700" fill="${COLORS.error}">OFFLINE</text>` +
    `<text x="72" y="92" text-anchor="middle" font-size="14" font-weight="600" fill="#8a8e99">${esc(String(label || '').slice(0, 14))}</text>`);
}

// ---------- rasterising ----------
// Faces are drawn at the pad's native key size, so nothing is ever scaled twice.
function setKeySize(n) {
  const v = Math.max(16, Math.round(Number(n) || 0));
  if (v === S) return;
  S = v;
  cache.clear(); // every cached face was drawn at the old size
}
const keySize = () => S;

const cache = new Map();
function cached(key, make) {
  const hit = cache.get(key);
  if (hit) return hit;
  const out = make();
  if (cache.size > 300) cache.clear();
  cache.set(key, out);
  return out;
}

function render(svg) {
  if (!Resvg) throw new Error('@resvg/resvg-js is not installed, so key faces cannot be drawn');
  return new Resvg(svg, {
    fitTo: { mode: 'width', value: S },
    font: { fontFiles: FONT_FILES, loadSystemFonts: FONT_FILES.length === 0, defaultFontFamily: FONT_FAMILY },
  }).render();
}

// Raw RGBA pixels, for device code that has to rotate, mirror or swap channels before sending.
function toRgba(svg) {
  return cached(`rgba:${S}:${svg}`, () => {
    const img = render(svg);
    return { data: Buffer.from(img.pixels), width: img.width, height: img.height };
  });
}

function toPng(svg) {
  return cached(`png:${S}:${svg}`, () => Buffer.from(render(svg).asPng()));
}

// jpeg-js wants RGBA in, and most pads in this family want baseline JPEG out.
function encodeJpeg(rgba, quality = 90) {
  if (!jpeg) throw new Error('jpeg-js is not installed, so JPEG key images cannot be built');
  return Buffer.from(jpeg.encode({ data: rgba.data, width: rgba.width, height: rgba.height }, quality).data);
}

function toJpeg(svg, quality = 90) {
  return cached(`jpeg:${S}:${quality}:${svg}`, () => encodeJpeg(toRgba(svg), quality));
}

// Only used by tools/faces.js to preview the deck in a browser.
function toDataUrl(svg) {
  return `data:image/png;base64,${toPng(svg).toString('base64')}`;
}

module.exports = {
  slotFace, commandFace, effortFace, pageFace, projectFace, modelFace, stripFace, offlineFace,
  toRgba, toPng, toJpeg, encodeJpeg, toDataUrl,
  setKeySize, keySize, icon, frame,
  EFFORTS, MODELS, COLORS, ICONS, modelFamily, modelLabel,
};
