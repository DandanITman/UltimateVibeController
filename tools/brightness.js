// Does the pad listen to us at all? Brightness is the test.
//
//   node tools/brightness.js
//
// It ramps the backlight hard: full, almost off, full, almost off, slowly enough to be
// unmistakable. Brightness is a panel setting, so it should work in ANY mode, including
// the calculator. That separates two very different faults:
//
//   screens DO change  -> framing is correct, the only problem is the mode byte
//   screens do NOT     -> framing is wrong (report id, length, or the wrong interface)
//                         and no mode byte would ever have worked
//
// It sends nothing but LIG. No images, no mode changes, nothing persistent.
const HID = require('node-hid');

const VID = 0x5548;
const PID = 0x1002;
const CRT = [0x43, 0x52, 0x54, 0x00, 0x00];

const entry = HID.devices().find(d =>
  d.vendorId === VID && d.productId === PID && d.usagePage === 0xffa0);
if (!entry) { console.error('\n  Pad not found on the vendor interface.\n'); process.exit(1); }

const dev = new HID.HID(entry.path);
console.log(`\n  Opened ${entry.product}, usagePage 0x${entry.usagePage.toString(16)}\n`);

// Three framings, in case the first is wrong. Only one should be needed.
function framed(style, payload) {
  if (style === 'reportid') {          // 1025 bytes: 0x00 report id, then payload
    const b = Buffer.alloc(1025); Buffer.from(payload).copy(b, 1); return b;
  }
  if (style === 'bare') {              // 1024 bytes: no report id at all
    const b = Buffer.alloc(1024); Buffer.from(payload).copy(b, 0); return b;
  }
  if (style === 'short') {             // just the payload, unpadded
    return Buffer.from([0x00, ...payload]);
  }
}

const lig = pct => [...CRT, 0x4c, 0x49, 0x47, 0x00, 0x00, pct];
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  for (const style of ['reportid', 'bare', 'short']) {
    console.log(`  --- framing "${style}" (${framed(style, lig(100)).length} bytes per write)`);
    let failed = false;
    for (const pct of [100, 5, 100, 5, 70]) {
      try {
        dev.write(framed(style, lig(pct)));
        process.stdout.write(`      LIG ${String(pct).padStart(3)}  sent\n`);
      } catch (e) {
        console.log(`      LIG ${pct}  WRITE FAILED: ${e.message}`);
        failed = true;
        break;
      }
      await sleep(900);
    }
    if (failed) { console.log('      (this framing is rejected by the driver)\n'); continue; }
    console.log('      ^ did the screens visibly dim and brighten during those 5 steps?\n');
    await sleep(600);
  }

  console.log('  Done. Tell me WHICH of the three framings made the screens change,');
  console.log('  or that none of them did.\n');
  dev.close();
  process.exit(0);
})().catch(e => { console.error(`\n  failed: ${e.message}\n`); process.exit(1); });
