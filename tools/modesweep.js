// Finds the MOD byte that puts this pad into dock mode, where the host owns the screens.
//
//   node tools/modesweep.js
//
// Step 1 confirms the shipped framing still drives the backlight, so a "no" later means
// "wrong mode byte" and not "wrong framing".
// Step 2 onward sets one MOD byte, then fills every key with a solid colour. The pad's own
// firmware never draws a flat colour block, so there is nothing to mistake it for.
//
// Known already, from the hardware: 0x33 is CALCULATOR mode, and 0x34 changed nothing
// (so it is probably not a valid mode at all). Both are left out.
const readline = require('node:readline');
const HID = require('node-hid');
const protocol = require('../src/protocol');
const R = require('../src/render');

const VID = 0x5548, PID = 0x1002;
const CRT = [0x43, 0x52, 0x54, 0x00, 0x00];
const CANDIDATES = [0x32, 0x31, 0x35, 0x30, 0x36, 0x37, 0x02, 0x01, 0x03, 0x00];
const COLOURS = ['#c0392b', '#1e8449', '#1f4e9c', '#8e44ad', '#b9770e', '#148f77', '#7d3c98', '#a93226', '#117864', '#6c3483'];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = q => new Promise(res => rl.question(q, a => res(a.trim().toLowerCase())));

const entry = HID.devices().find(d => d.vendorId === VID && d.productId === PID && d.usagePage === 0xffa0);
if (!entry) { console.error('\n  Pad not found.\n'); process.exit(1); }
const dev = new HID.HID(entry.path);

// The shipped framing: 0x00 report id, payload, zero-padded to 1025.
const send = payload => {
  const b = Buffer.alloc(1025);
  Buffer.from(payload).copy(b, 1);
  dev.write(b);
};
const c = (...a) => [...CRT, ...a.flat()];
const str = s => [...Buffer.from(s, 'ascii')];

let reports = 0;
dev.on('data', d => {
  reports++;
  const b = Buffer.from(d);
  console.log(`      <- INPUT REPORT: ${b.subarray(0, 12).toString('hex').match(/../g).join(' ')}`);
});
dev.on('error', () => {});

function solidFace(byteVal, colour) {
  return R.frame(
    `<rect width="144" height="144" fill="${colour}"/>` +
    `<text x="72" y="80" text-anchor="middle" font-size="44" font-weight="700" fill="#fff">0x${byteVal.toString(16).toUpperCase()}</text>`,
    colour);
}

async function drawAll(byteVal, colour) {
  R.setKeySize(protocol.keyPx);
  const jpg = protocol.encodeImage(solidFace(byteVal, colour));
  send(c(str('CLE'), 0x00, 0x00, 0x00, 0xff));
  send(c(str('STP')));
  for (let slot = 1; slot <= 15; slot++) {
    send(c(str('BAT'), (jpg.length >>> 24) & 0xff, (jpg.length >>> 16) & 0xff, (jpg.length >>> 8) & 0xff, jpg.length & 0xff, slot));
    for (let off = 0; off < jpg.length; off += 1024) send(jpg.subarray(off, Math.min(off + 1024, jpg.length)));
  }
  send(c(str('STP')));
}

(async () => {
  console.log(`\n  Pad open: ${entry.product}\n`);

  // --- step 1: prove the framing still drives the hardware -------------------
  console.log('  STEP 1 - framing check. Watch the backlight.\n');
  for (const pct of [100, 5, 100, 5, 80]) {
    send(c(str('LIG'), 0x00, 0x00, pct));
    process.stdout.write(`      LIG ${String(pct).padStart(3)}\n`);
    await sleep(800);
  }
  const framingOk = await ask('\n      Did the backlight pulse just now? (y/n) ');
  if (framingOk !== 'y' && framingOk !== 'yes') {
    console.log('\n  Then the 1025-byte framing is NOT the one that worked earlier.');
    console.log('  Tell me and I will switch the shipped framing to one of the others.\n');
    rl.close(); dev.close(); process.exit(0);
  }
  console.log('\n  Good: framing confirmed. Any failure below is the mode byte, nothing else.\n');

  // --- step 2: sweep the mode byte -------------------------------------------
  console.log('  STEP 2 - mode sweep. Each step floods every key with one solid colour.\n');
  for (let n = 0; n < CANDIDATES.length; n++) {
    const b = CANDIDATES[n];
    const colour = COLOURS[n % COLOURS.length];
    console.log(`  [${n + 1}/${CANDIDATES.length}] MOD 0x${b.toString(16).toUpperCase().padStart(2, '0')}  -> ${colour}`);
    send(c(str('MOD'), 0x00, 0x00, b));
    await sleep(350);
    send(c(str('DIS')));
    send(c(str('LIG'), 0x00, 0x00, 90));
    await drawAll(b, colour);
    await sleep(1400);

    const a = await ask('      Solid colour on every key? (y / n / q) ');
    if (a === 'q') break;
    if (a === 'y' || a === 'yes') {
      console.log(`\n  FOUND IT: MOD 0x${b.toString(16).toUpperCase()} is dock mode.\n`);
      console.log('  Now press a few keys and turn the knob. 12 seconds.\n');
      const before = reports;
      const t0 = Date.now();
      const ka = setInterval(() => send(c(str('CONNECT'))), 2000);
      while (Date.now() - t0 < 12000) await sleep(200);
      clearInterval(ka);
      console.log(`\n  input reports seen: ${reports - before}`);
      console.log(`\n  Put this in %LOCALAPPDATA%\\ClaudeDeck\\config.json:\n      "modeByte": ${b}\n`);
      rl.close(); dev.close(); process.exit(0);
    }
  }

  console.log('\n  No mode byte worked.');
  console.log('  Next thing to try: press the "Num" key on the pad itself, or press the knob.');
  console.log('  On some of these pads the mode is switched on the device, not over USB.');
  console.log('  If the faces change to something that is not a calculator, say so.\n');
  rl.close(); dev.close(); process.exit(0);
})().catch(e => { console.error(`\n  failed: ${e.message}\n`); try { rl.close(); } catch {} process.exit(1); });
