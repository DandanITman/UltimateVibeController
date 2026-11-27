// Hardware probe for the VSD N1. Nothing here depends on a protocol guess.
//
//   node tools/probe.js            list the pad's HID interfaces
//   node tools/probe.js watch      open the vendor channel and dump every input report
//   node tools/probe.js send <hex> write one output report, e.g. "send 43 52 54 00 00 44 43"
//   node tools/probe.js ascii      watch, but also show printable ASCII (handy for version strings)
//
// Press keys and turn the knob while `watch` runs. Every changed byte is highlighted,
// so the button and knob offsets fall out of the diff without knowing the spec.
const HID = require('node-hid');

const VID = 0x5548;
const PID = 0x1002;
const VENDOR_USAGE_PAGE = 0xffa0;

function pad(entry) {
  return entry.vendorId === VID && entry.productId === PID;
}

function list() {
  const all = HID.devices().filter(pad);
  if (!all.length) {
    console.log(`No device with ${hex4(VID)}:${hex4(PID)} found. Is the pad plugged in?`);
    const others = HID.devices().filter(d => d.vendorId === VID);
    if (others.length) {
      console.log('\nOther devices from the same vendor:');
      for (const d of others) console.log(`  ${hex4(d.vendorId)}:${hex4(d.productId)}  ${d.product || ''}`);
    }
    return all;
  }
  console.log(`Found ${all.length} HID interface(s) for ${hex4(VID)}:${hex4(PID)}:\n`);
  all.forEach((d, i) => {
    console.log(`[${i}] usagePage=${hex4(d.usagePage)} usage=${hex4(d.usage)} iface=${d.interface}`);
    console.log(`    product : ${d.product || '(none)'}`);
    console.log(`    serial  : ${d.serialNumber || '(none)'}`);
    console.log(`    path    : ${d.path}`);
    console.log(`    ${d.usagePage === VENDOR_USAGE_PAGE ? '<-- vendor control channel, this is the one we drive' : '(keyboard/consumer collection, not used)'}`);
    console.log('');
  });
  return all;
}

const hex4 = n => '0x' + Number(n || 0).toString(16).padStart(4, '0');
const hex2 = n => Number(n).toString(16).padStart(2, '0');

function openVendor() {
  const all = HID.devices().filter(pad);
  const entry = all.find(d => d.usagePage === VENDOR_USAGE_PAGE)
    || all.find(d => d.usagePage >= 0xff00)
    || all.find(d => String(d.interface) === '0');
  if (!entry) throw new Error('vendor control interface not found; run `node tools/probe.js` to see what is there');
  console.log(`Opening ${entry.path}\n  usagePage=${hex4(entry.usagePage)} iface=${entry.interface}\n`);
  return new HID.HID(entry.path);
}

// Only print the bytes that are not zero, plus anything that changed since the last report.
// A 512-byte report is mostly padding; this keeps the output readable.
function summarise(buf, prev) {
  const interesting = [];
  for (let i = 0; i < buf.length; i++) {
    const changed = prev && prev[i] !== buf[i];
    if (buf[i] !== 0 || changed) interesting.push({ i, v: buf[i], changed });
  }
  if (!interesting.length) return '(all zero)';
  return interesting
    .slice(0, 40)
    .map(({ i, v, changed }) => `${changed ? '*' : ' '}[${String(i).padStart(3)}]=${hex2(v)}`)
    .join(' ') + (interesting.length > 40 ? `  ... +${interesting.length - 40} more` : '');
}

function watch(showAscii) {
  const dev = openVendor();
  let prev = null;
  let n = 0;
  console.log('Watching input reports. Press each key, the 2 round buttons, then turn and press the knob.');
  console.log('A * marks a byte that changed since the report before it. Ctrl+C to stop.\n');
  dev.on('data', data => {
    const buf = Buffer.from(data);
    n++;
    const stamp = new Date().toISOString().slice(11, 23);
    console.log(`#${String(n).padStart(4)} ${stamp} len=${buf.length}  ${summarise(buf, prev)}`);
    if (showAscii) {
      const txt = buf.toString('latin1').replace(/[^\x20-\x7e]/g, '.').replace(/\.{4,}/g, m => `.{${m.length}}`);
      console.log(`      ascii: ${txt.slice(0, 200)}`);
    }
    prev = buf;
  });
  dev.on('error', e => { console.error(`device error: ${e.message}`); process.exit(1); });
  process.on('SIGINT', () => { try { dev.close(); } catch {} process.exit(0); });
}

function send(hexArgs) {
  const bytes = hexArgs.join(' ').trim().split(/[\s,]+/).filter(Boolean).map(h => parseInt(h, 16));
  if (bytes.some(Number.isNaN)) throw new Error('could not parse the hex bytes');
  const dev = openVendor();
  // The N1's output reports are 1024 bytes. Pad to that; a short write is usually rejected.
  const OUT = 1024;
  const buf = Buffer.alloc(OUT);
  Buffer.from(bytes).copy(buf);
  console.log(`Writing ${bytes.length} byte(s) in a ${OUT}-byte report:`);
  console.log('  ' + bytes.map(hex2).join(' '));
  let replied = false;
  dev.on('data', d => {
    replied = true;
    const b = Buffer.from(d);
    console.log(`\nReply len=${b.length}`);
    console.log('  ' + summarise(b, null));
    console.log('  ascii: ' + b.toString('latin1').replace(/[^\x20-\x7e]/g, '.').slice(0, 120));
  });
  dev.on('error', e => console.error(`device error: ${e.message}`));
  try {
    dev.write(buf);
    console.log('\nWrite accepted by the driver.');
  } catch (e) {
    console.error(`\nWrite failed: ${e.message}`);
    try { dev.close(); } catch {}
    process.exit(1);
  }
  setTimeout(() => {
    if (!replied) console.log('\nNo reply within 1.5 s. That is normal for commands that do not answer.');
    try { dev.close(); } catch {}
    process.exit(0);
  }, 1500);
}

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (cmd === 'watch') watch(false);
  else if (cmd === 'ascii') watch(true);
  else if (cmd === 'send') send(rest);
  else list();
} catch (e) {
  console.error(`\n${e.message}`);
  process.exit(1);
}
