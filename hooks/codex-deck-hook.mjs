// Codex Deck hook. Codex runs this on lifecycle events (configured in ~/.codex/hooks.json)
// and pipes event JSON on stdin. Writes one small state file per thread for Vibe Controller.
// Must never fail or slow Codex down, so every error is swallowed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Same folder as src/platform.js DECK_DIR. This file is copied to ~/.codex/hooks, so it cannot import it.
const LOCAL = process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support')
  : process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Local');
const STATE_DIR = path.join(LOCAL, 'ClaudeDeck', 'state');

// Tools that pause and wait for the user's answer in the desktop UI.
const WAITING_TOOLS = new Set(['request_user_input', 'AskUserQuestion', 'ExitPlanMode']);

function readStdin() {
  try { return fs.readFileSync(0, 'utf8'); } catch { return ''; }
}

function stateFor(ev) {
  switch (ev.hook_event_name) {
    case 'SessionStart': return { state: 'idle' };
    case 'UserPromptSubmit': return { state: 'working' };
    case 'PreToolUse':
      return WAITING_TOOLS.has(ev.tool_name)
        ? { state: 'input', detail: ev.tool_name }
        : { state: 'working' };
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return { state: 'working' };
    case 'PermissionRequest':
      return { state: 'input', detail: `Allow ${ev.tool_name || 'action'}?` };
    case 'Stop':
      return { state: 'stopped' };
    case 'Interrupt':
      return { state: 'stopped', detail: String(ev.reason || 'interrupted').slice(0, 120) };
    case 'SessionEnd':
      return { state: 'ended', detail: String(ev.reason || '').slice(0, 120) };
    default:
      return null;
  }
}

try {
  const raw = readStdin();
  const ev = raw ? JSON.parse(raw) : {};
  // Skip internal guardian review subagents.
  if (ev.agent_type === 'guardian') process.exit(0);
  const sid = typeof ev.session_id === 'string' ? ev.session_id.trim() : '';
  const next = sid ? stateFor(ev) : null;
  if (next) {
    const safeId = sid.replace(/[^A-Za-z0-9_-]/g, '_');
    const key = `codex_${safeId}`;
    const file = path.join(STATE_DIR, `${key}.json`);
    const now = Date.now();
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    // Async hooks can finish out of order. Keep the newest event.
    if (!(prev.at > now)) {
      const prompt = ev.hook_event_name === 'UserPromptSubmit'
        ? String(ev.prompt || '').slice(0, 200)
        : (prev.prompt || '');
      const out = {
        agent: 'codex',
        key,
        hostSessionId: sid,
        cliSessionId: sid,
        transcriptPath: ev.transcript_path || prev.transcriptPath || '',
        cwd: ev.cwd || prev.cwd || '',
        model: ev.model || prev.model || '',
        state: next.state,
        detail: next.detail || '',
        event: ev.hook_event_name,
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
process.exit(0);
