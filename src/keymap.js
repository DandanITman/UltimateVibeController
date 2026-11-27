// What each physical control on the pad does.
//
// The VSD N1 has 15 LCD keys in 3 columns x 5 rows, 2 round buttons above them, and a knob.
// Your old VSD Craft layout used all 15 keys, so Review moved onto a hold of Plan to free
// one for Model. Change the grid below to rearrange; nothing else needs touching.
//
// Actions:
//   slot      one Claude session. Tap: jump to it. Hold: hide it until it does something new.
//   new       new Claude Code session, in the chosen project's folder
//   approve   Ctrl+Enter (approve the open card)
//   reject    Tap: Esc (deny). Hold: clear the message box.
//   stop      Esc (stop the agent)
//   ship      types "push"
//   plan      Tap: /plan. Hold: /code-review.
//   model     Tap: next model. Hold: back to opus.
//   next      count of sessions waiting on you. Tap: jump to the longest wait.
//   project   Tap: next recent project. Hold: all projects.
//   page      Tap: slots 1-6 / 7-12. Hold: cycle this PC / auto / each remote PC.
//   effort    shows the reasoning level; tap applies a knob pick that has not been sent yet
//   voice     Tap: Ctrl+D (start or stop dictation). Hold: stop, wait, then Enter.

// Grid order is top-to-bottom, left-to-right. `null` leaves a key dark.
const GRID = [
  ['slot', 'slot', 'slot'],
  ['slot', 'slot', 'slot'],
  ['new', 'approve', 'reject'],
  ['ship', 'next', 'project'],
  ['model', 'plan', 'page'],
];

// The 2 round buttons, in the order the device reports them.
const ROUND = ['voice', 'stop'];

// The three small screens on the top strip are image slots 16, 17 and 18. They are the
// displays for the two round buttons and the knob: in the pad's own calculator face they
// showed *, / and a brightness icon, lining up with the X and division marks on the case.
// So the knob gets its own reasoning readout and the Model key is just the model again.
const STRIP = ['voice', 'stop', 'effort'];

// Build a flat key index -> action table. Index 0 is the top-left LCD key.
function build() {
  const keys = [];
  let slotNo = 0;
  GRID.forEach((row, r) => {
    row.forEach((action, c) => {
      keys.push({
        index: keys.length,
        row: r,
        col: c,
        action: action || 'blank',
        // Slots are numbered in grid order, and page 2 adds slotsPerPage to this.
        slot: action === 'slot' ? slotNo++ : null,
      });
    });
  });
  return { keys, slotsPerPage: slotNo, round: ROUND, strip: STRIP, cols: GRID[0].length, rows: GRID.length };
}

const MAP = build();

// Actions that do something different when held, so main.js knows to wait for the release.
const HOLD_ACTIONS = new Set(['slot', 'reject', 'plan', 'model', 'project', 'page', 'voice']);
const HOLD_MS = 700;

module.exports = { ...MAP, GRID, STRIP, HOLD_ACTIONS, HOLD_MS };
