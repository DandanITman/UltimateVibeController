// Tries whole startup STRATEGIES, not single bytes.
//
//   node tools/strategies.js
//
// We know: brightness works, so framing is right and the pad obeys us.
// We know: no MOD byte unlocks the screens, and images to all 15 slots do nothing.
// So something else is gating drawing. The leading suspect is CONNECT.
//
// One driver in this family says outright that CONNECT "takes the device out of its idle
// demo mode", and the vendor's own startup begins the CONNECT heartbeat BEFORE it switches
// mode. Every attempt so far sent CONNECT last, or not at all. That is the hole.
//
// Each strategy ends by flooding all 15 keys with one flat colour. The firmware never draws
// a flat colour, so there is no mistaking a hit.
const readline = require('node:readline');
const HID = require('node-hid');
const protocol = require('../src/protocol');
const R = require('../src/render');

const VID = 0x5548, PID = 0x1002;
const CRT = [0x43, 0x52, 0x54, 0x00, 0x00];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = q => new Promise(res => rl.question(q, a => res(a.trim().toLowerCase())));

const entry = HID.devices().find(d => d.vendorId === VID && d.productId === PID && d.usagePage === 0xffa0);
if (!entry) { console.error('\n  Pad not found.\n'); process.exit(1); }
const dev = new HID.HID(entry.path);

let reports = 0;
dev.on('data', d => {
  reports++;
  console.log(`      <- INPUT: ${Buffer.from(d).subarray(0, 12).toString('hex').match(/../g).join(' ')}`);
});
dev.on('error', () => {});

const send = payload => { const b = Buffer.alloc(1025); Buffer.from(payload).copy(b, 1); dev.write(b); };
const c = (...a) => [...CRT, ...a.flat()];
const S = s => [...Buffer.from(s, 'ascii')];

const CONNECT = () => send(c(S('CONNECT')));
const DIS = () => send(c(S('DIS')));
const STP = () => send(c(S('STP')));
const LIG = p => send(c(S('LIG'), 0x00, 0x00, p));
const CLE = slot => send(c(S('CLE'), 0x00, 0x00, 0x00, slot));
const MOD = b => send(c(S('MOD'), 0x00, 0x00, b));

// Drain one input report, the way the vendor's sender thread does after every write.
function drain() {
  try { dev.readSync ? dev.readSync() : null; } catch {}
}

R.setKeySize(protocol.keyPx);
function solid(colour, label) {
  return protocol.encodeImage(R.frame(
    `<rect width="144" height="144" fill="${colour}"/>` +
    `<text x="72" y="84" text-anchor="middle" font-size="30" font-weight="700" fill="#fff">${label}</text>`,
    colour));
}

function drawAll(jpg, withDrain = false) {
  for (let slot = 1; slot <= 15; slot++) {
    send(c(S('BAT'), (jpg.length >>> 24) & 0xff, (jpg.length >>> 16) & 0xff, (jpg.length >>> 8) & 0xff, jpg.length & 0xff, slot));
    if (withDrain) drain();
    for (let off = 0; off < jpg.length; off += 1024) {
      send(jpg.subarray(off, Math.min(off + 1024, jpg.length)));
      if (withDrain) drain();
    }
  }
  STP();
}

