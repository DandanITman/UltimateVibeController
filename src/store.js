// Builds the session list from two sources:
// 1. The Claude desktop app's own session records (title, archived, effort, post-turn status).
// 2. The state files our Claude Code hook writes (live working / needs-you / error).
// snapshot() reads both on this PC. The remote agent serves the same snapshot over the network,
// so a Store can show either this PC or a remote one.
const fs = require('fs');
const path = require('path');

const { LOCAL, ROAMING: APPDATA, DECK_DIR, CLAUDE_HOME, IS_MAC } = require('./platform');
const STATE_DIR = path.join(DECK_DIR, 'state');

// The Store (MSIX) build of Claude redirects its AppData writes, and those of the hooks it runs,
// into %LOCALAPPDATA%\Packages\<Claude package>\LocalCache. Look in both places.
function claudePackages() {
  if (IS_MAC) return [];
  try {
    return fs.readdirSync(path.join(LOCAL, 'Packages')).filter(d => /claude/i.test(d)).map(d => path.join(LOCAL, 'Packages', d, 'LocalCache'));
  } catch { return []; }
}
function desktopRoots() {
  return [path.join(APPDATA, 'Claude', 'claude-code-sessions'), ...claudePackages().map(p => path.join(p, 'Roaming', 'Claude', 'claude-code-sessions'))];
}
function stateDirs() {
  return [STATE_DIR, ...claudePackages().map(p => path.join(p, 'Local', 'ClaudeDeck', 'state'))];
}
const CONFIG_FILE = path.join(DECK_DIR, 'config.json');
const PROJECTS_DIR = path.join(CLAUDE_HOME, 'projects');
const DAY = 86400 * 1000;

const DEFAULT_CONFIG = {
  windowHours: 12,        // show sessions active in the last N hours
  projectDays: 7,         // the Project key cycles through projects active in the last N days
  projectCount: 5,        // ... at most this many, most recent first
  slotCount: 12,          // 6 keys x 2 pages
  blockedState: 'input',  // desktop "blocked" (waiting on your word) -> input (yellow) or error (red)
  workingFallbackSec: 20, // no hook data: treat a session as working if its transcript changed this recently
  remotes: {},            // { "<rdp host name>": { "url": "http://<tailscale ip>:47615", "token": "..." } }
};

function loadConfig() {
  try { return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }; } catch { return { ...DEFAULT_CONFIG }; }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Claude Code appends to the session transcript all through a turn, so a fresh mtime means "working".
function transcriptMtime(cwd, cliSessionId) {
  if (!cwd || !cliSessionId) return 0;
  const dir = String(cwd).replace(/[^A-Za-z0-9]/g, '-');
  try { return fs.statSync(path.join(PROJECTS_DIR, dir, `${cliSessionId}.jsonl`)).mtimeMs; } catch { return 0; }
}

// The repo a session belongs to. Worktrees count as their main repo.
function projectRoot(cwd, anchors) {
  let p = '';
  if (anchors && anchors.commonDir && /[\\/]\.git$/i.test(anchors.commonDir)) p = anchors.commonDir.replace(/[\\/]\.git$/i, '');
  else if (anchors && anchors.gitRoot) p = anchors.gitRoot;
  else p = cwd || '';
  return p.replace(/[\\/]\.(claude[\\/])?worktrees[\\/].*$/i, '').replace(/[\\/]+$/, '');
}

// Desktop session records are 50-100 KB each and there can be hundreds. Parse only changed files.
const recordCache = new Map(); // file -> { mtimeMs, rec }
function desktopRecords(sinceMs) {
  const out = [];
  for (const root of desktopRoots()) {
  let accounts = [];
  try { accounts = fs.readdirSync(root); } catch { continue; }
  for (const a of accounts) {
    let orgs = [];
    try { orgs = fs.readdirSync(path.join(root, a)); } catch { continue; }
    for (const o of orgs) {
      const dir = path.join(root, a, o);
      let files = [];
      try { files = fs.readdirSync(dir); } catch { continue; }
      for (const f of files) {
        if (!f.startsWith('local_') || !f.endsWith('.json')) continue;
        const file = path.join(dir, f);
        let st;
        try { st = fs.statSync(file); } catch { continue; }
        if (st.mtimeMs < sinceMs) continue;
        const hit = recordCache.get(file);
        if (hit && hit.mtimeMs === st.mtimeMs) { out.push(hit.rec); continue; }
        const j = readJson(file);
        if (!j || !j.sessionId) continue;
        const rec = {
          id: j.sessionId,
          cliSessionId: j.cliSessionId || '',
          title: j.title || '',
          cwd: j.cwd || '',
          root: projectRoot(j.originCwd || j.cwd, j.gitAnchors),
          archived: !!j.isArchived,
          effort: j.effort || '',
          // Full id, e.g. "claude-opus-5". The deck shortens it for display.
          model: j.model || '',
          createdAt: j.createdAt || 0,
          lastActivityAt: j.lastActivityAt || 0,
          lastFocusedAt: j.lastFocusedAt || 0,
          latestUserFrameAt: j.latestUserFrameAt || 0,
          completedTurns: j.completedTurns || 0,
          summary: j.postTurnSummary ? { status_category: j.postTurnSummary.status_category, status_detail: j.postTurnSummary.status_detail, needs_action: j.postTurnSummary.needs_action } : null,
          summaryFresh: !!(j.postTurnSummary && j.postTurnSummaryFor && j.postTurnSummaryFor === j.lastAssistantUuid),
        };
        recordCache.set(file, { mtimeMs: st.mtimeMs, rec });
        out.push(rec);
      }
    }
  }
  }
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
      if (j && j.key && !(byKey.get(j.key) && byKey.get(j.key).at >= j.at)) byKey.set(j.key, j);
    }
  }
  return [...byKey.values()];
}

