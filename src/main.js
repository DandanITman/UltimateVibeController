// Vibe Controller: a Claude Code control deck on the VSD N1, straight over USB HID.
// No VSD Craft, no plugin host. Run with `npm start`.
//
// The pieces:
//   device.js    opens the pad, writes key images, turns input reports into events
//   protocol.js  the byte layouts (the only file that cares about the wire format)
//   keymap.js    which physical key does what
//   store.js     builds the session list from the Claude hook state + desktop records
//   render.js    draws each key face and rasterises it
//   sendkeys.ps1 focuses Claude and sends keystrokes (sendkeys-mac.js on macOS)
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const R = require('./render');
const KM = require('./keymap');
const { Deck, isPresent } = require('./device');
const { Store, loadConfig, DECK_DIR } = require('./store');

let protocol = null;
try { protocol = require('./protocol'); } catch (e) { protocol = null; }

fs.mkdirSync(DECK_DIR, { recursive: true });
const LOG_FILE = path.join(DECK_DIR, 'deck.log');
function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, `${LOG_FILE}.old`);
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {}
  if (process.env.DECK_VERBOSE) console.log(line);
}
process.on('uncaughtException', e => log(`uncaught: ${e.stack || e}`));
process.on('unhandledRejection', e => log(`unhandled: ${(e && e.stack) || e}`));

// Only one deck at a time. Windows let two processes open the pad at once, and they then
// fight over it: doubled key presses and interleaved image writes.
const LOCK_FILE = path.join(DECK_DIR, 'deck.pid');
function claimLock() {
  try {
    const prev = Number(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (prev && prev !== process.pid) {
      try { process.kill(prev, 0); } catch { fs.writeFileSync(LOCK_FILE, String(process.pid)); return true; }
      log(`another deck is already running as pid ${prev}; exiting`);
      return false;
    }
  } catch {}
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  return true;
}
if (!claimLock()) process.exit(0);

// ---------- key sender (one long-lived helper: PowerShell on Windows, Node + osascript on macOS) ----------
let helper = null;
let fgInfo = { proc: '', title: '' };
function sender() {
  if (helper && !helper.killed && helper.exitCode === null) return helper;
  helper = process.platform === 'darwin'
    ? spawn(process.execPath, [path.join(__dirname, 'sendkeys-mac.js')], { stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'sendkeys.ps1')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = '';
  helper.stdout.on('data', d => {
    buf += String(d);
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line.startsWith('fg ')) { try { fgInfo = JSON.parse(line.slice(3)); } catch {} }
      else if (line && !line.startsWith('ok ')) log(`helper: ${line}`);
    }
  });
  helper.stderr.on('data', d => log(`helper err: ${String(d).trim()}`));
  helper.on('exit', c => log(`helper exit ${c}`));
  return helper;
}
function sendLocal(cmd) {
  try { sender().stdin.write(JSON.stringify(cmd) + '\n'); } catch (e) { log(`send failed: ${e.message}`); }
}

