// Google Antigravity desktop app provider: SQLite summaries, annotations, transcripts, hooks, keystrokes.
const fs = require('fs');
const os = require('node:os');
const path = require('path');
const { fileURLToPath } = require('url');
const { HOME } = require('../platform');
const {
  STATE_DIR, DAY, loadConfig, readJson, cleanPath, projectRoot,
} = require('../store');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch { DatabaseSync = null; }

const AGY_DIR = path.join(HOME, '.gemini', 'antigravity');
const SUMMARIES_DB = path.join(AGY_DIR, 'conversation_summaries.db');
const ANNOTATIONS_DIR = path.join(AGY_DIR, 'annotations');
const BRAIN_DIR = path.join(AGY_DIR, 'brain');
const CONFIG_HOOKS = path.join(HOME, '.gemini', 'config', 'hooks.json');

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const MODEL_PALETTE = ['#4285f4', '#a78bfa', '#34d399', '#38bdf8', '#f59e0b'];

// Split "gemini-3.1-pro-high" -> { model: "gemini-3.1-pro", effort: "high" }.
function splitModelAndEffort(raw) {
  const s = String(raw || '').trim();
  if (!s) return { model: '', effort: '' };
  const m = /^(.*?)-(minimal|low|medium|high|xhigh|extra|max)$/i.exec(s);
  if (!m) return { model: s, effort: '' };
  const eff = m[2].toLowerCase() === 'extra' ? 'xhigh' : m[2].toLowerCase();
  return { model: m[1], effort: eff };
}

function modelFamily(id) {
  const { model } = splitModelAndEffort(id);
  const s = model.toLowerCase();
  if (!s) return '';
  if (s.includes('orchestrator')) return 'orchestrator';
  const g = /^gemini-\d+(?:\.\d+)?-([a-z0-9-]+)$/.exec(s);
  if (g) return g[1];
  const c = /^claude-([a-z]+)/.exec(s);
  if (c) return c[1];
  return s;
}

// "gemini-3.1-pro-high" -> "pro 3.1", "claude-opus-5-5-high" -> "opus 5.5".
function modelLabel(id) {
  const { model } = splitModelAndEffort(id);
  const s = model.toLowerCase();
  if (!s) return '?';
  if (s.includes('orchestrator')) return 'orchestrator';
  const g = /^gemini-(\d+(?:\.\d+)?)-([a-z0-9-]+)$/.exec(s);
  if (g) {
    const withVer = `${g[2]} ${g[1]}`;
    return withVer.length <= 12 ? withVer : g[2].slice(0, 12);
  }
  const c = /^claude-([a-z]+)(?:-([\d-]+))?/.exec(s);
  if (c) {
    const ver = c[2] ? c[2].replace(/-/g, '.') : '';
    return ver ? `${c[1]} ${ver}` : c[1];
  }
  return s.replace(/^(?:gemini|claude)-/, '').slice(0, 12);
}

function modelTint(id) {
  const fam = modelFamily(id);
  if (!fam) return '#8a8e99';
  let h = 0;
  for (let i = 0; i < fam.length; i++) h = (h * 31 + fam.charCodeAt(i)) >>> 0;
  return MODEL_PALETTE[h % MODEL_PALETTE.length];
}

function parseTimestamp(s) {
  if (!s) return 0;
  const ms = Date.parse(String(s).trim().replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : 0;
}

function firstWorkspacePath(urisJson) {
  if (!urisJson) return '';
  try {
    const arr = JSON.parse(urisJson);
    if (!Array.isArray(arr) || !arr.length) return '';
    const u = String(arr[0] || '');
    if (u.startsWith('file://')) return cleanPath(fileURLToPath(u));
    return cleanPath(u);
  } catch { return ''; }
}

// ---------- annotations/*.pbtxt (mtime-cached) ----------
const annCache = new Map(); // id -> { mtimeMs, title, archived, lastViewAt }
function readAnnotation(id) {
  const file = path.join(ANNOTATIONS_DIR, `${id}.pbtxt`);
  let st;
  try { st = fs.statSync(file); } catch { return { title: '', archived: false, lastViewAt: 0 }; }
  const hit = annCache.get(id);
  if (hit && hit.mtimeMs === st.mtimeMs) return hit;

  let title = '';
  let archived = false;
  let lastViewAt = 0;
  try {
    const txt = fs.readFileSync(file, 'utf8');
    const tm = /\btitle:\s*"((?:\\.|[^"\\])*)"/.exec(txt);
    if (tm) {
      try { title = JSON.parse(`"${tm[1]}"`); } catch { title = tm[1]; }
    }
    if (/\barchived:\s*true\b/.test(txt)) archived = true;
    const vm = /\blast_user_view_time:\s*\{\s*seconds:\s*(\d+)(?:\s+nanos:\s*(\d+))?/.exec(txt);
    if (vm) lastViewAt = Number(vm[1]) * 1000 + Math.floor(Number(vm[2] || 0) / 1e6);
  } catch {}

  const out = { mtimeMs: st.mtimeMs, title, archived, lastViewAt };
  if (annCache.size > 400) annCache.clear();
  annCache.set(id, out);
  return out;
}