// Where this PC keeps things, for troubleshooting a remote PC without file access. Paths and counts only.
function diagnose() {
  const count = dir => { try { return fs.readdirSync(dir).length; } catch { return -1; } };
  const settings = path.join(CLAUDE_HOME, 'settings.json');
  let hooked = false;
  try { hooked = fs.readFileSync(settings, 'utf8').includes('claude-deck-hook'); } catch {}
  return {
    host: process.env.COMPUTERNAME || require('node:os').hostname(), node: process.version, appdata: APPDATA, localappdata: LOCAL,
    claudePackages: claudePackages(),
    desktopRoots: desktopRoots().map(d => ({ dir: d, entries: count(d) })),
    stateDirs: stateDirs().map(d => ({ dir: d, entries: count(d) })),
    projectsDir: { dir: PROJECTS_DIR, entries: count(PROJECTS_DIR) },
    settingsHasDeckHooks: hooked,
    hookFileExists: fs.existsSync(path.join(CLAUDE_HOME, 'hooks', 'claude-deck-hook.mjs')),
  };
}

// Everything a Store needs from one PC, as plain JSON.
function snapshot(cfg = loadConfig()) {
  const now = Date.now();
  const since = now - Math.max(cfg.windowHours * 3600 * 1000, cfg.projectDays * DAY);
  const records = desktopRecords(since).map(r => (now - r.lastActivityAt < cfg.windowHours * 3600 * 1000 + DAY
    ? { ...r, tm: transcriptMtime(r.cwd, r.cliSessionId) } : r));
  return { now, host: process.env.COMPUTERNAME || '', records, hooks: hookStates() };
}

function summaryState(cat, cfg) {
  switch (cat) {
    case 'completed':
    case 'review_ready': return 'done';
    case 'needs_input': return 'input';
    case 'blocked': return cfg.blockedState === 'error' ? 'error' : 'input';
    case 'failed': return 'error';
    default: return null;
  }
}

const base = p => String(p || '').split(/[\\/]/).filter(Boolean).pop() || '';
// Projects are grouped by folder name, so one repo cloned in two places (C:\src\X, D:\src\X) is one project.
const sameProject = (root, name) => base(root).toLowerCase() === String(name || '').toLowerCase();

// Decide the shown state of one session. `now` is the snapshot PC's clock.
function resolve(rec, hook, cfg, now) {
  let state = null;
  let since = 0;
  let detail = '';
  const tm = rec ? rec.tm || 0 : 0;
  if (hook && (hook.state === 'working' || hook.state === 'input' || hook.state === 'error')) {
    state = hook.state; since = hook.at; detail = hook.detail || '';
    // Working with no hook event and no transcript write for 10 minutes is stale (interrupted, crashed, app closed).
    if (state === 'working' && now - Math.max(hook.at, tm) > 10 * 60 * 1000) state = null;
  }
  if (!state && rec) {
    const hookAt = hook ? hook.at : 0;
    // No live hook state (session started before the hook was installed): a transcript written
    // in the last few seconds means a turn is running.
    if ((!hook || hook.state === 'idle' || (hook.state === 'stopped' && tm > hook.at + 3000)) && now - tm < cfg.workingFallbackSec * 1000 && tm > rec.lastActivityAt) {
      state = 'working'; since = rec.latestUserFrameAt || tm;
    } else if (rec.summary && (rec.summaryFresh || !hook)) {
      // Right after Stop the app is still writing its summary; until then the old one is stale, so show done.
      state = summaryState(rec.summary.status_category, cfg);
      since = Math.max(hookAt, rec.lastActivityAt);
      detail = rec.summary.needs_action || rec.summary.status_detail || '';
    }
    if (!state && hook && hook.state === 'stopped') { state = 'done'; since = hook.at; }
    if (!state) { state = rec.completedTurns > 0 ? 'done' : 'idle'; since = rec.lastActivityAt || rec.createdAt; }
  }
  if (!state && hook) { state = hook.state === 'stopped' ? 'done' : 'idle'; since = hook.at; }
  // Done and you have looked at it since: dim it.
  if (state === 'done' && rec && rec.lastFocusedAt > since + 1000) state = 'seen';
  return { state: state || 'idle', since: since || now, detail };
}