// Each strategy gets its own colour so you can say which one landed.
const STRATEGIES = [
  {
    name: 'CONNECT first, held, no MOD at all',
    why: 'CONNECT may be what exits the idle/demo calculator. No mode switch attempted.',
    colour: '#c0392b', label: 'A',
    run: async (jpg) => {
      const ka = setInterval(CONNECT, 700);
      CONNECT(); await sleep(400);
      CONNECT(); await sleep(400);
      DIS(); LIG(90);
      await sleep(300);
      CLE(0xff); STP(); await sleep(300);
      drawAll(jpg);
      await sleep(1500);
      clearInterval(ka);
    },
  },
  {
    name: "vendor order exactly: wait, heartbeat, MOD 0x33, wake, bright, clear, refresh",
    why: 'The SDK sleeps 100 ms, starts the heartbeat, and only then switches mode.',
    colour: '#1e8449', label: 'B',
    run: async (jpg) => {
      await sleep(150);
      const ka = setInterval(CONNECT, 700);
      CONNECT(); await sleep(300);
      MOD(0x33); await sleep(300);
      DIS(); LIG(100); CLE(0xff);
      await sleep(200);
      STP(); await sleep(300);
      drawAll(jpg);
      await sleep(1500);
      clearInterval(ka);
    },
  },
  {
    name: 'CONNECT held + drain an input report after every write',
    why: 'The vendor reads one report after each write. A full input queue may stall writes.',
    colour: '#1f4e9c', label: 'C',
    run: async (jpg) => {
      const ka = setInterval(CONNECT, 700);
      CONNECT(); drain(); await sleep(400);
      DIS(); drain(); LIG(90); drain();
      CLE(0xff); drain(); STP(); drain();
      await sleep(300);
      drawAll(jpg, true);
      await sleep(1500);
      clearInterval(ka);
    },
  },
  {
    name: 'draw with no clear and no mode, CONNECT held',
    why: 'Maybe CLE is what the firmware refuses, and it was killing the draw that followed.',
    colour: '#8e44ad', label: 'D',
    run: async (jpg) => {
      const ka = setInterval(CONNECT, 700);
      CONNECT(); await sleep(400);
      DIS(); LIG(90); await sleep(200);
      drawAll(jpg);
      await sleep(1500);
      clearInterval(ka);
    },
  },
  {
    name: 'one key only (slot 1), CONNECT held, repeated commits',
    why: 'Fifteen images may overrun a buffer. One image, committed several times.',
    colour: '#b9770e', label: 'E',
    run: async (jpg) => {
      const ka = setInterval(CONNECT, 700);
      CONNECT(); await sleep(400);
      DIS(); LIG(90); await sleep(200);
      for (let i = 0; i < 3; i++) {
        send(c(S('BAT'), (jpg.length >>> 24) & 0xff, (jpg.length >>> 16) & 0xff, (jpg.length >>> 8) & 0xff, jpg.length & 0xff, 1));
        for (let off = 0; off < jpg.length; off += 1024) send(jpg.subarray(off, Math.min(off + 1024, jpg.length)));
        STP();
        await sleep(600);
      }
      await sleep(900);
      clearInterval(ka);
    },
  },
];

(async () => {
  console.log(`\n  Pad open: ${entry.product}`);
  console.log('  Each strategy floods the keys with one flat colour and a letter.\n');
  console.log('  Strategy E draws ONE key only (top-left), the rest draw all 15.\n');

  for (let i = 0; i < STRATEGIES.length; i++) {
    const s = STRATEGIES[i];
    console.log(`  [${s.label}] ${s.name}`);
    console.log(`      why: ${s.why}`);
    const before = reports;
    await s.run(solid(s.colour, s.label));
    if (reports > before) console.log(`      (${reports - before} input report(s) arrived during this one)`);
    const a = await ask(`      Anything change on the pad? (y / n / q) `);
    if (a === 'q') break;
    if (a === 'y' || a === 'yes') {
      console.log(`\n  STRATEGY ${s.label} WORKS.\n  ${s.name}\n`);
      console.log('  Press keys and turn the knob for 12 s to check input...\n');
      const ka = setInterval(CONNECT, 700);
      const t0 = Date.now(); const b2 = reports;
      while (Date.now() - t0 < 12000) await sleep(200);
      clearInterval(ka);
      console.log(`\n  input reports: ${reports - b2}\n`);
      rl.close(); dev.close(); process.exit(0);
    }
    console.log('');
  }

  console.log('\n  None of them. Two things left worth trying, both on the pad itself:');
  console.log('    1. press the "Num" key, or hold it');
  console.log('    2. press the knob, or hold it');
  console.log('  If the faces change to anything that is not a calculator, tell me what.\n');
  rl.close(); dev.close(); process.exit(0);
})().catch(e => { console.error(`\n  failed: ${e.message}\n`); try { rl.close(); } catch {} process.exit(1); });
