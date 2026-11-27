// The wire format for the VSD N1 (HOTSPOTEK 0x5548:0x1002).
//
// This is the only file that knows about bytes. Sources, in order of authority:
//   - 4ndv/mirajazz           the transport every other driver reimplements
//   - stevemurr/streamdock    same vendor ID (0x5548:0x1000), same usage page, same report sizes
//   - bitfocus/companion-surface-mirabox-stream-dock   full command set, N1 geometry
//   - rahimnathwani/dockctl   input-report edge cases
//
// No published driver names 0x5548:0x1002. SimHub's device table maps it to the N1 family,
// and the physical layout (3x5 grid, 2 round buttons, 1 knob) matches Companion's N1 exactly.
// Everything below marked FAMILY is from code paths with no per-PID branching.
//
// Two things here are genuinely uncertain and are handled defensively:
//   1. key image pixel size  - sources disagree even for the same model (see KEY_PX)
//   2. image slot numbering  - identity vs vertical flip (see SLOT_SCHEME)
// Both are overridable from config without touching code, and both fail visibly, not silently.
const fs = require('node:fs');
const path = require('node:path');
const R = require('./render');

// ---------- framing ----------
// Every command is one output report: a 0x00 report ID, "CRT\0\0", the verb, then args,
// zero-padded. Reports shorter than the full length are silently ignored by the firmware.
const CRT = [0x43, 0x52, 0x54, 0x00, 0x00];
const PACKET = 1024;
const ascii = s => [...Buffer.from(s, 'ascii')];

// Build the payload that goes after the report ID. device.send() adds the 0x00 and the padding.
const cmd = (...args) => Buffer.from([...CRT, ...args.flat()]);

// ---------- geometry ----------
const KEY_COUNT = 15;
const COLS = 3;
const ROWS = 5;

// 96x96, from the vendor's own StreamDockN1 device class. Third-party drivers guess 100
// (Companion) or 96 (mirajazz); the SDK settles it. Override in config.json if yours differs.
const DEFAULT_KEY_PX = 96;

// The vendor's encoder drops quality until the JPEG is at or under 9000 bytes.
const MAX_JPEG = 9000;
const QUALITY_STEPS = [90, 80, 70, 60, 50, 40, 30, 20];

// ---------- control ids in the input report ----------
const ID_NO_KEY = 0x00;     // "nothing pressed"
const ID_WRITE_ACK = 0xff;  // the firmware acknowledging a write, not a button
const ID_GRID_FIRST = 0x01; // grid keys are 0x01..0x0F, row-major from the top-left

// These are the N1's real codes, from the vendor SDK's own key map. Worth noting because
// Companion's N1.ts lists them in decimal (30, 31, 35, 50, 51) and that looks like someone
// forgot an "0x" — but 30 decimal IS 0x1E, and the decimals are right. The hex-looking
// values below belong to sibling models, so we accept those too; the sets do not overlap.
const ID_ROUND = [0x1e, 0x1f];   // the two round buttons; which is physically left is unprobed
const ID_KNOB_PRESS = 0x23;      // the N1's knob does report presses, unlike some siblings
const ID_KNOB_LEFT = 0x32;       // one report per detent, byte 10 is always 0x00
const ID_KNOB_RIGHT = 0x33;
const ID_ROUND_ALT = [0x30, 0x31];
const ID_KNOB_PRESS_ALT = 0x35;
const ID_KNOB_LEFT_ALT = 0x50;
const ID_KNOB_RIGHT_ALT = 0x51;

// ---------- config and the learned input map ----------
function loadJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
const CONFIG = loadJson(path.join(process.env.LOCALAPPDATA || '', 'ClaudeDeck', 'config.json')) || {};
// tools/learn.js writes this by watching you press every control. It beats any offset
// copied from a sibling model, so it wins when present.
const LEARNED = loadJson(path.join(__dirname, '..', 'reference', 'input-map.json'));

const KEY_PX = Number(CONFIG.keyPx) || DEFAULT_KEY_PX;

// The three small screens on the top strip are image slots 16, 17 and 18. On this pad they
// sit under the two round buttons and the knob: in calculator mode they showed *, / and a
// brightness icon, matching the X and division marks printed on the case.
// The vendor SDK says 80x80 for these; its skin path says 64x64. 80 first.
const STRIP_COUNT = 3;
const STRIP_FIRST_SLOT = 16;
const STRIP_PX = Number(CONFIG.stripPx) || 80;
const stripSlot = i => STRIP_FIRST_SLOT + i;

