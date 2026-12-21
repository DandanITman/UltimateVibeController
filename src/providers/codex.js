// OpenAI Codex Desktop provider: SQLite thread records, hook states, deep links, models, keystrokes.
const fs = require('fs');
const os = require('node:os');
const path = require('path');
const { HOME, LOCAL, IS_MAC } = require('../platform');
const {
  STATE_DIR, DAY, loadConfig, readJson, cleanPath, projectRoot,
} = require('../store');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { DatabaseSync = null; }

const CODEX_DIR = path.join(HOME, '.codex');
const MODELS_CACHE = path.join(CODEX_DIR, 'models_cache.json');
const GLOBAL_STATE_DB = path.join(CODEX_DIR, '.codex-global-state.sqlite');
const HOOKS_FILE = path.join(CODEX_DIR, 'hooks.json');
const DESKTOP_ORIGINATORS = ['Codex Desktop', 'codex_work_desktop'];

const DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const DEFAULT_MODELS = [];
const MODEL_PALETTE = ['#f59e0b', '#a78bfa', '#34d399', '#38bdf8', '#f472b6'];

// Display labels used in Codex Desktop's /reasoning slash submenu.
// Most levels are simple Title Case; only `low` ("Light") and `xhigh` ("Extra High") differ.
const EFFORT_LABELS = { low: 'Light', xhigh: 'Extra High' };
const effortLabel = level => EFFORT_LABELS[level] || (level ? level[0].toUpperCase() + level.slice(1) : '');

// Locate the active state_*.sqlite DB (currently state_5.sqlite; picks highest version if bumped).
function findStateDb() {
  try {
    const files = fs.readdirSync(CODEX_DIR)
      .map(f => { const m = /^state_(\d+)\.sqlite$/i.exec(f); return m ? { f, n: Number(m[1]) } : null; })
      .filter(Boolean)
      .sort((a, b) => b.n - a.n);
    if (files.length) return path.join(CODEX_DIR, files[0].f);
  } catch {}
  return path.join(CODEX_DIR, 'state_5.sqlite');
}

// MSIX Store builds may redirect %LOCALAPPDATA% writes from hooks into Packages\OpenAI.Codex_*\LocalCache.
function codexPackages() {
  if (IS_MAC) return [];
  try {
    return fs.readdirSync(path.join(LOCAL, 'Packages'))
      .filter(d => /^OpenAI\.Codex_/i.test(d))
      .map(d => path.join(LOCAL, 'Packages', d, 'LocalCache'));
  } catch { return []; }
}

function stateDirs() {
  return [STATE_DIR, ...codexPackages().map(p => path.join(p, 'Local', 'ClaudeDeck', 'state'))];
}

// ---------- models cache (mtime-cached) ----------
let modelsCache = { mtimeMs: 0, entries: [], bySlug: new Map() };
function loadModelsCache() {
  let st;
  try { st = fs.statSync(MODELS_CACHE); } catch { return modelsCache; }
  if (st.mtimeMs === modelsCache.mtimeMs) return modelsCache;
  const j = readJson(MODELS_CACHE);
  const raw = (j && Array.isArray(j.models)) ? j.models : [];
  const entries = [];
  const bySlug = new Map();
  for (const m of raw) {
    if (!m || !m.slug) continue;
    const item = {
      slug: m.slug,
      displayName: m.display_name || m.slug,
      visibility: m.visibility || '',
      defaultEffort: m.default_reasoning_level || 'high',
      efforts: Array.isArray(m.supported_reasoning_levels) && m.supported_reasoning_levels.length
        ? m.supported_reasoning_levels.map(x => x.effort).filter(Boolean)
        : DEFAULT_EFFORTS,
    };
    bySlug.set(item.slug.toLowerCase(), item);
    if (!item.visibility || item.visibility === 'list') entries.push(item);
  }
  modelsCache = { mtimeMs: st.mtimeMs, entries, bySlug };
  return modelsCache;
}

