// Antigravity Deck hook. Antigravity runs this on lifecycle events (configured in
// ~/.gemini/config/hooks.json) and pipes camelCase JSON on stdin. Writes one small state
// file per conversation for Vibe Controller and prints valid protojson on stdout.
// Must never fail or block Antigravity, so every error is swallowed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Same folder as src/platform.js DECK_DIR. This file is copied to ~/.gemini/config/hooks, so it cannot import it.
const LOCAL = process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support')
  : process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local');
const STATE_DIR = path.join(LOCAL, 'ClaudeDeck', 'state');

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function stateFor(ev) {
  switch (ev.hookEventName) {
    case 'SessionStart':
      return { state: 'idle' };
    case 'PreInvocation':
    case 'PostInvocation':
    case 'PostToolUse':
      return { state: 'working' };
    case 'Stop': {
      const reason = String(ev.terminationReason || '');
      const err = String(ev.error || '');
      if (reason === 'ERROR' || err) {
        return { state: 'error', detail: (err || reason).slice(0, 120) };
      }
      return { state: 'stopped', detail: reason.slice(0, 120) };
    }
    default:
      return null;
  }
}

let eventName = '';
try {
  const raw = readStdin();
  const ev = raw ? JSON.parse(raw) : {};
  eventName = String(ev.hookEventName || '');
  const tp = String(ev.transcriptPath || ev.artifactDirectoryPath || '');
  // Track Antigravity desktop app conversations only (skip standalone CLI / IDE surfaces).
  const isDesktop = !/[\\/]antigravity-(?:cli|ide)(?:[\\/]|$)/i.test(tp);
  const cid = typeof ev.conversationId === 'string' ? ev.conversationId.trim() : '';
  const next = isDesktop && cid ? stateFor(ev) : null;
  if (next) {
    const safeId = cid.replace(/[^A-Za-z0-9_-]/g, '_');
    const key = `antigravity_${safeId}`;
    const file = path.join(STATE_DIR, `${key}.json`);
    const now = Date.now();
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    if (!(prev.at > now)) {
      const ws = Array.isArray(ev.workspacePaths) && ev.workspacePaths[0] ? String(ev.workspacePaths[0]) : '';
      const prompt = ev.lastUserInput ? String(ev.lastUserInput).slice(0, 200) : (prev.prompt || '');
      const out = {
        agent: 'antigravity',
        key,
        hostSessionId: cid,
        cliSessionId: cid,
        transcriptPath: ev.transcriptPath || prev.transcriptPath || '',
        cwd: ws || ev.cwd || prev.cwd || '',
        model: ev.modelName && ev.modelName !== 'auto' ? String(ev.modelName) : (prev.model || ''),
        state: next.state,
        detail: next.detail || '',
        event: eventName,
        prompt,
        firstPrompt: prev.firstPrompt || prompt,
        at: now,
      };
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(out));
      fs.renameSync(tmp, file);
    }
  }
} catch {}

// Antigravity parses hook stdout strictly as protojson.
// Stop requires `decision` (anything other than "continue" allows normal stop).
const reply = eventName === 'Stop' ? { decision: 'allow' } : {};
try { process.stdout.write(JSON.stringify(reply) + '\n'); } catch {}
process.exit(0);