// 'identity'  : slot = key + 1            (N1 family; two independent sources agree)
// 'flip-rows' : slot = (ROWS-1-row)*COLS + col + 1   (M18 / 293 family)
const SLOT_SCHEME = CONFIG.slotScheme || 'identity';

function slotForKey(index) {
  if (SLOT_SCHEME === 'flip-rows') {
    const row = Math.floor(index / COLS);
    const col = index % COLS;
    return (ROWS - 1 - row) * COLS + col + 1;
  }
  return index + 1; // identity, 1-based
}

// ---------- commands ----------
const C = {
  // Mode byte. The vendor SDK disassembly says 0x31 + mode (0 keyboard, 1 calculator,
  // 2 dock), and a second source says 0x30 + mode with dock = 3. Both land on 0x33, which
  // made them look like they agreed. If 0x33 gives a calculator on your unit, the base is
  // different: run tools/modesweep.js and set "modeByte" in config.json.
  mode: byteVal => cmd(ascii('MOD'), 0x00, 0x00, byteVal),
  wake: () => cmd(ascii('DIS')),
  sleep: () => cmd(ascii('HAN')),
  brightness: p => cmd(ascii('LIG'), 0x00, 0x00, p),           // 0..100, not 0..255
  knobLed: p => cmd(ascii('LBLIG'), p),
  clear: slot => cmd(ascii('CLE'), 0x00, 0x00, 0x00, slot),    // 0xFF clears every key
  commit: () => cmd(ascii('STP')),                             // nothing appears until this
  keepAlive: () => cmd(ascii('CONNECT')),
  goodbye: () => cmd(ascii('CLE'), 0x00, 0x00, ascii('DC')),
  // BAT: 4-byte big-endian payload length, then the 1-based slot.
  beginImage: (len, slot) => cmd(ascii('BAT'),
    (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff, slot),
};

// Dock mode: the host owns the screens and key presses arrive on the vendor channel.
// In keyboard or calculator mode the firmware draws its own faces and ignores our images.
const MODE_DOCK = 0x33;
const MODE_BYTE = Number.isInteger(CONFIG.modeByte) ? CONFIG.modeByte : MODE_DOCK;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ORDER MATTERS, and it cost a long afternoon to find out.
//
// The pad ignores MOD until the host has announced itself with CONNECT. Send MOD first and
// it is silently dropped: the pad stays in its idle calculator face, accepts every write,
// draws nothing, and reports no key presses. Brightness still works the whole time, which
// makes it look like the mode byte is wrong when the byte was right all along.
//
// Proven on the hardware: CONNECT, pause, MOD 0x33, pause, then wake/bright/clear/commit.
// The pauses are not superstition; without them the mode switch does not take.
async function init(deck) {
  await sleep(150);
  deck.send(C.keepAlive());          // announce the host FIRST
  await sleep(300);
  deck.send(C.keepAlive());
  deck.send(C.mode(MODE_BYTE));      // only now will this be honoured
  await sleep(300);
  deck.send(C.wake());
  deck.send(C.brightness(Number(CONFIG.brightness ?? 60)));
  deck.send(C.clear(0xff));
  await sleep(200);
  deck.send(C.commit());
  await sleep(300);
  deck.send(C.keepAlive());
}

// ---------- images ----------
// Baseline JPEG, RGB, no rotation or mirroring for the N1 family. (The sideways-mounted
// AKP153/293 pads need 90 CCW; if images land rotated, that is the knob to turn.)
function encodeImage(svg, px = KEY_PX) {
  R.setKeySize(px);
  const rgba = R.toRgba(svg);
  let out = null;
  for (const q of QUALITY_STEPS) {
    out = R.encodeJpeg(rgba, q);
    if (out.length <= MAX_JPEG) return out;
  }
  // Still too big at the lowest quality. Truncating makes a corrupt frame, so send the
  // smallest we have and let it be visibly wrong rather than silently clipped.
  return out;
}

// BAT, then the payload in headerless 1024-byte chunks, then STP.
// device.js serialises this against the keep-alive: a CONNECT landing between BAT and its
// chunks corrupts the frame.
function writeImageToSlot(deck, slot, image) {
  deck.send(C.beginImage(image.length, slot));
  for (let off = 0; off < image.length; off += PACKET) {
    deck.send(image.subarray(off, Math.min(off + PACKET, image.length)));
  }
  deck.send(C.commit());
}

const writeKeyImage = (deck, index, image) => writeImageToSlot(deck, slotForKey(index), image);
const writeStripImage = (deck, i, image) => writeImageToSlot(deck, stripSlot(i), image);

function setBrightness(deck, pct) {
  deck.send(C.brightness(Math.max(0, Math.min(100, Math.round(pct)))));
}

function clearKey(deck, index) {
  deck.send(C.clear(slotForKey(index)));
  deck.send(C.commit());
}

function clearAll(deck) {
  deck.send(C.clear(0xff));
  deck.send(C.commit()); // v2/v3 firmware needs the commit for clears too
}

function wake(deck) { deck.send(C.wake()); }
function sleepPanel(deck) { deck.send(C.sleep()); }
function keepAlive(deck) { deck.send(C.keepAlive()); }
function shutdown(deck) { deck.send(C.goodbye()); deck.send(C.sleep()); }

// ---------- input ----------
// 512 bytes: "ACK\0\0OK\0\0", then the control id at 9 and press/release at 10.
// Our output reports are 1024 bytes, which makes this protocol v3, so byte 10 is real
// (v1 firmware reports press only and drivers synthesise the release).
const FRAME = Buffer.from([0x41, 0x43, 0x4b]); // "ACK"

function decode(buf) {
  if (buf.length < 11) return [];
  if (buf[0] !== FRAME[0] || buf[1] !== FRAME[1] || buf[2] !== FRAME[2]) return [];

  const idOff = LEARNED && Number.isInteger(LEARNED.idByte) ? LEARNED.idByte : 9;
  const stOff = LEARNED && Number.isInteger(LEARNED.stateByte) ? LEARNED.stateByte : 10;
  const id = buf[idOff];
  const down = buf[stOff] !== 0;

  if (id === ID_NO_KEY || id === ID_WRITE_ACK) return []; // not a button

  // A learned map wins: it was measured on this exact pad.
  if (LEARNED && Array.isArray(LEARNED.controls)) {
    const hit = LEARNED.controls.find(c => c.id === id);
    if (hit) return [{ type: hit.kind, index: hit.index, down }];
  }

  if (id >= ID_GRID_FIRST && id < ID_GRID_FIRST + KEY_COUNT) {
    return [{ type: 'key', index: id - ID_GRID_FIRST, down }];
  }
  const round = ID_ROUND.indexOf(id);
  if (round !== -1) return [{ type: 'round', index: round, down }];
  const roundAlt = ID_ROUND_ALT.indexOf(id);
  if (roundAlt !== -1) return [{ type: 'round', index: roundAlt, down }];

  // The knob is not an encoder: it sends one report per detent, with no step count.
  // On the N1 byte 10 is ALWAYS 0x00 for a turn, so this must not be gated on press.
  // Gating it was a real bug: the knob would have looked dead with no error anywhere.
  if (id === ID_KNOB_LEFT || id === ID_KNOB_LEFT_ALT) return [{ type: 'knob', delta: -1 }];
  if (id === ID_KNOB_RIGHT || id === ID_KNOB_RIGHT_ALT) return [{ type: 'knob', delta: 1 }];
  if (id === ID_KNOB_PRESS || id === ID_KNOB_PRESS_ALT) return [{ type: 'knob', delta: 0, down }];

  return [{ type: 'unknown', id, down }];
}

// Firmware version. Not a CRT command and not a feature report (this pad has none):
// it is a HID GET_INPUT_REPORT with report ID 0, 513 bytes. The vendor parses the digits
// after the last dot, e.g. "N3.02.013". Useful as proof we are talking to N1 firmware.
function readFirmware(deck) {
  try {
    const raw = Buffer.from(deck.dev.getFeatureReport ? deck.dev.getInputReport(0x00, 513) : []);
    const text = raw.toString('latin1').split('\0').filter(s => s.trim()).join(' ').trim();
    return /[\x20-\x7e]{3,}/.test(text) ? text.slice(0, 64) : '';
  } catch (e) {
    return ''; // not supported on every firmware or every node-hid build
  }
}

module.exports = {
  // what device.js calls
  init, decode, encodeImage, writeKeyImage, writeStripImage, setBrightness, clearKey, clearAll,
  wake, sleepPanel, keepAlive, shutdown,
  // geometry
  keyCount: KEY_COUNT, keyPx: KEY_PX, cols: COLS, rows: ROWS,
  stripCount: STRIP_COUNT, stripPx: STRIP_PX, stripSlot,
  slotForKey, slotScheme: SLOT_SCHEME,
  // The vendor's own N1 heartbeat is every 10 s. stevemurr's driver for this same vendor ID
  // warns the firmware reverts to its screensaver after ~2-3 s without one. 2 s satisfies
  // both, and one 1025-byte write every 2 s costs nothing.
  C, cmd, PACKET, MAX_JPEG, KEEPALIVE_MS: 2000,
  readFirmware, learned: !!LEARNED,
};