// ---------- transcript.jsonl tail (mtime + size cached) ----------
const txCache = new Map(); // file -> { mtimeMs, size, tm, model, effort, state, at }
function readTranscriptTail(id) {
  const file = path.join(BRAIN_DIR, id, '.system_generated', 'logs', 'transcript.jsonl');
  let st;
  try { st = fs.statSync(file); } catch { return { tm: 0, model: '', effort: '', state: null, at: 0 }; }
  const hit = txCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;

  let model = '';
  let effort = '';
  let state = null;
  let at = 0;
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
      if (!model && j.model) {
        const parsed = splitModelAndEffort(j.model);
        model = parsed.model;
        effort = parsed.effort;
      }
      if (!state) {
        const ts = parseTimestamp(j.created_at) || st.mtimeMs;
        const stStr = String(j.status || '').toUpperCase();
        const typeStr = String(j.type || '').toUpperCase();
        if (stStr.includes('WAIT')) { state = 'input'; at = ts; }
        else if (stStr === 'RUNNING') { state = 'working'; at = ts; }
        else if (typeStr === 'ERROR_MESSAGE' || stStr === 'ERROR') { state = 'error'; at = ts; }
        else if (stStr === 'DONE') { state = 'done'; at = ts; }
      }
      if (model && state) break;
    }
  } catch {} finally {
    try { if (fd !== null) fs.closeSync(fd); } catch {}
  }

  const out = { mtimeMs: st.mtimeMs, size: st.size, tm: st.mtimeMs, model, effort, state, at };
  if (txCache.size > 400) txCache.clear();
  txCache.set(file, out);
  return out;
}

function hookStates() {
  const byKey = new Map();
  let files = [];
  try { files = fs.readdirSync(STATE_DIR); } catch { return []; }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const j = readJson(path.join(STATE_DIR, f));
    if (!j || !j.key || j.agent !== 'antigravity') continue;
    if (!(byKey.get(j.key) && byKey.get(j.key).at >= j.at)) byKey.set(j.key, j);
  }
  return [...byKey.values()];
}

function statusFromDb(status, stepCount) {
  const s = String(status || '').toUpperCase();
  if (s.includes('WAIT')) return 'input';
  if (s.includes('RUNNING') || s.includes('CANCELLING')) return 'working';
  if (s.includes('ERROR') || s.includes('FAIL')) return 'error';
  if (s.includes('IDLE')) return stepCount > 0 ? 'done' : null;
  return null;
}