function modelFamily(id) {
  const s = String(id || '').toLowerCase().trim();
  if (!s) return '';
  const m = /^gpt-\d+(?:\.\d+)?[-_\s]+([a-z0-9-]+)$/.exec(s);
  if (m) return m[1];
  return s.replace(/^gpt-/, '');
}

// "gpt-5.3-codex" -> "codex 5.3", "gpt-5.3-codex-mini" -> "codex-mini", "gpt-5-mini" -> "mini 5".
function modelLabel(id) {
  const s = String(id || '').toLowerCase().trim();
  if (!s) return '?';
  const m = /^gpt-(\d+(?:\.\d+)?)[-_\s]+([a-z0-9-]+)$/.exec(s);
  if (m) {
    const withVer = `${m[2]} ${m[1]}`;
    return withVer.length <= 12 ? withVer : m[2].slice(0, 12);
  }
  return s.replace(/^gpt-/, '').slice(0, 12);
}

// One newest model per family from models_cache.json (up to 5 entries),
// or user override via `codexModels` in config.json.
function modelsList(cfg = loadConfig()) {
  if (Array.isArray(cfg.codexModels) && cfg.codexModels.length) return cfg.codexModels;
  const { entries } = loadModelsCache();
  if (!entries.length) return DEFAULT_MODELS;
  const seen = new Set();
  const out = [];
  for (const e of entries) {
    const fam = modelFamily(e.slug);
    if (seen.has(fam)) continue;
    seen.add(fam);
    out.push(e.slug);
    if (out.length >= 5) break;
  }
  return out;
}

function modelTint(id, list = modelsList()) {
  const fam = modelFamily(id);
  if (!fam) return '#8a8e99';
  const idx = list.findIndex(m => modelFamily(m) === fam);
  if (idx !== -1) return MODEL_PALETTE[idx % MODEL_PALETTE.length];
  let h = 0;
  for (let i = 0; i < fam.length; i++) h = (h * 31 + fam.charCodeAt(i)) >>> 0;
  return MODEL_PALETTE[h % MODEL_PALETTE.length];
}

function modelDisplayName(slug) {
  const { bySlug } = loadModelsCache();
  const hit = bySlug.get(String(slug || '').toLowerCase());
  return hit ? hit.displayName : String(slug || '');
}

function effortsFor(modelId) {
  const { bySlug } = loadModelsCache();
  const hit = bySlug.get(String(modelId || '').toLowerCase());
  return hit && hit.efforts.length ? hit.efforts : DEFAULT_EFFORTS;
}

