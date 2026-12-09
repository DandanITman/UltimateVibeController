// Claude Deck hook. Claude Code runs this on session events and pipes the event JSON on stdin.
// It writes one small state file per session for the VSD Craft plugin to read.
// It must never fail or slow Claude down, so every error is swallowed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Same folder as src/platform.js DECK_DIR. This file is copied to ~/.claude/hooks, so it cannot import it.
const LOCAL = process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support')
  : process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local');
const STATE_DIR = path.join(LOCAL, 'ClaudeDeck', 'state');

// Tools that stop and wait for the user in the desktop app.
const WAITING_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function stateFor(ev) {
  switch (ev.hook_event_name) {
    case 'SessionStart': return { state: 'idle' };
    case 'UserPromptSubmit': return { state: 'working' };
    case 'PreToolUse': return WAITING_TOOLS.has(ev.tool_name) ? { state: 'input', detail: ev.tool_name } : null;
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionDenied': return { state: 'working' };
    case 'PermissionRequest': return { state: 'input', detail: `Allow ${ev.tool_name || 'tool'}?` };
    case 'Notification': {
      const t = ev.notification_type || '';
      const msg = String(ev.message || '');
      if (t === 'permission_prompt' || t === 'elicitation_dialog' || (!t && /permission/i.test(msg))) {
        return { state: 'input', detail: msg.slice(0, 120) };
      }
      return null; // idle_prompt and others: the turn already ended
    }
    case 'Stop': return { state: 'stopped' };
    case 'StopFailure': return { state: 'error', detail: String(ev.error || ev.message || 'API error').slice(0, 120) };
    case 'SessionEnd': return { state: 'ended', detail: ev.reason || '' };
    default: return null;
  }
}

try {
  const raw = readStdin();
  const ev = raw ? JSON.parse(raw) : {};
  const entry = process.env.CLAUDE_CODE_ENTRYPOINT || '';
  // Skip headless SDK and -p runs started by scripts: only desktop and interactive CLI sessions belong on the deck.
  const tracked = entry === 'claude-desktop' || entry === 'cli' || entry === '';
  const next = tracked && ev.session_id ? stateFor(ev) : null;
  if (next) {
    const hostId = process.env.CLAUDE_CODE_HOST_SESSION_ID || '';
    const key = /^local_[A-Za-z0-9-]+$/.test(hostId) ? hostId : `cli_${ev.session_id}`;
    const file = path.join(STATE_DIR, `${key}.json`);
    const now = Date.now();
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    // Async hooks can finish out of order. Keep the newest event.
    if (!(prev.at > now)) {
      const out = {
        agent: 'claude',
        key,
        hostSessionId: key.startsWith('local_') ? key : '',
        cliSessionId: ev.session_id,
        cwd: ev.cwd || prev.cwd || '',
        entrypoint: entry,
        state: next.state,
        detail: next.detail || '',
        event: ev.hook_event_name,
        prompt: ev.hook_event_name === 'UserPromptSubmit' ? String(ev.prompt || '').slice(0, 200) : (prev.prompt || ''),
        firstPrompt: prev.firstPrompt || (ev.hook_event_name === 'UserPromptSubmit' ? String(ev.prompt || '').slice(0, 200) : ''),
        at: now,
      };
      fs.mkdirSync(STATE_DIR, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(out));
      fs.renameSync(tmp, file);
    }
  }
} catch {}
process.exit(0);
