// Brings the pad up and draws a numbered grid, to settle the two things no source could.
//
//   node tools/selftest.js            full test: init, brightness, numbered grid
//   node tools/selftest.js --safe     init and brightness only, no images
//   node tools/selftest.js --size 96  try a different key pixel size
//
// Then LOOK AT THE PAD. It answers:
//   1. Is "1" on the top-left key?   -> slot numbering (identity vs flipped rows)
//   2. Does each number fill its key? -> key pixel size is right
//
// Everything here is reversible. Brightness and images are the only state it touches.
const { Deck, findControlInterface } = require('../src/device');
const protocol = require('../src/protocol');
const R = require('../src/render');

const args = process.argv.slice(2);
const safe = args.includes('--safe');
const sizeArg = args.indexOf('--size');
const keyPx = sizeArg !== -1 ? Number(args[sizeArg + 1]) : protocol.keyPx;
// --mode 0x34 overrides the MOD byte for one run, without editing config.
const modeArg = args.indexOf('--mode');
const modeByte = modeArg !== -1 ? Number(args[modeArg + 1]) : null;

const log = m => console.log(`  ${m}`);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A big number on a coloured ground, with its grid position underneath.
function numberFace(n, row, col) {
  // Distinct hue per row so a vertical flip is obvious at a glance.
  const rowColour = ['#3b82f6', '#22c55e', '#f5b014', '#ef4444', '#a78bfa'][row % 5];
  return R.frame(
    `<rect x="6" y="6" width="132" height="132" rx="16" fill="none" stroke="${rowColour}" stroke-width="6"/>` +
    `<text x="72" y="92" text-anchor="middle" font-size="68" font-weight="700" fill="#ffffff">${n}</text>` +
    `<text x="72" y="124" text-anchor="middle" font-size="18" font-weight="600" fill="${rowColour}">r${row + 1} c${col + 1}</text>`
  );
}

(async () => {
  console.log('\nVSD N1 self-test\n');

  const entry = findControlInterface();
  if (!entry) { console.error('  Pad not found. Is it plugged in?\n'); process.exit(1); }
  log(`found ${entry.product} on usagePage 0x${(entry.usagePage || 0).toString(16)}, interface ${entry.interface}`);
  log(`serial ${entry.serialNumber}`);
  console.log('');

  const deck = new Deck(protocol, m => log(`[dev] ${m}`));

  // Any input report at all proves the pad is talking to us on this channel.
  // Per the protocol notes, control id 0xFF is the firmware acknowledging a write.
  let reports = 0;
  let acks = 0;
  deck.on('report', buf => {
    reports++;
    const isAck = buf[0] === 0x41 && buf[1] === 0x43 && buf[2] === 0x4b;
    if (isAck && buf[9] === 0xff) acks++;
    if (reports <= 6) {
      log(`  <- report ${reports}: ${buf.subarray(0, 12).toString('hex').match(/../g).join(' ')}${isAck ? '  (ACK frame)' : ''}`);
    }
  });
  deck.on('down', (kind, i) => log(`  <- ${kind} ${i + 1} DOWN`));
  deck.on('up', (kind, i) => log(`  <- ${kind} ${i + 1} UP`));
  deck.on('knob', d => log(`  <- knob ${d > 0 ? 'right' : 'left'}`));
  deck.on('knobPress', () => log('  <- knob press'));

  log('opening and sending MOD software mode...');
  log('(the pad boots in keyboard mode and says nothing here until this lands)');
  await deck.open();
  if (modeByte !== null) {
    log(`overriding MOD byte to 0x${modeByte.toString(16).toUpperCase()}`);
    deck.send(protocol.cmd(0x4d, 0x4f, 0x44, 0x00, 0x00, modeByte));
    await sleep(300);
    deck.wake();
    await deck.clearAll();
  }
  log('init sent: MOD, DIS, LIG, CLE all, STP, CONNECT');
  await sleep(600);

  // The vendor parses this as "<model>.<major>.<patch>", e.g. N3.02.013. If it comes back
  // at all it is independent proof of which firmware family this pad really runs.
  const fw = protocol.readFirmware(deck);
  log(fw ? `firmware string: "${fw}"` : 'firmware string: not readable (fine, not all builds expose it)');
  console.log('');

  if (!safe) {
    R.setKeySize(keyPx);
    log(`drawing a numbered grid at ${keyPx}px per key...`);
    for (let i = 0; i < protocol.keyCount; i++) {
      const row = Math.floor(i / protocol.cols);
      const col = i % protocol.cols;
      const img = protocol.encodeImage(numberFace(i + 1, row, col));
      deck.setKeyImage(i, img);
      if (i === 0) log(`  key 1 -> slot ${protocol.slotForKey(0)}, ${img.length} bytes of JPEG`);
    }
    await deck.clearKey(protocol.keyCount - 1) && null; // flush the queue
    await sleep(1500);
    log('grid sent');
    console.log('');
  }

  // Ramp AFTER drawing: init clears every key, and dimming black keys shows nothing.
  log('brightness ramp, watch the screens...');
  for (const pct of [100, 5, 100, 5, 60]) {
    deck.setBrightness(pct);
    log(`  LIG ${pct}`);
    await sleep(900);
  }
  console.log('');

  log('listening for 12 s. PRESS SOME KEYS and turn the knob.');
  await sleep(12000);

  console.log('');
  console.log(`  input reports seen : ${reports}`);
  console.log(`  write acks (id 255): ${acks}`);
  console.log('');
  if (reports === 0) {
    console.log('  No input at all. Either nothing was pressed, or MOD software mode did not take.');
    console.log('  If you pressed keys and they typed characters somewhere instead, the pad is');
    console.log('  still in keyboard mode and MOD needs looking at.');
  } else {
    console.log('  The pad is talking on the vendor channel. Input decoding works.');
  }
  console.log('');
  console.log('  NOW LOOK AT THE PAD:');
  console.log('    - is "1" on the TOP-LEFT key?   yes -> slot numbering is right');
  console.log('                                     no -> it needs the flipped-row scheme');
  console.log(`    - does each number fill its key? yes -> ${keyPx}px is right`);
  console.log('                                     too small / cropped -> try --size 96 or --size 112');
  console.log('');

  deck.close();
  process.exit(0);
})().catch(e => { console.error(`\n  failed: ${e.stack || e.message}\n`); process.exit(1); });
