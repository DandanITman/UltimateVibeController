// Raw USB HID transport for the VSD N1 (HOTSPOTEK 0x5548:0x1002).
//
// This file owns opening the pad, report framing, the write queue and the read loop.
// Command bytes live in protocol.js, which is injected, so a wrong byte layout is a
// one-file fix.
//
// Facts measured on the real device (not taken from another model):
//   - the control channel is interface 0, HID usage page 0xFFA0, usage 0x0001
//   - its input reports are 512 bytes, output reports 1024 bytes, no feature reports
//   - opening it gives exclusive access, and it sends nothing until you touch it
const EventEmitter = require('node:events');
const HID = require('node-hid');

const VID = 0x5548;
const PID = 0x1002;
const VENDOR_USAGE_PAGE = 0xffa0;

// From the vendor app's own log: output 1024, input 512, feature reports unsupported.
const OUT_REPORT = 1024;
const IN_REPORT = 512;

function findControlInterface() {
  const all = HID.devices().filter(d => d.vendorId === VID && d.productId === PID);
  if (!all.length) return null;
  // Must be the vendor collection. The first match is often the fake keyboard on interface 1.
  return all.find(d => d.usagePage === VENDOR_USAGE_PAGE)
    || all.find(d => d.usagePage >= 0xff00)
    || all.find(d => String(d.interface) === '0')
    || null;
}

const isPresent = () => !!findControlInterface();

class Deck extends EventEmitter {
  // protocol: the byte-layout module (protocol.js). log: (msg) => void.
  constructor(protocol, log = () => {}) {
    super();
    this.p = protocol;
    this.log = log;
    this.dev = null;
    this.info = null;
    this.closed = false;
    this.ready = false;
    // Everything that writes goes through one queue. The firmware corrupts a frame if a
    // keep-alive lands between an image header and its data chunks, so nothing may interleave.
    this.queue = Promise.resolve();
    this.keepAliveTimer = null;
    this.held = new Set();
  }

  get keyCount() { return this.p.keyCount; }
  get keyPx() { return this.p.keyPx; }

  async open() {
    const entry = findControlInterface();
    if (!entry) throw new Error(`VSD N1 not found (looked for USB ${hex(VID)}:${hex(PID)}). Is it plugged in?`);
    this.dev = new HID.HID(entry.path);
    this.info = entry;
    this.closed = false;
    this.dev.on('data', buf => this._onReport(Buffer.from(buf)));
    this.dev.on('error', err => {
      if (this.closed) return;
      this.log(`device error: ${err.message}`);
      this.emit('disconnected', err);
    });
    this.log(`opened ${entry.path} (usagePage ${hex(entry.usagePage)})`);

    // The pad boots in keyboard mode and reports nothing here until init switches it.
    await this._serial(() => this.p.init(this));
    this.ready = true;
    this._startKeepAlive();
    return this;
  }

  close() {
    this.closed = true;
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
    try { this.dev && this.dev.close(); } catch {}
    this.dev = null;
    this.ready = false;
  }

  // Without a periodic CONNECT the firmware falls back to its own screensaver and drops
  // everything we drew. Two seconds is the tighter of the two intervals in the wild.
  _startKeepAlive() {
    clearInterval(this.keepAliveTimer);
    const ms = this.p.KEEPALIVE_MS || 2000;
    this.keepAliveTimer = setInterval(() => {
      if (!this.dev || this.closed) return;
      this._serial(() => this.p.keepAlive(this));
    }, ms);
    if (this.keepAliveTimer.unref) this.keepAliveTimer.unref();
  }

  // One output report. node-hid wants the report ID as byte 0, then the 1024-byte payload.
  // Reports shorter than the full length are silently ignored by the firmware, so always pad.
  send(payload) {
    if (!this.dev) throw new Error('device is not open');
    const src = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    if (src.length > OUT_REPORT) throw new Error(`payload of ${src.length} bytes exceeds the ${OUT_REPORT}-byte report`);
    const buf = Buffer.alloc(OUT_REPORT + 1); // byte 0 is the report ID and stays 0x00
    src.copy(buf, 1);
    this.dev.write(buf);
  }

  // Queue work so an image transaction is never split by anything else.
  _serial(fn) {
    this.queue = this.queue.then(fn).catch(e => { this.log(`device write failed: ${e.message}`); });
    return this.queue;
  }

  // image: bytes already in the pad's format, from protocol.encodeImage().
  setKeyImage(index, image) {
    return this._serial(() => this.p.writeKeyImage(this, index, image));
  }

  // The three small screens on the top strip (image slots 16-18).
  setStripImage(i, image) {
    return this._serial(() => this.p.writeStripImage(this, i, image));
  }

  setBrightness(pct) { return this._serial(() => this.p.setBrightness(this, pct)); }
  clearKey(index) { return this._serial(() => this.p.clearKey(this, index)); }
  clearAll() { return this._serial(() => this.p.clearAll(this)); }
  wake() { return this._serial(() => this.p.wake(this)); }
  sleepPanel() { return this._serial(() => this.p.sleepPanel(this)); }
  shutdown() { return this._serial(() => this.p.shutdown(this)); }

  // Turn a raw input report into high-level events. protocol.decode returns a list of
  // { type: 'key'|'round'|'knob'|'unknown', index, down, delta }.
  _onReport(buf) {
    let events;
    try { events = this.p.decode(buf) || []; } catch (e) {
      this.log(`decode failed: ${e.message} [${buf.subarray(0, 16).toString('hex')}]`);
      return;
    }
    for (const ev of events) {
      if (ev.type === 'unknown') {
        this.log(`unmapped control id 0x${ev.id.toString(16)} ${ev.down ? 'down' : 'up'}`);
        continue;
      }
      if (ev.type === 'key' || ev.type === 'round') {
        const id = `${ev.type}:${ev.index}`;
        // Held keys repeat; collapse that to one down and one up.
        if (ev.down) {
          if (this.held.has(id)) continue;
          this.held.add(id);
          this.emit('down', ev.type, ev.index);
        } else {
          if (!this.held.has(id)) continue;
          this.held.delete(id);
          this.emit('up', ev.type, ev.index);
        }
      } else if (ev.type === 'knob') {
        if (ev.delta) this.emit('knob', ev.delta);
        else if (ev.down) this.emit('knobPress');
      }
    }
    this.emit('report', buf);
  }
}

const hex = n => '0x' + Number(n).toString(16).padStart(4, '0');

module.exports = { Deck, isPresent, findControlInterface, VID, PID, OUT_REPORT, IN_REPORT, VENDOR_USAGE_PAGE };