// ---------- global state DB (focused thread, unread fallback, workspace root hints) ----------
let globalCache = { stamp: '', focusedId: '', unreadIds: new Set(), rootHints: {} };
function readGlobalState() {
  if (!DatabaseSync) return globalCache;
  let stamp = '';
  try {
    const s1 = fs.statSync(GLOBAL_STATE_DB);
    let s2 = 0;
    try { s2 = fs.statSync(`${GLOBAL_STATE_DB}-wal`).mtimeMs; } catch {}
    stamp = `${s1.mtimeMs}:${s1.size}:${s2}`;
  } catch { return globalCache; }
  if (stamp === globalCache.stamp) return globalCache;

  let db = null;
  try {
    db = new DatabaseSync(GLOBAL_STATE_DB, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 200;');
    const get = (scope, key) => {
      const row = db.prepare('SELECT value FROM settings WHERE scope = ? AND key = ?').get(scope, key);
      if (!row) return null;
      try { return JSON.parse(row.value); } catch { return row.value; }
    };
    const owner = get('global', 'electron-renderer-content-owner');
    let focusedId = '';
    let rootHints = {};
    if (typeof owner === 'string' && owner) {
      const route = get(`electron-owner-atoms:${owner}`, 'desktop-last-route-v1');
      if (typeof route === 'string') {
        const m = /\/(?:local|threads)\/([0-9a-f-]{32,})/i.exec(route);
        if (m) focusedId = m[1];
      }
      const hints = get('global', `electron-owner-value:thread-workspace-root-hints:${owner}`);
      if (hints && typeof hints === 'object') rootHints = hints;
    }
    const unreadIds = new Set();
    const readState = get('global', 'electron-thread-read-state-v1');
    if (readState && readState.unreadByIdentity && typeof readState.unreadByIdentity === 'object') {
      for (const perAcct of Object.values(readState.unreadByIdentity)) {
        if (!perAcct || typeof perAcct !== 'object') continue;
        for (const list of Object.values(perAcct)) {
          if (Array.isArray(list)) for (const id of list) if (typeof id === 'string') unreadIds.add(id);
        }
      }
    }
    globalCache = { stamp, focusedId, unreadIds, rootHints };
  } catch {} finally {
    try { if (db) db.close(); } catch {}
  }
  return globalCache;
}

// ---------- rollout tail reader (fallback working/done when no hook has fired) ----------
const rolloutCache = new Map(); // file -> { mtimeMs, size, state, at, model, effort }
function readRolloutTail(filePath) {
  const file = cleanPath(filePath);
  if (!file) return { tm: 0, state: null, at: 0, model: '', effort: '' };
  let st;
  try { st = fs.statSync(file); } catch { return { tm: 0, state: null, at: 0, model: '', effort: '' }; }
  const hit = rolloutCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;

  let state = null;
  let at = 0;
  let model = '';
  let effort = '';
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const len = Math.min(st.size, 32768);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const ln = lines[i].trim();
      if (!ln || ln[0] !== '{') continue;
      let j;
      try { j = JSON.parse(ln); } catch { continue; }
      if (!model && j.type === 'turn_context' && j.payload) {
        if (j.payload.model) model = j.payload.model;
        if (j.payload.effort) effort = j.payload.effort;
      }
      if (!state && j.type === 'event_msg' && j.payload) {
        const pt = j.payload.type;
        const ts = Date.parse(j.timestamp || '') || st.mtimeMs;
        if (pt === 'task_started') { state = 'working'; at = ts; }
        else if (pt === 'task_complete') { state = 'done'; at = ts; }
        else if (pt === 'turn_aborted') {
          state = (j.payload.reason && /error|fail/i.test(String(j.payload.reason))) ? 'error' : 'done';
          at = ts;
        } else if (pt === 'error' || pt === 'stream_error') {
          state = 'error'; at = ts;
        }
      }
      if (state && model && effort) break;
    }
  } catch {} finally {
    try { if (fd !== null) fs.closeSync(fd); } catch {}
  }

  const out = { mtimeMs: st.mtimeMs, size: st.size, tm: st.mtimeMs, state, at, model, effort };
  if (rolloutCache.size > 400) rolloutCache.clear();
  rolloutCache.set(file, out);
  return out;
}

function hookStates() {
  const byKey = new Map();
  for (const dir of stateDirs()) {
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const j = readJson(path.join(dir, f));
      if (!j || !j.key || j.agent !== 'codex') continue;
      if (!(byKey.get(j.key) && byKey.get(j.key).at >= j.at)) byKey.set(j.key, j);
    }
  }
  return [...byKey.values()];
}

