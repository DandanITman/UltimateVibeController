// Learns the pad's input report layout by watching you press things.
//
//   node tools/learn.js
//
// It walks you through every control, records the raw reports, then works out which byte
// carries the control number and which carries press/release. The result goes to
// reference/input-map.json, which protocol.js prefers over any hardcoded offsets.
//
// Why this exists: the "293 / N1 / N3 / M18 / AKP153" pads share a vendor ID but differ in
// key count and sometimes in report layout. Offsets copied from a sibling model are a guess.
// Measuring your actual pad is not.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const HID = require('node-hid');
const KM = require('../src/keymap');

const VID = 0x5548;
const PID = 0x1002;
const OUT = path.join(__dirname, '..', 'reference', 'input-map.json');
const SETTLE_MS = 450; // quiet time that marks the end of one press

function openVendor() {
  const all = HID.devices().filter(d => d.vendorId === VID && d.productId === PID);
  const e = all.find(d => d.usagePage === 0xffa0) || all.find(d => d.usagePage >= 0xff00) || all[0];
  if (!e) throw new Error('pad not found. Is it plugged in?');
  return new HID.HID(e.path);
}

// The bytes that are not zero, as "offset=value" pairs. This is a report's fingerprint.
function sig(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) if (buf[i] !== 0) out.push([i, buf[i]]);
  return out;
}
const sigText = s => s.map(([i, v]) => `${i}:${v}`).join(' ') || '(all zero)';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = q => new Promise(res => rl.question(q, res));

const dev = openVendor();
let bucket = [];
let onQuiet = null;
let quietTimer = null;

dev.on('data', d => {
  bucket.push(Buffer.from(d));
  clearTimeout(quietTimer);
  quietTimer = setTimeout(() => { if (onQuiet) { const f = onQuiet; onQuiet = null; f(); } }, SETTLE_MS);
});
dev.on('error', e => { console.error(`\ndevice error: ${e.message}`); process.exit(1); });

// Wait for at least one report, then for things to go quiet.
function capture(timeoutMs = 20000) {
  bucket = [];
  return new Promise((resolve, reject) => {
    const bail = setTimeout(() => { onQuiet = null; reject(new Error('nothing pressed')); }, timeoutMs);
    onQuiet = () => { clearTimeout(bail); resolve(bucket.slice()); };
  });
}

async function step(label) {
  process.stdout.write(`  ${label.padEnd(34)}`);
  try {
    const reports = await capture();
    console.log(`${reports.length} report(s)`);
    return reports;
  } catch (e) {
    console.log('skipped (nothing seen)');
    return [];
  }
}

// Find one byte offset whose value differs across every control: that is the control id byte.
function findIdByte(samples) {
  const len = samples[0].down.length;
  const scored = [];
  for (let i = 0; i < len; i++) {
    const vals = samples.map(s => s.down[i]);
    const distinct = new Set(vals).size;
    // A good id byte takes a different value for (almost) every control.
    scored.push({ offset: i, distinct, vals });
  }
  scored.sort((a, b) => b.distinct - a.distinct);
  return scored[0];
}

// Find a byte that is one value on press and another on release, the same for every control.
function findStateByte(samples) {
  const len = samples[0].down.length;
  for (let i = 0; i < len; i++) {
    const downs = new Set(samples.filter(s => s.down).map(s => s.down[i]));
    const ups = new Set(samples.filter(s => s.up).map(s => s.up[i]));
    if (downs.size === 1 && ups.size === 1 && [...downs][0] !== [...ups][0]) {
      return { offset: i, down: [...downs][0], up: [...ups][0] };
    }
  }
  return null;
}

(async () => {
  console.log('\nLearning your pad\'s input layout.');
  console.log('Press each control once, firmly, and wait for the line to print before the next.\n');
  console.log(`Grid is ${KM.cols} x ${KM.rows}, numbered left to right, top row first.\n`);
  await ask('Ready? Press Enter to start. ');
  console.log('');

  const samples = [];

  for (const k of KM.keys) {
    const reports = await step(`LCD key ${k.index + 1} (row ${k.row + 1}, col ${k.col + 1})`);
    if (reports.length) {
      samples.push({ kind: 'key', index: k.index, down: reports[0], up: reports[reports.length - 1], count: reports.length });
    }
  }
  for (let i = 0; i < KM.round.length; i++) {
    const reports = await step(`round button ${i + 1} (${KM.round[i]})`);
    if (reports.length) {
      samples.push({ kind: 'round', index: i, down: reports[0], up: reports[reports.length - 1], count: reports.length });
    }
  }

  console.log('');
  const knobRight = await step('knob: turn RIGHT a few clicks');
  const knobLeft = await step('knob: turn LEFT a few clicks');
  const knobPress = await step('knob: press it (skip if it does not click)');

  rl.close();
  try { dev.close(); } catch {}

  if (!samples.length) {
    console.error('\nNo input was captured at all. The pad may be held open by another program.');
    process.exit(1);
  }

  console.log(`\n\nCaptured ${samples.length} control(s).\n`);

  const id = findIdByte(samples);
  const state = findStateByte(samples);

  console.log('Analysis');
  console.log(`  control id byte : offset ${id.offset}, ${id.distinct} distinct values across ${samples.length} controls`);
  for (const s of samples) {
    console.log(`     ${String(s.kind + ' ' + (s.index + 1)).padEnd(12)} id=${s.down[id.offset]}  first report: ${sigText(sig(s.down)).slice(0, 90)}`);
  }
  if (state) console.log(`  press/release   : offset ${state.offset}, down=${state.down}, up=${state.up}`);
  else console.log('  press/release   : no single byte flips consistently. Falling back to report fingerprints.');

  const map = {
    device: { vid: VID, pid: PID, note: 'learned from hardware by tools/learn.js' },
    capturedAt: new Date().toISOString(),
    reportLength: samples[0].down.length,
    idByte: id.offset,
    stateByte: state ? state.offset : null,
    downValue: state ? state.down : null,
    upValue: state ? state.up : null,
    controls: samples.map(s => ({
      kind: s.kind,
      index: s.index,
      id: s.down[id.offset],
      downSig: sig(s.down),
      upSig: sig(s.up),
      reportCount: s.count,
    })),
    knob: {
      right: knobRight.map(b => sig(b)).slice(0, 8),
      left: knobLeft.map(b => sig(b)).slice(0, 8),
      press: knobPress.map(b => sig(b)).slice(0, 4),
    },
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(map, null, 2));
  console.log(`\nWrote ${OUT}`);
  console.log('protocol.js will use this in preference to any offsets taken from another model.\n');
})().catch(e => { console.error(`\n${e.message}`); try { rl.close(); } catch {} process.exit(1); });
