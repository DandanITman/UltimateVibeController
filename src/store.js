// Builds the session list from a provider's snapshot:
// 1. The desktop app's own session records (title, archived, effort, model, status).
// 2. The state files our status hook writes (live working / needs-you / error).
// Providers implement snapshot(); remote agents serve the same snapshot JSON over HTTP,
// so Store works identically for local or remote PCs and for Claude or Codex.
const fs = require('fs');
const path = require('path');

const { LOCAL, ROAMING: APPDATA, DECK_DIR } = require('./platform');
const STATE_DIR = path.join(DECK_DIR, 'state');
const CONFIG_FILE = path.join(DECK_DIR, 'config.json');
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

let cfgCache = { mtimeMs: -1, cfg: null };
function loadConfig() {
  try {
    const st = fs.statSync(CONFIG_FILE);
    if (cfgCache.cfg && cfgCache.mtimeMs === st.mtimeMs) return cfgCache.cfg;
    const cfg = { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
    cfgCache = { mtimeMs: st.mtimeMs, cfg };
    return cfg;
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// Strip Windows extended-length path prefixes (\\?\D:\foo -> D:\foo, \\?\UNC\a\b -> \\a\b).
function cleanPath(p) {
  const s = String(p || '');
  if (/^\\\\\?\\UNC\\/i.test(s)) return '\\\\' + s.slice(8);
  if (/^\\\\\?\\[A-Za-z]:[\\/]/.test(s)) return s.slice(4);
  return s;
}

// The repo a session belongs to. Worktrees count as their main repo.
function projectRoot(cwd, anchors) {
  let p = '';
  if (anchors && anchors.commonDir && /[\\/]\.git$/i.test(anchors.commonDir)) p = anchors.commonDir.replace(/[\\/]\.git$/i, '');
  else if (anchors && anchors.gitRoot) p = anchors.gitRoot;
  else p = cwd || '';
  return cleanPath(p).replace(/[\\/]\.(claude|codex)[\\/]worktrees[\\/].*$/i, '').replace(/[\\/]\.worktrees[\\/].*$/i, '').replace(/[\\/]+$/, '');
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

const base = p => cleanPath(p).split(/[\\/]/).filter(Boolean).pop() || '';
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
    const hookStoppedAfter = hook && hook.state === 'stopped' && hook.at >= tm - 3000;
    // Rollout-based working/input/error signal (used by Codex and Antigravity when no hook has fired yet).
    if (rec.rolloutState === 'input' && (!hook || hook.at <= (rec.rolloutAt || tm) + 2000)) {
      state = 'input'; since = rec.rolloutAt || tm || rec.lastActivityAt;
    } else if (rec.rolloutState === 'working' && !hookStoppedAfter && now - Math.max(tm, rec.lastActivityAt) < 10 * 60 * 1000) {
      state = 'working'; since = rec.rolloutAt || tm || rec.lastActivityAt;
    } else if (rec.rolloutState === 'error' && (!hook || hook.at <= (rec.rolloutAt || tm) + 2000)) {
      state = 'error'; since = rec.rolloutAt || tm || rec.lastActivityAt;
    } else if ((!hook || hook.state === 'idle' || (hook.state === 'stopped' && tm > hook.at + 3000)) && now - tm < cfg.workingFallbackSec * 1000 && tm > rec.lastActivityAt) {
      // No live hook state (session started before the hook was installed): a transcript written
      // in the last few seconds means a turn is running.
      state = 'working'; since = rec.latestUserFrameAt || tm;
    } else if (rec.summary && (rec.summaryFresh || !hook)) {
      // Right after Stop the app is still writing its summary; until then the old one is stale, so show done.
      state = summaryState(rec.summary.status_category, cfg);
      since = Math.max(hookAt, rec.lastActivityAt);
      detail = rec.summary.needs_action || rec.summary.status_detail || '';
    }
    if (!state && hook && hook.state === 'stopped') { state = 'done'; since = hook.at; }
    if (!state && rec.rolloutState === 'done') { state = 'done'; since = rec.rolloutAt || rec.lastActivityAt || rec.createdAt; }
    if (!state) { state = rec.completedTurns > 0 ? 'done' : 'idle'; since = rec.lastActivityAt || rec.createdAt; }
  }
  if (!state && hook) { state = hook.state === 'stopped' ? 'done' : 'idle'; since = hook.at; }
  // Done and you have looked at it since: dim it.
  if (state === 'done' && rec) {
    if (typeof rec.read === 'boolean') {
      // Providers with explicit read receipts (Codex): respect read flag unless a newer Stop hook just arrived.
      if (rec.read && !(hook && hook.state === 'stopped' && hook.at > Math.max(rec.lastActivityAt, tm) + 3000)) state = 'seen';
    } else if (rec.lastFocusedAt > since + 1000) {
      state = 'seen';
    }
  }
  return { state: state || 'idle', since: since || now, detail };
}

function slotsFile(name, providerId) {
  const safeHost = name.replace(/[^\w.-]/g, '_');
  if (providerId === 'claude') {
    return path.join(DECK_DIR, name === 'local' ? 'slots.json' : `slots-${safeHost}.json`);
  }
  const safeProv = String(providerId || 'claude').replace(/[^\w.-]/g, '_');
  return path.join(DECK_DIR, name === 'local' ? `slots-${safeProv}.json` : `slots-${safeProv}-${safeHost}.json`);
}

class Store {
  // name: 'local' or a remote host. fetch: () => snapshot object or a Promise of one.
  // providerId: 'claude' | 'codex' (each provider keeps its own sticky slot layout).
  constructor(log, name = 'local', fetch = null, providerId = 'claude') {
    this.log = log;
    this.name = name;
    this.providerId = providerId;
    this.fetch = fetch || (() => snapshot(loadConfig(), this.providerId));
    this.file = slotsFile(name, providerId);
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
      if (this.online) this.log(`${this.providerId}:${this.name}: snapshot failed: ${e.message}`);
      this.online = false;
      return;
    }
    this.apply(snap);
  }

  apply(snap) {
    const now = snap.now;
    this.clockSkew = Date.now() - now; // remote PC clock vs ours, for "5m ago" labels
    const since = now - this.cfg.windowHours * 3600 * 1000;
    const recs = snap.records || [];
    const hookList = snap.hooks || [];
    const hooks = new Map(hookList.map(h => [h.key, h]));
    // Secondary lookup by cliSessionId and normalized transcript path (for providers whose hook joins by either).
    const hookBySession = new Map();
    const hookByTranscript = new Map();
    for (const h of hookList) {
      if (h.cliSessionId) {
        const prev = hookBySession.get(h.cliSessionId);
        if (!prev || h.at > prev.at) hookBySession.set(h.cliSessionId, h);
      }
      if (h.transcriptPath) {
        const tp = cleanPath(h.transcriptPath).toLowerCase();
        const prev = hookByTranscript.get(tp);
        if (!prev || h.at > prev.at) hookByTranscript.set(tp, h);
      }
    }
    const byId = new Map(recs.map(r => [r.id, r]));
    const byCli = new Map(recs.filter(r => r.cliSessionId).map(r => [r.cliSessionId, r]));
    const all = new Map();

    // Projects for the Project key: most recently active first.
    const proj = new Map();
    for (const r of recs) {
      if (r.archived || !r.root) continue;
      const k = base(r.root).toLowerCase();
      const p = proj.get(k);
      if (!p || r.lastActivityAt > p.lastActivity) proj.set(k, { root: r.root, name: base(r.root), lastActivity: r.lastActivityAt });
    }
    if (!snap.desktopOnly) {
      for (const h of hooks.values()) {
        const root = projectRoot(h.cwd);
        if (!root || byId.has(h.key)) continue;
        const k = base(root).toLowerCase();
        const p = proj.get(k);
        if (!p || h.at > p.lastActivity) proj.set(k, { root, name: base(root), lastActivity: h.at });
      }
    }
    this.projects = [...proj.values()].sort((a, b) => b.lastActivity - a.lastActivity).slice(0, this.cfg.projectCount);

    for (const r of recs) {
      const hook = hooks.get(r.id)
        || hookBySession.get(r.id)
        || (r.cliSessionId && hookBySession.get(r.cliSessionId))
        || (r.transcriptPath && hookByTranscript.get(cleanPath(r.transcriptPath).toLowerCase()))
        || null;
      if (r.archived || r.lastActivityAt < since && !(hook && hook.at >= since)) continue;
      if (hook && hook.state === 'ended') continue;
      const res = resolve(r, hook, this.cfg, now);
      all.set(r.id, {
        key: r.id, hostId: r.id, title: r.title || (hook && hook.firstPrompt) || base(r.cwd) || 'Session',
        project: base(r.root || r.cwd), root: r.root, effort: r.effort,
        model: (hook && hook.model && hook.at >= r.lastActivityAt) ? hook.model : (r.model || (hook && hook.model) || ''),
        lastActivity: Math.max(r.lastActivityAt, hook ? hook.at : 0),
        lastFocusedAt: r.lastFocusedAt, ...res,
      });
    }
    // CLI sessions (terminal) and desktop sessions whose record we have not seen yet.
    if (!snap.desktopOnly) {
      for (const [key, h] of hooks) {
        if (all.has(key) || byId.has(key) || h.state === 'ended' || h.at < since) continue;
        if (h.cliSessionId && (byCli.has(h.cliSessionId) || byId.has(h.cliSessionId))) continue;
        const res = resolve(null, h, this.cfg, now);
        const root = projectRoot(h.cwd);
        all.set(key, {
          key, hostId: h.hostSessionId || '', title: h.firstPrompt || base(h.cwd) || 'CLI session',
          project: base(root), root, effort: '', model: h.model || '', lastActivity: h.at, lastFocusedAt: 0, ...res,
        });
      }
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

    // Sticky slots: a session keeps its key until it leaves; new ones take the first free slot.
    let changed = false;
    for (let i = 0; i < this.slots.length; i++) {
      if (this.slots[i] && !sessions.has(this.slots[i])) { this.slots[i] = null; changed = true; }
    }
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

    // The session open in the app: explicit `focused` flag wins, else the one focused most recently.
    let best = recs.find(r => !r.archived && r.focused) || null;
    if (!best) {
      for (const r of recs) if (!r.archived && (!best || r.lastFocusedAt > best.lastFocusedAt)) best = r;
    }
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
    if (i !== -1) this.slots[i] = null;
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

// Backward-compatible wrappers: delegate to the provider registry lazily to avoid circular requires.
function snapshot(cfg = loadConfig(), providerId = 'claude') {
  const { getProvider } = require('./providers');
  return getProvider(providerId).snapshot(cfg);
}

function diagnose(providerId) {
  const { getProvider, listProviders } = require('./providers');
  if (providerId) return getProvider(providerId).diagnose();
  const out = {};
  for (const p of listProviders()) out[p.id] = p.diagnose();
  return out;
}

module.exports = {
  Store, snapshot, diagnose, loadConfig, readJson, cleanPath, projectRoot, base, sameProject,
  APPDATA, LOCAL, DECK_DIR, STATE_DIR, CONFIG_FILE, DAY,
};
