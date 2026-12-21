// macOS counterpart of sendkeys.ps1. Same protocol: one JSON command per line on stdin,
// one reply line on stdout. Ops: open (url), focus, keys (SendKeys string), type (text + optional Enter), seq (steps), fg.
// Keystrokes go through System Events, so the process running this needs Accessibility permission.
const { execFile } = require('node:child_process');
const readline = require('node:readline');

const APP_NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
// Codex's desktop app now ships as ChatGPT.app under Codex's bundle id, an older Codex.app may
// still be installed beside it, and the regular ChatGPT app has the same process name. So Codex is
// found by bundle id, both to check whether it is in front and to bring it there.
const BUNDLE_IDS = { codex: 'com.openai.codex' };

// Is the target app open, and if not, may this command open it? Commands that start something
// (New, dictation) carry launch: true: they launch the app if it is installed, wait for its
// process, then give it LAUNCH_SETTLE_S to finish loading before keys go in. Other key commands
// do nothing when the app is closed, rather than open it only to lose the keystroke. Links
// (op "open") skip this: opening the link launches the app, as before.
const LAUNCH_BUNDLE_IDS = { claude: 'com.anthropic.claudefordesktop', codex: 'com.openai.codex' };
const LAUNCH_SETTLE_S = 4;
const appRef = id => (LAUNCH_BUNDLE_IDS[id] ? `application id "${LAUNCH_BUNDLE_IDS[id]}"` : `application "${APP_NAMES[id] || 'Claude'}"`);
// Looks the app up without launching it or asking where it is.
function isInstalled(id) {
  const ws = '$.NSWorkspace.sharedWorkspace';
  const look = LAUNCH_BUNDLE_IDS[id]
    ? `const u = ${ws}.URLForApplicationWithBundleIdentifier(${JSON.stringify(LAUNCH_BUNDLE_IDS[id])}); const p = u.isNil() ? "" : u.path.js;`
    : `const f = ${ws}.fullPathForApplication(${JSON.stringify(APP_NAMES[id] || 'Claude')}); const p = f.isNil() ? "" : f.js;`;
  const script = `ObjC.import("AppKit"); ${look} p && $.NSFileManager.defaultManager.fileExistsAtPath(p) ? "yes" : "no"`;
  return new Promise(resolve => {
    execFile('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 5000 }, (err, out) => resolve(!err && String(out).trim() === 'yes'));
  });
}
async function ensureRunning(target, launch) {
  const id = String(target || 'claude').toLowerCase();
  const ref = appRef(id);
  if ((await osascript([`return ${ref} is running`])) === 'true') return true;
  if (!launch || !(await isInstalled(id))) return false;
  // Up to 15 s for the process to appear and 20 s more for its first window, then the settle
  // time; the script gets its own timeout so a slow cold start is not cut short. Only a script
  // that ran to the end counts as launched.
  const proc = LAUNCH_BUNDLE_IDS[id]
    ? `first process whose bundle identifier is "${LAUNCH_BUNDLE_IDS[id]}"`
    : `first process whose name is "${APP_NAMES[id] || 'Claude'}"`;
  const out = await osascript([
    `tell ${ref} to activate`,
    'set t to 0',
    `repeat until (${ref} is running) or t > 60`,
    '  delay 0.25',
    '  set t to t + 1',
    'end repeat',
    `if not (${ref} is running) then return "timeout"`,
    'set t to 0',
    'set n to 0',
    'repeat until n > 0 or t > 80',
    '  delay 0.25',
    '  set t to t + 1',
    `  try`,
    `    tell application "System Events" to set n to count of windows of (${proc})`,
    '  end try',
    'end repeat',
    'if n = 0 then return "timeout"',
    `delay ${LAUNCH_SETTLE_S}`,
    'return "ready"',
  ], (15 + 20 + LAUNCH_SETTLE_S + 6) * 1000);
  return out === 'ready';
}

// SendKeys named keys -> macOS virtual key codes.
const KEY_CODES = {
  ENTER: 36, RETURN: 36, ESC: 53, ESCAPE: 53, BACKSPACE: 51, BS: 51, DEL: 117, DELETE: 117,
  TAB: 48, UP: 126, DOWN: 125, LEFT: 123, RIGHT: 124, HOME: 115, END: 119, SPACE: 49,
};
// SendKeys modifier prefixes. ^ stays Control here; Mac-specific remaps belong in src/providers/.
const MODIFIERS = { '^': 'control down', '+': 'shift down', '%': 'option down', '#': 'command down' };

const esc = s => String(s).replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');

// Turn a SendKeys string such as "^a{BACKSPACE}" into AppleScript System Events lines.
function sendKeysToScript(keys) {
  const s = String(keys || '');
  const lines = [];
  let mods = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (MODIFIERS[c]) { mods.push(MODIFIERS[c]); continue; }
    let stroke;
    if (c === '{') {
      const end = s.indexOf('}', i + 1);
      if (end === -1) {
        stroke = 'keystroke "{"';
      } else {
        const name = s.slice(i + 1, end);
        i = end;
        // Mac-only extension: {WAIT 450} pauses, so Claude sees two presses as separate.
        const wait = /^WAIT (\d+)$/i.exec(name);
        if (wait) { lines.push(`delay ${Number(wait[1]) / 1000}`); mods = []; continue; }
        const code = KEY_CODES[name.toUpperCase()];
        stroke = code !== undefined ? `key code ${code}` : `keystroke "${esc(name)}"`;
      }
    } else {
      stroke = `keystroke "${esc(c)}"`;
    }
    lines.push(mods.length ? `${stroke} using {${mods.join(', ')}}` : stroke);
    mods = [];
  }
  return lines;
}