// ---------- remote PCs (unchanged from the old deck) ----------
function request(remote, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlPath, remote.url);
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(u, {
      method, timeout: 2500,
      headers: { 'x-deck-token': remote.token, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) },
    }, res => {
      let out = '';
      res.on('data', d => { out += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} ${out.slice(0, 80)}`));
        try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const stores = new Map([['local', new Store(log, 'local')]]);
let remotes = {};
function syncRemotes() {
  remotes = loadConfig().remotes || {};
  for (const [host, r] of Object.entries(remotes)) {
    if (!stores.has(host)) stores.set(host, new Store(log, host, () => request(remotes[host] || r, 'GET', '/snapshot')));
  }
}
syncRemotes();

let mode = 'auto'; // 'auto' | 'local' | a remote host name
function remoteFor(title) {
  const host = String(title || '').split(' - ')[0].trim().toLowerCase();
  return Object.keys(remotes).find(h => h.toLowerCase() === host) || null;
}
function activeName() {
  if (mode !== 'auto') return stores.has(mode) ? mode : 'local';
  if (/^(mstsc|msrdc)$/i.test(fgInfo.proc || '')) return remoteFor(fgInfo.title) || 'local';
  return 'local';
}
const active = () => stores.get(activeName());

function exec(cmd) {
  const name = activeName();
  if (name === 'local') return sendLocal(cmd);
  request(remotes[name], 'POST', '/cmd', cmd).catch(e => log(`remote ${name} cmd failed: ${e.message}`));
}
// Claude's shortcuts, as SendKeys strings (^ Ctrl, + Shift, % Alt/Option, # Cmd on macOS).
// The Mac app does not answer to the Windows ones. config.json "shortcuts" overrides either set.
const SHORTCUTS = process.platform === 'darwin'
  // From the Mac app's own code (Claude.app 7.37): Cmd+Enter allows once, Cmd+. denies, Cmd+D
  // toggles dictation. Claude swallows the first Cmd+Enter when you have not typed in it since
  // the card appeared, so approve presses twice, 450 ms apart. Cmd+Enter does nothing while
  // the message box holds a draft.
  ? { approve: '#{ENTER}{WAIT 450}#{ENTER}', reject: '#.', stop: '{ESC}', clear: '#a{BACKSPACE}', dictate: '#d' }
  : { approve: '^{ENTER}', reject: '{ESC}', stop: '{ESC}', clear: '^a{BACKSPACE}', dictate: '^d' };
const shortcut = name => ({ ...SHORTCUTS, ...(loadConfig().shortcuts || {}) })[name];
const openUrl = url => exec({ op: 'open', url });
const keys = k => exec({ op: 'keys', keys: k });
const type = (text, enter = true) => exec({ op: 'type', text, enter });

// ---------- deck state ----------
let deck = null;
let page = 0;
let tick = 0;
const lastSent = new Map();  // key index -> hash of the image last written
const downAt = new Map();    // "type:index" -> when it went down
const flash = new Map();     // key index -> { kind: 'ok'|'alert', until }

let effortPick = null;
let effortPickAt = 0;
let effortTimer = null;

// The real model comes from the open session's own record, the same place as effort.
// Reading ~/.claude/settings.json instead was wrong: that is only the global default, so
// the key showed "sonnet" while the session was actually on Opus.
let modelPick = null;   // what we just asked for, until the record catches up
let modelPickAt = 0;
let lastNeedsKey = null; // the session Needs you opened last, so a second press moves on
let listening = false;  // is dictation running? Claude will not tell us, so we track it

const sessionModel = () => (active().focused && active().focused.model) || '';

function shownModel() {
  // Our own pick wins briefly so the key reacts the instant you press it.
  if (modelPick) {
    if (R.modelFamily(sessionModel()) === modelPick || Date.now() - modelPickAt > 8000) modelPick = null;
    else return modelPick;
  }
  return sessionModel();
}

const currentEffort = () => (active().focused && active().focused.effort) || 'high';

function sourceInfo() {
  const name = activeName();
  return { label: name === 'local' ? 'THIS PC' : name, remote: name !== 'local', forced: mode !== 'auto', online: stores.get(name).online };
}

// ---------- drawing ----------
function faceFor(k) {
  const st = active();
  switch (k.action) {
    case 'slot': {
      if (!st.online) return R.offlineFace(activeName());
      return R.slotFace(st.slot(k.slot + page * KM.slotsPerPage), tick);
    }
    case 'new': return R.commandFace('new', 'New');
    case 'approve': return R.commandFace('approve', 'Approve');
    case 'reject': return R.commandFace('reject', 'Reject');
    case 'ship': return R.commandFace('ship', 'Ship');
    case 'plan': return R.commandFace('plan', 'Plan');
    case 'voice': return R.commandFace('voice', 'Voice');
    case 'stop': return R.commandFace('stop', 'Stop');
    // The knob has its own screen on the top strip now, so this key is just the model.
    case 'model': return R.modelFace(shownModel(), !!modelPick);
    case 'effort': return R.effortFace(effortPick || currentEffort(), !!effortPick, tick);
    case 'next': {
      const list = st.needsMe();
      const err = list.some(s => s.state === 'error');
      return R.commandFace('next', list.length ? 'Needs you' : 'All clear',
        list.length ? { accent: err ? R.COLORS.error : R.COLORS.input, badge: String(list.length) } : {});
    }
    case 'page': {
      const total = st.slots.filter(Boolean).length;
      return R.pageFace(page, total > KM.slotsPerPage ? 2 : 1, st.overflow, sourceInfo());
    }
    case 'project': {
      const name = st.projectName();
      const i = name ? st.projects.findIndex(p => p.name.toLowerCase() === name.toLowerCase()) : -1;
      return R.projectFace(name, Math.max(0, i), st.projects.length, st.needsMe(true).length, st.needsMe(false).length);
    }
    case 'blank': return R.frame('');
    default: return null;
  }
}

// A pressed key gets a brief tint so you can see the deck registered it.
function flashOverlay(svg, kind) {
  const c = kind === 'alert' ? R.COLORS.error : R.COLORS.done;
  return svg.replace(/<\/svg>$/, `<rect width="100%" height="100%" fill="${c}" opacity="0.28"/></svg>`);
}

function stripFaceFor(action) {
  if (action === 'effort') return R.stripFace('effort', { level: effortPick || currentEffort(), pending: !!effortPick });
  if (action === 'voice') return R.stripFace('voice', { listening, tick });
  return R.stripFace(action);
}

// The three small screens above the grid: the two round buttons and the knob.
function drawStrip() {
  if (!deck || !protocol.stripCount) return;
  for (let i = 0; i < Math.min(KM.strip.length, protocol.stripCount); i++) {
    const svg = stripFaceFor(KM.strip[i]);
    const key = `strip:${i}`;
    if (lastSent.get(key) === svg) continue;
    lastSent.set(key, svg);
    try {
      deck.setStripImage(i, protocol.encodeImage(svg, protocol.stripPx));
    } catch (e) { log(`strip ${i}: ${e.message}`); }
  }
}

function draw() {
  if (!deck) return;
  drawStrip();
  const now = Date.now();
  for (const k of KM.keys) {
    let svg = faceFor(k);
    if (!svg) continue;
    const f = flash.get(k.index);
    if (f) {
      if (f.until > now) svg = flashOverlay(svg, f.kind);
      else flash.delete(k.index);
    }
    // Cheap change test: the SVG string is the face's identity.
    if (lastSent.get(k.index) === svg) continue;
    lastSent.set(k.index, svg);
    let image;
    try { image = protocol.encodeImage(svg); } catch (e) { log(`render key ${k.index}: ${e.message}`); continue; }
    deck.setKeyImage(k.index, image);
  }
}

function repaintAll() {
  lastSent.clear();
  draw();
}

let refreshing = false;
async function refreshAndDraw() {
  if (refreshing) return;
  refreshing = true;
  try {
    syncRemotes();
    await active().refresh();
  } catch (e) { log(`refresh: ${e.stack || e}`); }
  refreshing = false;
  draw();
}

const showOk = i => { flash.set(i, { kind: 'ok', until: Date.now() + 350 }); draw(); };
const showAlert = i => { flash.set(i, { kind: 'alert', until: Date.now() + 500 }); draw(); };

// ---------- actions ----------
function jump(s, i) {
  // A terminal (CLI) session the app has not seen yet: the resume link imports it into the app.
  if (s && !s.hostId && s.cliSessionId) {
    openUrl(`claude://resume?session=${encodeURIComponent(s.cliSessionId)}`);
    return showOk(i);
  }
  if (!s || !s.hostId) { if (s) log(`no desktop id for ${s.key}`); return showAlert(i); }
  openUrl(`claude://code/continue?session=${encodeURIComponent(s.hostId)}`);
  showOk(i);
}

