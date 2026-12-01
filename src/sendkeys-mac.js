// macOS counterpart of sendkeys.ps1. Same protocol: one JSON command per line on stdin,
// one reply line on stdout. Ops: open (url), focus, keys (SendKeys string), type (text + optional Enter), fg.
// Keystrokes go through System Events, so the process running this needs Accessibility permission.
const { execFile } = require('node:child_process');
const readline = require('node:readline');

const APP = 'Claude';

// SendKeys named keys -> macOS virtual key codes.
const KEY_CODES = {
  ENTER: 36, RETURN: 36, ESC: 53, ESCAPE: 53, BACKSPACE: 51, BS: 51, DEL: 117, DELETE: 117,
  TAB: 48, UP: 126, DOWN: 125, LEFT: 123, RIGHT: 124, HOME: 115, END: 119, SPACE: 49,
};
// SendKeys modifier prefixes. ^ stays Control here; Mac-specific remaps belong in main.js.
const MODIFIERS = { '^': 'control down', '+': 'shift down', '%': 'option down', '#': 'command down' };

const esc = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

// Turn a SendKeys string such as "^a{BACKSPACE}" into AppleScript System Events lines.
function sendKeysToScript(keys) {
  const lines = [];
  let mods = [];
  for (let i = 0; i < keys.length; i++) {
    const c = keys[i];
    if (MODIFIERS[c]) { mods.push(MODIFIERS[c]); continue; }
    let stroke;
    if (c === '{') {
      const end = keys.indexOf('}', i + 1);
      const name = keys.slice(i + 1, end);
      i = end;
      // Mac-only extension: {WAIT 450} pauses, so Claude sees two presses as separate.
      const wait = /^WAIT (\d+)$/i.exec(name);
      if (wait) { lines.push(`delay ${Number(wait[1]) / 1000}`); mods = []; continue; }
      const code = KEY_CODES[name.toUpperCase()];
      stroke = code !== undefined ? `key code ${code}` : `keystroke "${esc(name)}"`;
    } else {
      stroke = `keystroke "${esc(c)}"`;
    }
    lines.push(mods.length ? `${stroke} using {${mods.join(', ')}}` : stroke);
    mods = [];
  }
  return lines;
}

function osascript(lines) {
  return new Promise(resolve => {
    execFile('osascript', lines.flatMap(l => ['-e', l]), { timeout: 5000 }, (err, stdout, stderr) => {
      resolve(err ? `err ${(stderr || err.message).trim()}` : stdout.trim());
    });
  });
}

// Claude ignores Cmd+Enter / Cmd+. for ~400 ms after its window gains focus, so wait longer
// when we had to bring it forward, and barely at all when it was already in front.
const focusLines = [
  'tell application "System Events" to set frontApp to name of first process whose frontmost is true',
  `if frontApp is not "${APP}" then`,
  `  tell application "${APP}" to activate`,
  '  delay 0.5',
  'end if',
];
const systemEvents = body => ['tell application "System Events"', ...body, 'end tell'];

async function handle(cmd) {
  switch (cmd.op) {
    case 'open':
      await new Promise(r => execFile('open', [cmd.url], () => r()));
      await osascript(['delay 0.4', ...focusLines]);
      return 'ok open';
    case 'focus':
      return `ok focus ${!(await osascript(focusLines)).startsWith('err')}`;
    case 'fg':
      // Only used on Windows, to follow Remote Desktop windows. Nothing to report here.
      return 'fg {"proc":"","title":""}';
    case 'keys': {
      const out = await osascript([...focusLines, ...systemEvents(sendKeysToScript(cmd.keys))]);
      return out.startsWith('err') ? out : 'ok keys true';
    }
    case 'type': {
      const body = [`keystroke "${esc(cmd.text)}"`];
      if (cmd.enter) body.push('delay 0.12', `key code ${KEY_CODES.ENTER}`);
      const out = await osascript([...focusLines, ...systemEvents(body)]);
      return out.startsWith('err') ? out : 'ok type true';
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
      try { reply = await handle(JSON.parse(line)); } catch (e) { reply = `err ${e.message}`; }
      process.stdout.write(reply + '\n');
    });
  });
}

module.exports = { sendKeysToScript, handle };