function snapshot(cfg = loadConfig()) {
  const now = Date.now();
  const since = now - Math.max(cfg.windowHours * 3600 * 1000, cfg.projectDays * DAY);
  const records = [];
  if (DatabaseSync && fs.existsSync(SUMMARIES_DB)) {
    let db = null;
    try {
      db = new DatabaseSync(SUMMARIES_DB, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 250;');
      const rows = db.prepare(`
        SELECT conversation_id, title, preview, status, step_count,
               last_modified_time, last_user_input_time, workspace_uris,
               not_fully_idle, killed, project_id
        FROM conversation_summaries
        WHERE parent_conversation_id = ''
          AND nesting_depth = 0
          AND killed = 0
        ORDER BY last_modified_time DESC
        LIMIT 200
      `).all();

      for (const row of rows) {
        const modAt = parseTimestamp(row.last_modified_time);
        const userAt = parseTimestamp(row.last_user_input_time);
        const lastActivityAt = Math.max(modAt, userAt);
        const ann = readAnnotation(row.conversation_id);
        if (ann.archived) continue;
        // Keep recent conversations plus the most recently viewed one (for focused model/effort).
        const recent = lastActivityAt >= since || ann.lastViewAt >= since;
        if (!recent && records.length > 0) continue;

        const cwd = firstWorkspacePath(row.workspace_uris);
        const root = cwd ? projectRoot(cwd) : '';
        const activeWin = now - lastActivityAt < cfg.windowHours * 3600 * 1000 + DAY;
        const tx = activeWin ? readTranscriptTail(row.conversation_id) : { tm: 0, model: '', effort: '', state: null, at: 0 };
        const dbState = statusFromDb(row.status, row.step_count || 0);
        const rolloutState = dbState === 'working' || dbState === 'input' || dbState === 'error'
          ? dbState
          : (tx.state || dbState);

        records.push({
          id: row.conversation_id,
          cliSessionId: row.conversation_id,
          transcriptPath: path.join(BRAIN_DIR, row.conversation_id, '.system_generated', 'logs', 'transcript.jsonl'),
          title: ann.title || row.title || row.preview || '',
          cwd,
          root,
          archived: false,
          effort: tx.effort || '',
          model: tx.model || '',
          createdAt: userAt || modAt,
          lastActivityAt: Math.max(lastActivityAt, tx.at || 0),
          lastFocusedAt: ann.lastViewAt || 0,
          completedTurns: row.step_count > 0 ? 1 : 0,
          tm: tx.tm,
          rolloutState,
          rolloutAt: tx.at || lastActivityAt,
        });
      }
    } catch {} finally {
      try { if (db) db.close(); } catch {}
    }
  }

  return {
    now,
    host: process.env.COMPUTERNAME || os.hostname(),
    provider: 'antigravity',
    desktopOnly: true,
    records,
    hooks: hookStates(),
  };
}

function diagnose() {
  const count = dir => { try { return fs.readdirSync(dir).length; } catch { return -1; } };
  let hooked = false;
  try { hooked = fs.readFileSync(CONFIG_HOOKS, 'utf8').includes('antigravity-deck-hook'); } catch {}
  return {
    host: process.env.COMPUTERNAME || os.hostname(),
    node: process.version,
    sqliteAvailable: !!DatabaseSync,
    antigravityDir: AGY_DIR,
    summariesDb: { path: SUMMARIES_DB, exists: fs.existsSync(SUMMARIES_DB) },
    annotationsDir: { dir: ANNOTATIONS_DIR, entries: count(ANNOTATIONS_DIR) },
    hooksJson: { path: CONFIG_HOOKS, hasDeckHook: hooked },
    hookFileExists: fs.existsSync(path.join(HOME, '.gemini', 'config', 'hooks', 'antigravity-deck-hook.mjs')),
  };
}

function matchesWindow(fg) {
  if (!fg) return false;
  return /^antigravity$/i.test(String(fg.proc || ''));
}

// Clean title for the Ctrl+K Conversations command palette search box.
function paletteQuery(title) {
  return String(title || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

module.exports = {
  id: 'antigravity',
  label: 'ANTIGRAVITY',
  accent: '#4285f4',
  efforts: EFFORTS,
  defaultEffort: 'medium',
  models: [],
  defaultModel: '',
  // Antigravity App uses the Ctrl+/ model selector rather than /model or /effort slash commands.
  modelPickerOnly: true,
  modelTint,
  modelFamily,
  modelLabel,
  modelsList: () => [],
  effortsFor: () => EFFORTS,
  matchesWindow,
  snapshot,
  diagnose,
  jumpUrl: () => null,
  newUrl: () => null,
  actions: {
    jump: s => {
      if (!s) return null;
      const q = paletteQuery(s.title);
      if (!q) return [{ op: 'focus' }];
      return [{
        op: 'seq',
        steps: [
          { keys: '^k' },
          { wait: 220 },
          { type: q, enter: false },
          { wait: 220 },
          { keys: '{ENTER}' },
        ],
      }];
    },
    newSession: (_folder, projectName) => (projectName
      ? [{
        op: 'seq',
        steps: [
          { keys: '^+k' },
          { wait: 200 },
          { type: paletteQuery(projectName), enter: false },
          { wait: 200 },
          { keys: '{ENTER}' },
        ],
      }]
      : [{ op: 'keys', keys: '^n' }]),
    approve: () => [{ op: 'keys', keys: '%{ENTER}' }],
    reject: long => (long
      ? [{ op: 'seq', steps: [{ keys: '^l' }, { wait: 60 }, { keys: '^a{BACKSPACE}' }] }]
      : [{ op: 'keys', keys: '%+{BACKSPACE}' }]),
    stop: () => [{ op: 'keys', keys: '^d' }],
    voiceToggle: () => [{ op: 'keys', keys: '^m' }],
    voiceSend: () => [{ op: 'keys', keys: '{ENTER}' }],
    ship: () => [{ op: 'seq', steps: [{ keys: '^l' }, { wait: 80 }, { type: 'push', enter: true }] }],
    plan: long => [{
      op: 'seq',
      steps: [
        { keys: '^l' },
        { wait: 80 },
        { type: long ? '/boost' : '/plan', enter: false },
        { wait: 180 },
        { keys: '{ENTER}' },
      ],
    }],
    openModelSelector: () => [{ op: 'keys', keys: '^/' }],
    applyModel: () => [{ op: 'keys', keys: '^/' }],
    applyEffort: () => [{ op: 'keys', keys: '^/' }],
  },
};