function applyEffort(i) {
  clearTimeout(effortTimer);
  const level = effortPick || currentEffort();
  effortPick = null;
  type(`/effort ${level}`);
  log(`effort -> ${level} on ${activeName()}`);
  if (i !== undefined) showOk(i);
  setTimeout(refreshAndDraw, 1500);
}

function applyModel(next, i) {
  modelPick = next;
  modelPickAt = Date.now();
  type(`/model ${next}`);
  log(`model -> ${next} on ${activeName()}`);
  showOk(i);
  setTimeout(refreshAndDraw, 2000);
}

function cycleMode() {
  const order = ['auto', 'local', ...Object.keys(remotes)];
  mode = order[(order.indexOf(mode) + 1) % order.length];
  log(`source mode -> ${mode}`);
}

function onPress(k, heldMs) {
  const long = heldMs > KM.HOLD_MS;
  const st = active();
  const i = k.index;
  switch (k.action) {
    case 'slot': {
      const s = st.slot(k.slot + page * KM.slotsPerPage);
      if (long && s) { st.hide(s.key); log(`hide ${s.key}`); showOk(i); break; }
      jump(s, i);
      break;
    }
    case 'new': {
      const folder = st.projectFolder();
      openUrl(folder ? `claude://code/new?folder=${encodeURIComponent(folder)}` : 'claude://code/new');
      showOk(i);
      break;
    }
    case 'approve': keys(shortcut('approve')); showOk(i); break;
    case 'reject':
    case 'stop':
      // While dictating, both cancel dictation instead (Esc cancels it in Claude).
      if (listening) { keys('{ESC}'); listening = false; log('voice cancelled'); showOk(i); draw(); break; }
      keys(shortcut(k.action === 'stop' ? 'stop' : long ? 'clear' : 'reject'));
      showOk(i);
      break;
    // Press once to start talking. Press again to send, or hold to send with extra time
    // for a long prompt's text to finish landing. The deck tracks whether dictation is
    // running, because Claude does not tell us.
    case 'voice': {
      if (!listening) {
        keys(shortcut('dictate'));        // starts dictation
        listening = true;
        log('voice listening');
      } else {
        keys(shortcut('dictate'));        // stop dictating
        listening = false;
        const cfg = loadConfig();
        // Tap sends; hold sends with extra time. "voiceTapSends": false makes a tap only stop
        // dictation, leaving the text in the message box to review (hold still sends).
        const send = long || cfg.voiceTapSends !== false;
        if (send) {
          // Wait for the transcript to finish landing before Enter.
          const wait = long
            ? Number(cfg.voiceHoldSendMs ?? (Number(cfg.voiceSendMs ?? 1000) + 1500))
            : Number(cfg.voiceSendMs ?? 1000);
          setTimeout(() => keys('{ENTER}'), wait);
          log(`voice sent, Enter in ${wait}ms${long ? ' (held)' : ''}`);
        } else {
          log('voice stopped, not sent');
        }
      }
      showOk(i);
      draw();
      break;
    }
    case 'ship': type('push'); showOk(i); break;
    case 'plan': type(long ? '/code-review' : '/plan'); showOk(i); break;
    case 'model': {
      const cur = R.MODELS.indexOf(R.modelFamily(shownModel()));
      applyModel(long ? 'opus' : R.MODELS[(cur + 1) % R.MODELS.length], i);
      break;
    }
    case 'next': {
      // Each press goes to the next waiting session after the one this key opened last,
      // longest-waiting first, wrapping round.
      const list = st.needsMe();
      if (!list.length) { showOk(i); break; }
      const at = list.findIndex(s => s.key === lastNeedsKey);
      const s = list[(at + 1) % list.length];
      lastNeedsKey = s.key;
      jump(s, i);
      break;
    }
    case 'page':
      if (long) cycleMode(); else page = page ? 0 : 1;
      repaintAll();
      break;
    case 'project':
      if (long) st.clearProject(); else st.cycleProject();
      page = 0;
      log(`project -> ${st.projectName() || 'all'} on ${activeName()}`);
      repaintAll();
      break;
    case 'effort':
      if (effortPick) applyEffort(i); else showOk(i);
      break;
    default: break;
  }
  setTimeout(refreshAndDraw, 50);
}

