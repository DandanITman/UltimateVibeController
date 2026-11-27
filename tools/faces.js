// Draws the whole deck to an HTML page, using your real Claude sessions.
// Lets you see and tune the key faces without the pad being driven.
//
//   node tools/faces.js            write deck-preview.html and print the path
//   node tools/faces.js --demo     use made-up sessions instead of your real ones
const fs = require('node:fs');
const path = require('node:path');
const R = require('../src/render');
const KM = require('../src/keymap');
const { Store } = require('../src/store');

const demo = process.argv.includes('--demo');
const KEY_PX = 112;
R.setKeySize(KEY_PX);

// Invented, so the preview can be shared without leaking real project names.
const DEMO_SLOTS = [
  { state: 'working', title: 'Port the deck to raw HID', project: 'deck', since: Date.now() - 95e3 },
  { state: 'input', title: 'Approve the push to main', project: 'api-server', since: Date.now() - 7 * 60e3 },
  { state: 'done', title: 'Fix the login redirect', project: 'web-client', since: Date.now() - 22 * 60e3 },
  { state: 'error', title: 'Rebuild the asset bundle', project: 'game-engine', since: Date.now() - 41 * 60e3 },
  { state: 'seen', title: 'Tidy the changelog', project: 'docs-site', since: Date.now() - 3 * 3600e3 },
  null,
];

function build() {
  if (demo) {
    return {
      slot: i => (DEMO_SLOTS[i] ? { ...DEMO_SLOTS[i], index: i } : null),
      slots: DEMO_SLOTS.map((s, i) => (s ? `k${i}` : null)),
      overflow: 2,
      online: true,
      projects: [{ name: 'deck' }, { name: 'api-server' }, { name: 'web-client' }],
      projectName: () => 'deck',
      needsMe: (inProject = true) => (inProject ? [DEMO_SLOTS[1], DEMO_SLOTS[3]] : [DEMO_SLOTS[2]]),
      focused: { effort: 'high' },
    };
  }
  const st = new Store(() => {}, 'local');
  st.apply(require('../src/store').snapshot());
  return st;
}

const st = build();
const tick = 1;
const model = 'opus';

function faceFor(k) {
  switch (k.action) {
    case 'slot': return R.slotFace(st.slot(k.slot), tick);
    case 'new': return R.commandFace('new', 'New');
    case 'approve': return R.commandFace('approve', 'Approve');
    case 'reject': return R.commandFace('reject', 'Reject');
    case 'ship': return R.commandFace('ship', 'Ship');
    case 'plan': return R.commandFace('plan', 'Plan');
    case 'voice': return R.commandFace('voice', 'Voice');
    case 'stop': return R.commandFace('stop', 'Stop');
    case 'model': return R.modelFace(model, false);
    case 'next': {
      const list = st.needsMe();
      const err = list.some(s => s && s.state === 'error');
      return R.commandFace('next', list.length ? 'Needs you' : 'All clear',
        list.length ? { accent: err ? R.COLORS.error : R.COLORS.input, badge: String(list.length) } : {});
    }
    case 'page': {
      const total = st.slots.filter(Boolean).length;
      return R.pageFace(0, total > KM.slotsPerPage ? 2 : 1, st.overflow, { label: 'THIS PC', remote: false, forced: false, online: true });
    }
    case 'project': {
      const name = st.projectName();
      const i = name ? st.projects.findIndex(p => p.name.toLowerCase() === name.toLowerCase()) : -1;
      return R.projectFace(name, Math.max(0, i), st.projects.length, st.needsMe(true).length, st.needsMe(false).length);
    }
    default: return R.frame('');
  }
}

const img = svg => `<img src="${R.toDataUrl(svg)}" width="${KEY_PX}" height="${KEY_PX}" alt="">`;

const rows = KM.GRID.map((row, r) =>
  `<div class="row">${row.map((_, c) => {
    const k = KM.keys.find(x => x.row === r && x.col === c);
    return `<div class="key">${img(faceFor(k))}<span>${k.action}${k.slot !== null ? ` ${k.slot + 1}` : ''}</span></div>`;
  }).join('')}</div>`).join('\n');

const strip = `<div class="row strip">` +
  KM.round.map(a => `<div class="key round">${img(faceFor({ action: a, slot: null }))}<span>${a} (button)</span></div>`).join('') +
  `<div class="key"><img src="${R.toDataUrl(R.effortFace('high', false, 1))}" width="${KEY_PX}" height="${KEY_PX}" alt=""><span>knob: effort</span></div>` +
  `</div>`;

const html = `<!doctype html><meta charset="utf-8"><title>Vibe Controller deck preview</title>
<style>
  body { background:#17181c; color:#d6d8de; font:14px "Segoe UI",system-ui,sans-serif; margin:0; padding:32px; }
  h1 { font-size:19px; font-weight:600; margin:0 0 4px; }
  p.sub { color:#8a8e99; margin:0 0 28px; }
  .deck { display:inline-block; background:#0b0c0e; border:1px solid #2a2c31; border-radius:16px; padding:18px; }
  .row { display:flex; gap:10px; margin-bottom:10px; }
  .row:last-child { margin-bottom:0; }
  .strip { margin-bottom:20px; padding-bottom:18px; border-bottom:1px dashed #2a2c31; }
  .key { display:flex; flex-direction:column; align-items:center; gap:6px; }
  .key img { border-radius:9px; display:block; }
  .key.round img { border-radius:50%; }
  .key span { font-size:11px; color:#6f7380; letter-spacing:.4px; }
</style>
<h1>Vibe Controller &mdash; VSD N1 deck</h1>
<p class="sub">${demo ? 'Made-up sessions' : 'Your real Claude sessions'} &middot; keys drawn at ${KEY_PX}px &middot; ${new Date().toLocaleString()}</p>
<div class="deck">
${strip}
${rows}
</div>`;

const out = path.join(__dirname, '..', 'deck-preview.html');
fs.writeFileSync(out, html);
console.log(`Wrote ${out}`);
if (!demo) {
  const live = st.slots.filter(Boolean).length;
  console.log(`Using your real data: ${live} session(s) in slots, ${st.needsMe(true).length} waiting on you.`);
  if (!live) console.log('No sessions in the window yet. Try `node tools/faces.js --demo` to see every state.');
}