function mapThreadRow(row, gstate, cfg, now) {
  const cwd = cleanPath(row.cwd || '');
  const hint = gstate.rootHints[row.id];
  const root = projectRoot(hint || cwd);
  const activeWin = now - (row.updated_at_ms || 0) < cfg.windowHours * 3600 * 1000 + DAY;
  const tail = activeWin && row.rollout_path ? readRolloutTail(row.rollout_path) : { tm: 0, state: null, at: 0, model: '', effort: '' };
  const hasReceipt = row.last_published_turn != null || row.first_unread_turn != null;
  const unread = row.first_unread_turn != null || gstate.unreadIds.has(row.id);
  const read = hasReceipt ? !unread : false;
  return {
    id: row.id,
    cliSessionId: row.id,
    transcriptPath: cleanPath(row.rollout_path || ''),
    title: row.name || row.title || row.first_user_message || '',
    cwd,
    root,
    archived: !!row.archived,
    effort: row.reasoning_effort || tail.effort || '',
    model: row.model || tail.model || '',
    createdAt: row.created_at_ms || 0,
    lastActivityAt: Math.max(row.updated_at_ms || 0, tail.at || 0),
    lastFocusedAt: gstate.focusedId === row.id ? now : (row.updated_at_ms || 0),
    focused: gstate.focusedId === row.id,
    read,
    completedTurns: row.last_published_turn || tail.state === 'done' ? 1 : 0,
    tm: tail.tm,
    rolloutState: tail.state,
    rolloutAt: tail.at,
  };
}

function snapshot(cfg = loadConfig()) {
  const now = Date.now();
  const since = now - Math.max(cfg.windowHours * 3600 * 1000, cfg.projectDays * DAY);
  const records = [];
  if (DatabaseSync) {
    const dbPath = findStateDb();
    const gstate = readGlobalState();
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 250;');
      const placeholders = DESKTOP_ORIGINATORS.map(() => '?').join(',');
      const rows = db.prepare(`
        SELECT t.id, t.name, t.title, t.cwd, t.model, t.reasoning_effort,
               t.archived, t.created_at_ms, t.updated_at_ms, t.rollout_path,
               t.first_user_message,
               r.first_unread_turn, r.last_published_turn
        FROM threads t
        LEFT JOIN thread_read_receipts r ON r.thread_id = t.id
        WHERE t.thread_source = 'user'
          AND t.archived = 0
          AND t.originator IN (${placeholders})
          AND t.updated_at_ms >= ?
        ORDER BY t.updated_at_ms DESC
      `).all(...DESKTOP_ORIGINATORS, since);
      const seenIds = new Set();
      for (const row of rows) {
        seenIds.add(row.id);
        records.push(mapThreadRow(row, gstate, cfg, now));
      }
      // Always include the currently open desktop thread (even if older than projectDays)
      // so the Model key and Effort knob show the open thread's real settings.
      if (gstate.focusedId && !seenIds.has(gstate.focusedId)) {
        const frow = db.prepare(`
          SELECT t.id, t.name, t.title, t.cwd, t.model, t.reasoning_effort,
                 t.archived, t.created_at_ms, t.updated_at_ms, t.rollout_path,
                 t.first_user_message,
                 r.first_unread_turn, r.last_published_turn
          FROM threads t
          LEFT JOIN thread_read_receipts r ON r.thread_id = t.id
          WHERE t.id = ? AND t.archived = 0
        `).get(gstate.focusedId);
        if (frow) records.push(mapThreadRow(frow, gstate, cfg, now));
      }
    } catch {} finally {
      try { if (db) db.close(); } catch {}
    }
  }
  return {
    now,
    host: process.env.COMPUTERNAME || os.hostname(),
    provider: 'codex',
    desktopOnly: true,
    records,
    hooks: hookStates(),
  };
}

function diagnose() {
  const count = dir => { try { return fs.readdirSync(dir).length; } catch { return -1; } };
  let hooked = false;
  try { hooked = fs.readFileSync(HOOKS_FILE, 'utf8').includes('codex-deck-hook'); } catch {}
  const dbPath = findStateDb();
  return {
    host: process.env.COMPUTERNAME || os.hostname(),
    node: process.version,
    sqliteAvailable: !!DatabaseSync,
    codexDir: CODEX_DIR,
    stateDb: { path: dbPath, exists: fs.existsSync(dbPath) },
    globalStateDb: { path: GLOBAL_STATE_DB, exists: fs.existsSync(GLOBAL_STATE_DB) },
    modelsCache: { path: MODELS_CACHE, exists: fs.existsSync(MODELS_CACHE), listCount: loadModelsCache().entries.length },
    codexPackages: codexPackages(),
    stateDirs: stateDirs().map(d => ({ dir: d, entries: count(d) })),
    hooksJsonHasDeckHook: hooked,
    hookFileExists: fs.existsSync(path.join(CODEX_DIR, 'hooks', 'codex-deck-hook.mjs')),
  };
}