function onKnob(delta) {
  const cur = R.EFFORTS.indexOf(effortPick || currentEffort());
  const next = Math.max(0, Math.min(R.EFFORTS.length - 1, (cur === -1 ? 2 : cur) + Math.sign(delta)));
  effortPick = R.EFFORTS[next] === currentEffort() ? null : R.EFFORTS[next];
  effortPickAt = Date.now();
  clearTimeout(effortTimer);
  const ms = Number(loadConfig().effortApplyMs ?? 2000);
  if (effortPick && ms > 0) effortTimer = setTimeout(() => { if (effortPick) applyEffort(); }, ms);
  draw();
}

// ---------- connect, and reconnect when the pad comes back ----------
function wire(d) {
  d.on('down', (kind, index) => { downAt.set(`${kind}:${index}`, Date.now()); });
  d.on('up', (kind, index) => {
    const id = `${kind}:${index}`;
    const held = Date.now() - (downAt.get(id) || Date.now());
    downAt.delete(id);
    const k = kind === 'round'
      ? { index: -1 - index, action: KM.round[index] || 'blank', slot: null }
      : KM.keys[index];
    if (!k) { log(`press on unmapped key ${id}`); return; }
    const where = kind === 'round' ? `round ${index + 1}` : `key ${index + 1} (r${k.row + 1}c${k.col + 1})`;
    log(`press ${where} -> ${k.action}${k.slot !== null ? ` #${k.slot + 1}` : ''}${held > KM.HOLD_MS ? ' HOLD' : ''} ${held}ms`);
    onPress(k, held);
  });
  d.on('knob', onKnob);
  d.on('knobPress', () => { if (effortPick) applyEffort(); });
  d.on('disconnected', () => {
    log('pad disconnected; waiting for it to come back');
    try { d.close(); } catch {}
    deck = null;
    lastSent.clear();
    setTimeout(connect, 2000);
  });
}

async function connect() {
  if (deck) return;
  if (!protocol) {
    log('src/protocol.js is missing, so the pad cannot be driven yet');
    return;
  }
  if (!isPresent()) { setTimeout(connect, 3000); return; }
  try {
    const d = new Deck(protocol, log);
    wire(d);                 // before open, so no early event is missed
    await d.open();          // sends MOD software mode, then wakes and clears the pad
    deck = d;
    R.setKeySize(d.keyPx);   // brightness and the first clear happen inside open()
    repaintAll();
    refreshAndDraw();
    log(`deck ready: ${d.keyCount} keys at ${d.keyPx}px, slots ${protocol.slotScheme}${protocol.learned ? ', learned input map' : ''}`);
  } catch (e) {
    log(`open failed: ${e.message}`);
    setTimeout(connect, 3000);
  }
}

// ---------- loops ----------
// Remote Desktop in front switches the deck to that PC.
let lastActive = 'local';
setInterval(() => {
  sendLocal({ op: 'fg' });
  const now = activeName();
  if (now !== lastActive) {
    log(`deck source -> ${now} (${fgInfo.proc}: ${fgInfo.title})`);
    lastActive = now;
    page = 0;
    repaintAll();
    refreshAndDraw();
  }
}, 700);

// Animation (working dots, blinking knob pick) and data refresh.
setInterval(() => {
  tick++;
  if (effortPick && Date.now() - effortPickAt > 15000) effortPick = null;
  draw();
}, 600);
setInterval(refreshAndDraw, 1500);

async function shutdown() {
  log('shutting down');
  try {
    if (deck) {
      await deck.shutdown();  // back to the pad's idle logo, then sleep the panel
      deck.close();
    }
  } catch {}
  try { if (helper) helper.kill(); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

log(`starting, node ${process.version}`);
connect();
