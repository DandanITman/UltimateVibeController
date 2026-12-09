<div align="center">

# Ultimate Vibe Controller

### The Ultimate Vibe Controller: See all your Claude Code sessions on a physical deck. Never touch your keyboard or alt-tab again.

<img src="docs/deck.webp" width="430" alt="The deck running: a finished session in green, ALL CLEAR on the alerts key, reasoning on high, and the model showing opus 5">

</div>

---

You run a lot of Claude sessions. One is building, one is waiting on your approval, one died
twenty minutes ago and you haven't noticed.

This puts all of them on a macro pad. One key per session, colour-coded, so you know the state
of every one at a glance:

| | |
|---|---|
| 🔵 Blue, moving dots | Working |
| 🟡 **Yellow** | **Needs you.** Permission card, question, or a plan to approve |
| 🟢 Green | Done |
| ⚪ Grey | Done, and you've looked at it |
| 🔴 Red | Error |
| ⬛ Dashed | Empty slot |

Look at a key, tap it, and you're in that session. Easy peasy. No window switching, no alt-tab
archaeology.

It drives the pad over raw USB HID, so the vendor's software is not installed and not running.

## What each key does

The top strip labels the two round buttons and the knob. The grid is six session slots and
nine controls.

| Key | Tap | Hold |
|---|---|---|
| **Slots 1-6** | Jump to that session | Hide it until it does something new |
| **New** | New session in the current project's folder | |
| **Approve** | `Ctrl+Enter`, approve the open card | |
| **Reject** | `Esc`, deny it | Clear the message box |
| **Ship** | Types `push` | |
| **Needs you** | Jump to whoever has waited longest; press again for the next | |
| **Project** | Next of your 5 recent projects | Back to all projects |
| **Model** | Cycle opus → sonnet → haiku → fable | Back to opus |
| **Plan** | Types `/plan` | Types `/code-review` |
| **Page** | Slots 1-6 / 7-12 | Cycle this PC → auto → remote PCs |
| **Voice** (round) | Press to start talking, press again to send | Send, with extra time to finish |
| **Stop** (round) | `Esc`, halt the agent | |
| **Knob** | Turn: reasoning low → max | Press: apply now |

## Setup