// Codex Desktop runs as ChatGPT.exe inside WindowsApps\OpenAI.Codex_* — require the package path
// for ChatGPT.exe so the regular ChatGPT desktop app never triggers Codex mode.
function matchesWindow(fg) {
  if (!fg) return false;
  const p = String(fg.path || '');
  const proc = String(fg.proc || '');
  // macOS: match the bundle id, because the Codex desktop app now ships as ChatGPT.app.
  if (fg.bundle === 'com.openai.codex') return true;
  if (/OpenAI\.Codex/i.test(p)) return true;
  if (/^codex$/i.test(proc)) return true;
  return false;
}

module.exports = {
  id: 'codex',
  label: 'CODEX',
  accent: '#10a37f',
  efforts: DEFAULT_EFFORTS,
  defaultEffort: 'high',
  models: DEFAULT_MODELS,
  defaultModel: () => modelsList()[0] || '',
  modelTint,
  modelFamily,
  modelLabel,
  modelsList,
  effortsFor,
  matchesWindow,
  snapshot,
  diagnose,
  jumpUrl: s => (s && s.hostId ? `codex://threads/${encodeURIComponent(s.hostId)}` : null),
  newUrl: folder => (folder ? `codex://threads/new?path=${encodeURIComponent(cleanPath(folder))}` : 'codex://threads/new'),
  actions: {
    jump: s => (s && s.hostId ? [{ op: 'open', url: `codex://threads/${encodeURIComponent(s.hostId)}` }] : null),
    newSession: folder => [{ op: 'open', url: folder ? `codex://threads/new?path=${encodeURIComponent(cleanPath(folder))}` : 'codex://threads/new' }],
    approve: () => [{ op: 'keys', keys: '{ENTER}' }],
    reject: long => (long
      ? [{ op: 'seq', steps: [{ keys: '%l' }, { wait: 60 }, { keys: '^a{BACKSPACE}' }] }]
      : [{ op: 'keys', keys: '{ESC}' }]),
    // Codex uses double-Escape within 2s to interrupt a running turn (1st arms confirmation, 2nd stops).
    stop: () => [{ op: 'seq', steps: [{ keys: '{ESC}' }, { wait: 160 }, { keys: '{ESC}' }] }],
    voiceToggle: () => [{ op: 'keys', keys: '^+d' }],
    voiceSend: () => [{ op: 'keys', keys: '{ENTER}' }],
    ship: () => [{ op: 'seq', steps: [{ keys: '%l' }, { wait: 80 }, { type: 'push', enter: true }] }],
    plan: long => [{
      op: 'seq',
      steps: [
        { keys: '%l' },
        { wait: 80 },
        { type: long ? '/review' : '/plan', enter: false },
        { wait: 180 },
        { keys: '{ENTER}' },
      ],
    }],
    // Alt+M (composer.openRecentModels) opens the /model submenu directly even with draft text.
    applyModel: next => [{
      op: 'seq',
      steps: [
        { keys: '%l' },
        { wait: 80 },
        { keys: '%m' },
        { wait: 200 },
        { type: modelDisplayName(next), enter: false },
        { wait: 180 },
        { keys: '{ENTER}' },
      ],
    }],
    applyEffort: level => [{
      op: 'seq',
      steps: [
        { keys: '%l' },
        { wait: 80 },
        { type: '/reasoning', enter: false },
        { wait: 180 },
        { keys: '{ENTER}' },
        { wait: 160 },
        { type: effortLabel(level), enter: false },
        { wait: 160 },
        { keys: '{ENTER}' },
      ],
    }],
  },
};
