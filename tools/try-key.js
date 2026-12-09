// Try one Claude shortcut on macOS, to find what the Mac app answers to.
//
//   node tools/try-key.js '#{ENTER}'      Cmd+Enter
//   node tools/try-key.js '{ESC}'         Escape
//
// SendKeys syntax: ^ Ctrl, + Shift, % Option, # Cmd, {NAME} for named keys.
// It counts down 3 s, focuses Claude and sends the keys. Put the card you want to test on screen first.
const { handle } = require('../src/sendkeys-mac');
const keys = process.argv[2];
if (!keys) { console.error("usage: node tools/try-key.js '<SendKeys string>'"); process.exit(1); }
(async () => {
  for (let n = 3; n > 0; n--) { process.stdout.write(`${n}… `); await new Promise(r => setTimeout(r, 1000)); }
  console.log(await handle({ op: 'keys', keys }));
})();