You need **Node 20+**, **Windows** or **macOS**, the **Claude desktop app**, and a VSD N1 /
MiraBox Stream Dock N1 (USB `5548:1002`). The steps below are for Windows; see
[macOS](#macos) for the Mac.

```powershell
git clone https://github.com/DandanITman/UltimateVibeController
cd UltimateVibeController
npm install
```

**1. Check the hardware talks.** Draws a numbered grid on the pad.

```powershell
node tools/selftest.js
```

Is "1" on the top-left key, and does each number fill its key? If not, see
[Tuning](#tuning) below. If the screens stay on the pad's built-in calculator, that's
covered in [Troubleshooting](#troubleshooting).

**2. Install the status hook.** This is what makes the slots live. Copy
[`hooks/claude-deck-hook.mjs`](hooks/claude-deck-hook.mjs) to `~/.claude/hooks/` and register
it in `~/.claude/settings.json` for these events:

```
SessionStart  UserPromptSubmit  PreToolUse  PostToolUse  PostToolUseFailure
PermissionRequest  PermissionDenied  Stop  StopFailure  SessionEnd  Notification
```

**3. Run it.**

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

Starts now and at every login, no console window. Remove with `.\install.ps1 -Uninstall`.

## macOS

Same pad, same hook, same keys. Only the key sender, the paths and the autostart differ.

**1. Install and check the hardware.**

```bash
git clone https://github.com/DandanITman/UltimateVibeController
cd UltimateVibeController
npm install
node tools/selftest.js
```

Check the same things as on Windows: the numbered grid, the brightness ramp, and your key
presses in the output.

**2. Install the status hook.** Copy `hooks/claude-deck-hook.mjs` to `~/.claude/hooks/` and
register it in `~/.claude/settings.json` for the same events as on Windows. Use the absolute
path to `node`, because Claude may not run hooks with your shell's `PATH`:

```json
{ "type": "command", "command": "/path/to/node \"$HOME/.claude/hooks/claude-deck-hook.mjs\"", "async": true, "timeout": 5 }
```

**3. Run it at login.**

```bash
./install.sh
```

This installs a LaunchAgent (`~/Library/LaunchAgents/com.vibecontroller.deck.plist`) that
starts the deck now and at every login, and restarts it if it exits. Remove it with
`./install.sh --uninstall`.

**4. Grant Accessibility.** The action keys press keys in Claude through System Events. Turn
on the `node` binary that `install.sh` printed in System Settings > Privacy & Security >
Accessibility. If you run the deck or `tools/try-key.js` from a terminal, that terminal needs
Accessibility too.

The deck keeps its config and log in `~/Library/Application Support/ClaudeDeck/`.

### Mac shortcuts

The Mac app does not answer to the Windows shortcuts. The deck sends these instead:

| Key | Mac | Notes |
|---|---|---|
| Approve | `Cmd+Enter`, twice | Claude ignores the first press after a card appears, and any press while the message box holds text |
| Reject | `Cmd+.` | `Esc` does not deny a tool card on the Mac |
| Stop | `Esc` | |
| Voice | `Cmd+D` | |
| Reject (hold) | `Cmd+A`, `Backspace` | |

To change any of them, on either OS, put a `"shortcuts"` object in `config.json`, for example
`{ "shortcuts": { "reject": "#." } }`. The names are `approve`, `reject`, `stop`, `clear` and
`dictate`. The values are SendKeys strings: `^` Ctrl, `+` Shift, `%` Option, `#` Cmd, plus
`{WAIT 450}` for a pause. `node tools/try-key.js '#.'` sends one shortcut to Claude after a
3 s countdown, to test it.

## Dictating prompts

Press **Voice**, talk, press it again. That's it — the second press stops dictation and hits
Enter for you. The strip screen above it turns red and says LISTENING while recording, so
you can see the state rather than guess.

For a long prompt, **hold** the button to finish instead of tapping it. That waits an extra
second and a half before pressing Enter, so a transcript that is still catching up has time
to land.

Your words go into Claude's composer through Claude's own dictation, so you can say
anything, slash commands included.

Still sending too early? Raise `voiceSendMs` (tap) or `voiceHoldSendMs` (hold) in the config.

## Tuning

Everything lives in `%LOCALAPPDATA%\ClaudeDeck\config.json` (on macOS,
`~/Library/Application Support/ClaudeDeck/config.json`). All optional.

```json
{
  "brightness": 70,
  "keyPx": 96,
  "stripPx": 80,
  "slotScheme": "identity",
  "windowHours": 12,
  "projectCount": 5,
  "effortApplyMs": 2000,
  "voiceSendMs": 1000,
  "voiceHoldSendMs": 2500,
  "voiceTapSends": true
}
```

- **`keyPx`** — key image size. 96 comes from the vendor's N1 class; other drivers claim 100.
  If your art looks cropped or small, try the other.
- **`slotScheme`** — `identity` means slot 1 is top-left. If your images land on the wrong
  rows, use `flip-rows`.
- **`voiceTapSends`** — `false` makes a tap on Voice only stop dictation, so you can review
  the text first. Holding still sends.
- **`keyTheme`** — `"dark"` draws the action, Page and Project keys on black. The Project
  key turns purple whenever a project filter is on.
- **`windowHours`** — how far back a session counts as current.

To rearrange the keys, edit the `GRID` array at the top of
[`src/keymap.js`](src/keymap.js). That's the whole layout.

## Troubleshooting

**The pad shows a calculator and ignores everything.** It's in the wrong mode. The deck
handles this, but if you're writing your own: `CONNECT` must be sent **before** `MOD`. See
the notes below, this one is nasty.

**Keys are blank.** Check `%LOCALAPPDATA%\ClaudeDeck\deck.log`. If the pad wasn't found,
replug it and make sure nothing else has it open (the vendor app included).

**Slots are empty.** The hook isn't registered. Check `~/.claude/settings.json` mentions
`claude-deck-hook`.

**Keys do nothing.** The key sender needs to find the Claude window, so the desktop app must
be running, not just the CLI.

## Notes from reverse-engineering this thing

Nobody publishes a driver for `5548:1002`. The vendor's own SDK doesn't list it. So this was
worked out from their SDK's N1 class, a disassembly of their closed transport library, four
community drivers for sibling pads, and a lot of staring at a calculator.

Full byte-level detail is in [`reference/protocol-notes.md`](reference/protocol-notes.md).
The highlights:

**`CONNECT` before `MOD`, or nothing works.** The pad ignores a mode switch until the host has
announced itself. Get this backwards and the pad accepts every write without error, draws
nothing, reports no key presses — **but still obeys brightness perfectly.** So the obvious
"is it listening?" test passes while nothing else does, and you'll go hunting for a wrong
mode byte that was right all along. Ten were tried. The first one was correct.

**Diagnose in this order.** Does brightness change? That's framing. Do key presses arrive?
That's mode. Only then worry about image bytes. Skipping a step costs an afternoon.

**The pad has 18 screens, not 15.** Slots 16-18 are the little strip above the grid, and they
label the two round buttons and the knob.

**A knob turn reports byte 10 as `0x00`, always.** Treat that as "not pressed" and your knob
is silently dead.

**Don't touch `LOG`.** It writes the boot logo to ROM and the vendor's own source warns that
bad data may brick the device.

## How it works

```
device.js    opens the pad, chunks writes, turns reports into events
protocol.js  the byte layouts. The only file that knows the wire format.
keymap.js    which key does what. Edit GRID to rearrange.
render.js    draws each key as SVG, rasterises to JPEG
store.js     builds the session list from the hook + Claude's session records
main.js      the app: key handling, drawing loop, actions
```

Key faces are drawn in a fixed 144-unit square and scaled on output, so the layout holds at
any key size.

Nothing talks to the internet. It reads local files and sends keystrokes. The one exception
is the optional remote-PC agent, which you configure and point at your own machines.

### Tools

| | |
|---|---|
| `node tools/selftest.js` | Bring the pad up, draw a numbered grid |
| `node tools/faces.js --demo` | Render the whole deck to an HTML page |
| `node tools/probe.js watch` | Dump raw input reports, changed bytes marked |
| `node tools/learn.js` | Learn the button layout by watching you press them |
| `node tools/brightness.js` | Is the pad listening at all? |
| `node tools/strategies.js` | Try whole startup sequences when it won't wake up |

## A warning if you screenshot your own deck

The slots show your real session titles. Blur them before posting.

## Credits

The protocol came from reading other people's work:
[MiraboxSpace/StreamDock-Device-SDK](https://github.com/MiraboxSpace/StreamDock-Device-SDK),
[4ndv/mirajazz](https://github.com/4ndv/mirajazz),
[stevemurr/streamdock](https://github.com/stevemurr/streamdock),
[bitfocus/companion-surface-mirabox-stream-dock](https://github.com/bitfocus/companion-surface-mirabox-stream-dock),
and [rahimnathwani/dockctl](https://github.com/rahimnathwani/dockctl).

## License

MIT. Do what you like with it.