function osascript(lines, timeout = 5000) {
  return new Promise(resolve => {
    execFile('osascript', lines.flatMap(l => ['-e', l]), { timeout }, (err, stdout, stderr) => {
      resolve(err ? `err ${(stderr || err.message).trim()}` : stdout.trim());
    });
  });
}

// Claude ignores Cmd+Enter / Cmd+. for ~400 ms after its window gains focus, so wait longer
// when we had to bring it forward, and barely at all when it was already in front.
const focusLines = target => {
  const id = String(target || 'claude').toLowerCase();
  const bundle = BUNDLE_IDS[id];
  if (!bundle) {
    const app = APP_NAMES[id] || 'Claude';
    return [
      'tell application "System Events" to set frontApp to name of first process whose frontmost is true',
      `if frontApp is not "${app}" then`,
      `  tell application "${app}" to activate`,
      '  delay 0.5',
      'end if',
    ];
  }
  // The running copy is brought forward through System Events; if none runs, the app registered
  // for the bundle id is launched, as activating by name did before.
  return [
    'tell application "System Events"',
    '  set frontId to bundle identifier of first process whose frontmost is true',
    `  set hits to (processes whose bundle identifier is "${bundle}")`,
    'end tell',
    `if frontId is not "${bundle}" then`,
    '  if (count of hits) > 0 then',
    '    tell application "System Events" to set frontmost of item 1 of hits to true',
    '  else',
    `    tell application id "${bundle}" to activate`,
    '  end if',
    '  delay 0.5',
    'end if',
  ];
};
const systemEvents = body => ['tell application "System Events"', ...body, 'end tell'];

async function handle(cmd) {
  if (cmd.op !== 'fg' && cmd.op !== 'open' && !(await ensureRunning(cmd.target, !!cmd.launch))) {
    return `err ${cmd.target || 'claude'} is not running`;
  }
  switch (cmd.op) {
    case 'open': {
      const failed = await new Promise(r => execFile('open', [cmd.url], err => r(!!err)));
      if (failed) return `err could not open ${cmd.url}`;
      await osascript(['delay 0.4', ...focusLines(cmd.target)]);
      return 'ok open';
    }
    case 'focus': {
      const focused = !(await osascript(focusLines(cmd.target))).startsWith('err');
      // A launch that is waited on must end with the app in front.
      if (cmd.launch && cmd.id && !focused) return `err could not bring ${cmd.target || 'claude'} to the front`;
      return `ok focus ${focused}`;
    }
    case 'fg':
      // Only used on Windows, to follow front apps and Remote Desktop windows.
      return 'fg {"proc":"","title":"","path":""}';
    case 'keys': {
      const out = await osascript([...focusLines(cmd.target), ...systemEvents(sendKeysToScript(cmd.keys))]);
      return out.startsWith('err') ? out : 'ok keys true';
    }
    case 'type': {
      const body = [`keystroke "${esc(cmd.text)}"`];
      if (cmd.enter) body.push('delay 0.12', `key code ${KEY_CODES.ENTER}`);
      const out = await osascript([...focusLines(cmd.target), ...systemEvents(body)]);
      return out.startsWith('err') ? out : 'ok type true';
    }
    case 'seq': {
      const body = [];
      for (const step of (Array.isArray(cmd.steps) ? cmd.steps : [])) {
        if (step.wait) body.push(`delay ${Math.max(0, Number(step.wait) || 0) / 1000}`);
        else if (step.keys) body.push(...sendKeysToScript(step.keys));
        else if (step.type !== undefined || step.text !== undefined) {
          body.push(`keystroke "${esc(step.type !== undefined ? step.type : step.text)}"`);
          if (step.enter) body.push('delay 0.12', `key code ${KEY_CODES.ENTER}`);
        }
      }
      const out = await osascript([...focusLines(cmd.target), ...systemEvents(body)]);
      return out.startsWith('err') ? out : 'ok seq true';
    }
    default:
      return `unknown ${cmd.op}`;
  }
}

if (require.main === module) {
  // Commands run one at a time, in order, like the PowerShell helper.
  let chain = Promise.resolve();
  readline.createInterface({ input: process.stdin }).on('line', line => {
    if (!line.trim()) return;
    chain = chain.then(async () => {
      let reply;
      let cmd = null;
      try { cmd = JSON.parse(line); reply = await handle(cmd); } catch (e) { reply = `err ${e.message}`; }
      process.stdout.write(reply + '\n');
      // A command with an id is confirmed on its own line, so the deck can wait for it.
      if (cmd && cmd.id) process.stdout.write(`done ${cmd.id} ${String(reply).startsWith('err') ? 'err' : 'ok'}\n`);
    });
  });
}

module.exports = { sendKeysToScript, handle };