class Store {
  // name: 'local' or a remote host. fetch: () => snapshot object or a Promise of one.
  constructor(log, name = 'local', fetch = () => snapshot()) {
    this.log = log;
    this.name = name;
    this.fetch = fetch;
    this.file = path.join(DECK_DIR, name === 'local' ? 'slots.json' : `slots-${name.replace(/[^\w.-]/g, '_')}.json`);
    this.cfg = loadConfig();
    this.slots = new Array(this.cfg.slotCount).fill(null); // slot -> session key
    this.hidden = {}; // key -> lastActivity at hide time
    this.project = null; // project name (folder name), or null for all projects
    const saved = readJson(this.file);
    if (saved && Array.isArray(saved.slots)) {
      saved.slots.slice(0, this.cfg.slotCount).forEach((k, i) => { this.slots[i] = k || null; });
      this.hidden = saved.hidden || {};
      this.project = saved.project || null;
    }
    this.all = new Map();      // every visible session, all projects
    this.sessions = new Map(); // visible sessions in the chosen project
    this.projects = [];        // [{ root, name, lastActivity }] most recent first; root = newest folder
    this.overflow = 0;
    this.focused = null;
    this.online = true;
    this.clockSkew = 0;
  }

  save() {
    try {
      fs.mkdirSync(DECK_DIR, { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ slots: this.slots, hidden: this.hidden, project: this.project }));
    } catch (e) { this.log(`save slots failed: ${e.message}`); }
  }

  async refresh() {
    this.cfg = loadConfig();
    let snap;
    try {
      snap = await this.fetch();
      this.online = true;
    } catch (e) {
      if (this.online) this.log(`${this.name}: snapshot failed: ${e.message}`);
      this.online = false;
      return;
    }
    this.apply(snap);
  }

  apply(snap) {
    const now = snap.now;
    this.clockSkew = Date.now() - now; // remote PC clock vs ours, for "5m ago" labels
    const since = now - this.cfg.windowHours * 3600 * 1000;
    const recs = snap.records;
    const hooks = new Map(snap.hooks.map(h => [h.key, h]));
    const byId = new Map(recs.map(r => [r.id, r]));
    const byCli = new Map(recs.map(r => [r.cliSessionId, r]));
    const all = new Map();

    // Projects for the Project key: most recently active first.
    const proj = new Map();
    for (const r of recs) {
      if (r.archived || !r.root) continue;
      const k = base(r.root).toLowerCase();
      const p = proj.get(k);
      if (!p || r.lastActivityAt > p.lastActivity) proj.set(k, { root: r.root, name: base(r.root), lastActivity: r.lastActivityAt });
    }
    for (const h of hooks.values()) {
      const root = projectRoot(h.cwd);
      if (!root || byId.has(h.key)) continue;
      const k = base(root).toLowerCase();
      const p = proj.get(k);
      if (!p || h.at > p.lastActivity) proj.set(k, { root, name: base(root), lastActivity: h.at });
    }
    this.projects = [...proj.values()].sort((a, b) => b.lastActivity - a.lastActivity).slice(0, this.cfg.projectCount);

    for (const r of recs) {
      if (r.archived || r.lastActivityAt < since && !(hooks.get(r.id) && hooks.get(r.id).at >= since)) continue;
      const hook = hooks.get(r.id) || null;
      if (hook && hook.state === 'ended') continue;
      const res = resolve(r, hook, this.cfg, now);
      all.set(r.id, {
        key: r.id, hostId: r.id, title: r.title || (hook && hook.firstPrompt) || base(r.cwd) || 'Session',
        project: base(r.root || r.cwd), root: r.root, effort: r.effort, model: r.model, lastActivity: Math.max(r.lastActivityAt, hook ? hook.at : 0),
        lastFocusedAt: r.lastFocusedAt, ...res,
      });
    }
    // CLI sessions (terminal) and desktop sessions whose record we have not seen yet.
    for (const [key, h] of hooks) {
      if (all.has(key) || byId.has(key) || h.state === 'ended' || h.at < since) continue;
      if (h.cliSessionId && byCli.has(h.cliSessionId)) continue;
      const res = resolve(null, h, this.cfg, now);
      const root = projectRoot(h.cwd);
      all.set(key, {
        key, hostId: h.hostSessionId || '', cliSessionId: h.cliSessionId || '', title: h.firstPrompt || base(h.cwd) || 'CLI session',
        project: base(root), root, effort: '', lastActivity: h.at, lastFocusedAt: 0, ...res,
      });
    }
    // Hidden sessions come back when they do something new.
    for (const [key, at] of Object.entries(this.hidden)) {
      const s = all.get(key);
      if (!s) { if (now - at > 7 * DAY) delete this.hidden[key]; continue; }
      if (s.lastActivity > at + 2000) delete this.hidden[key];
      else all.delete(key);
    }
    this.all = all;
    const sessions = new Map([...all].filter(([, s]) => !this.project || sameProject(s.root, this.project)));
    this.sessions = sessions;

    // Sticky slots: a session keeps its place until it leaves, then the ones after it shift up
    // to close the gap. New sessions take the first free slot.
    const kept = this.slots.filter(k => k && sessions.has(k));
    const packed = [...kept, ...new Array(this.slots.length - kept.length).fill(null)];
    let changed = packed.some((k, i) => k !== this.slots[i]);
    this.slots = packed;
    const placed = new Set(this.slots.filter(Boolean));
    const waiting = [...sessions.values()].filter(s => !placed.has(s.key)).sort((a, b) => b.lastActivity - a.lastActivity);
    for (const s of waiting) {
      const free = this.slots.indexOf(null);
      if (free === -1) break;
      this.slots[free] = s.key; placed.add(s.key); changed = true;
    }
    // Full: a session that needs you replaces the oldest quiet one.
    for (const s of waiting) {
      if (placed.has(s.key) || !(s.state === 'input' || s.state === 'error' || s.state === 'working')) continue;
      let victim = -1; let oldest = Infinity;
      this.slots.forEach((k, i) => {
        const o = sessions.get(k);
        if (o && (o.state === 'seen' || o.state === 'idle' || o.state === 'done') && o.lastActivity < oldest) { oldest = o.lastActivity; victim = i; }
      });
      if (victim === -1) break;
      placed.delete(this.slots[victim]);
      this.slots[victim] = s.key; placed.add(s.key); changed = true;
    }
    this.overflow = [...sessions.keys()].filter(k => !placed.has(k)).length;
    if (changed) this.save();

    // The session open in the app is the one focused most recently.
    let best = null;
    for (const r of recs) if (!r.archived && (!best || r.lastFocusedAt > best.lastFocusedAt)) best = r;
    this.focused = best;
  }

  slot(i) {
    const k = this.slots[i];
    if (!k) return null;
    const s = this.sessions.get(k);
    return s ? { ...s, since: s.since + this.clockSkew, index: i } : null;
  }

  hide(key) {
    const s = this.all.get(key);
    if (!s) return;
    this.hidden[key] = s.lastActivity;
    const i = this.slots.indexOf(key);
    // Close the gap: later sessions shift up one slot, so the board has no hole in the middle.
    if (i !== -1) { this.slots.splice(i, 1); this.slots.push(null); }
    this.save();
  }

  // Project key: all -> most recent project -> ... -> all.
  cycleProject() {
    const list = this.projects.map(p => p.name);
    const i = this.project ? list.findIndex(n => n.toLowerCase() === this.project.toLowerCase()) : -1;
    this.project = i + 1 < list.length ? list[i + 1] : null;
    this.slots.fill(null);
    this.save();
  }

  clearProject() {
    this.project = null;
    this.slots.fill(null);
    this.save();
  }

  projectName() {
    return this.project || '';
  }

  // Folder for a new session in the chosen project (its most recently used location).
  projectFolder() {
    if (!this.project) return '';
    const p = this.projects.find(x => x.name.toLowerCase() === this.project.toLowerCase());
    return p ? p.root : '';
  }

  // Sessions waiting on you, longest wait first. inProject=false: everywhere else.
  needsMe(inProject = true) {
    const src = inProject ? this.sessions : new Map([...this.all].filter(([k]) => !this.sessions.has(k)));
    return [...src.values()].filter(s => s.state === 'input' || s.state === 'error').sort((a, b) => a.since - b.since);
  }
}

module.exports = { Store, snapshot, diagnose, loadConfig, DECK_DIR, STATE_DIR, CONFIG_FILE };
