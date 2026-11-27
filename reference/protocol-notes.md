# VSD N1 protocol notes

Working notes while building `src/protocol.js`. Two kinds of evidence are kept apart:
what the hardware itself told us, and what the vendor's own library hints at.

## 1. Measured on the real device (trustworthy)

| | |
|---|---|
| USB | `5548:1002`, bcdDevice `0x0002` (each pad has its own serial) |
| USB product string | `HOTSPOTEKUSB HID DEMO` |
| Control channel | interface 0, HID usage page `0xFFA0`, usage `0x0001` |
| Second interface | keyboard + consumer control collections (not used by us) |
| Output report | **1024 bytes** |
| Input report | **512 bytes** |
| Feature reports | not supported (the vendor app's own call returned -1) |
| Exclusive open | works from Node via `node-hid`, verified |
| Idle traffic | none; the pad sends nothing until you touch it |

Layout, from the old deck's working VSD Craft profile: **15 LCD keys in 3 columns x 5 rows**,
2 round buttons above the grid, 1 rotary knob.

The vendor app logged these for this pad:

```
hid_get_input_report_lenght()   ->  512
hid_get_output_report_lenght()  -> 1024
hid_get_feature_report_lenght() ->   -1
```

## 2. From the vendor's own library

Mined from `SDLibrary1.pdb` (shipped with VSD Craft, full debug symbols) and
`SDLibrary1.dll`. These are **function and field names**, so they prove which operations
exist and roughly how an image upload is sequenced. They do **not** give the byte values.

### Command builders found

| Symbol | Almost certainly |
|---|---|
| `sendPicSizeCommand`, `getLogoSizeCommand`, `sendLogoSizeCommand` | announce an image and its byte length before the pixel data |
| `sendPixmapEndCommand` | end of pixel data for one image |
| `getFinishCommand`, `getUploadFinishedCommand`, `addFinishCommand` | commit, makes the image appear |
| `getClearCommand`, `sendClearCommand`, `addClearCommand` | clear one key |
| `getClearAllCommand`, `sendClearAllCommand`, `addClearAllCommand` | clear every key |
| `addLampControlCommand` | brightness / backlight |
| `sendChangeDirectionCommand` | rotation (the config had `RotationAngle`) |
| `sendDisconnectCommand` | clean shutdown |
| `addKeyboardDownCommand`, `addKeyboardUpCommand` | the pad's own keyboard passthrough |
| `getCopyCommand`, `getPasteCommand` | copy/paste of key faces |
| `sendBLEFCommand`, `getQUCMDCommand`, `addQUCMDCommand` | `BLEF` and `QUCMD` are literal tags |
| `addModeChangedCommand` | device mode switch |

So one key image is a **three-phase upload**: announce size → stream pixel data in chunks →
commit. That matches the other drivers in this family.

### Other useful names

`keyCount`, `iconSize`, `productType`, `deviceType`, `DefaultResolution` — the library keeps a
per-model table of key count and key image size, so those differ by model and must not be
hardcoded from a sibling device.

`getHidInputReport`, `getInputReport`, `getFeatureReport`, `getHidFeatureReport`,
`getCurrentKey`, `getDeviceKeys`, `getDeviceBrightness`, `getCurrentBrightness`,
`getFirmwareVersion`, `getHardwareFirmwareVersion`, `getDeviceSerialNumber`,
`getImageByteArrayDataFormat`.

`getImageByteArrayDataFormat` implies the image format is a parameter, not fixed, so the
format likely varies by model too.

### Dead end worth recording

Grepping the DLL for ASCII tags like `CRT` only matched MSVC linker sections
(`.CRT$XCA`, `.CRT$XCU` …), and `ACK` only matched Chinese log strings. The command bytes
are built in code, not stored as plain strings, so they cannot be grepped out of the binary.
`BLEF` and `QUCMD` are the exceptions and do appear as literal tags.

## 3. The wire format (settled)

Implemented in `src/protocol.js`. Best evidence is the vendor's own `StreamDock-Device-SDK`
(`streamdockN1.cpp`, `StreamDockN1.py`) plus a disassembly of their closed `libtransport.so`.
Cross-checked against four independent community drivers on the same vendor ID.

**No published source names `5548:1002`.** The vendor's own device table lists `5548:1000`
as the VSDinside M18 and nothing at `1002`, so their factory would refuse this pad outright.
It is treated as an N1 because the report sizes (513/1025), 15 LCD keys, 2 round buttons and
1 knob match `StreamDockN1` and nothing else.

### Framing
Every write is `[0x00 report ID] + payload + zero padding`, **1025 bytes total**. Short
reports are silently ignored by the firmware.

### Commands (payload, before padding)

| Command | Bytes |
|---|---|
| Dock mode | `43 52 54 00 00 4D 4F 44 00 00 33` (`MOD`, `0x31+2`) |
| Wake | `43 52 54 00 00 44 49 53` (`DIS`) |
| Sleep | `43 52 54 00 00 48 41 4E` (`HAN`) |
| Brightness | `43 52 54 00 00 4C 49 47 00 00 <0-100>` (`LIG`, value at offset 10) |
| Clear | `43 52 54 00 00 43 4C 45 00 00 00 <slot>` (`CLE`, slot at offset 11, `FF` = all) |
| Commit | `43 52 54 00 00 53 54 50` (`STP`) |
| Keep-alive | `43 52 54 00 00 43 4F 4E 4E 45 43 54` (`CONNECT`) |
| Image header | `43 52 54 00 00 42 41 54 <len BE32> <slot>` (`BAT`) |
| Goodbye | `43 52 54 00 00 43 4C 45 00 00 44 43` |

Brightness writes offset 10, clear writes offset 11. Not a typo; confirmed in both
disassemblies.

### Images
96x96 baseline JPEG, RGB, **no rotation, no flip**, at or under 9000 bytes. Header, then
headerless 1024-byte chunks, then `STP`. Nothing appears until the commit.

Key slots are **1-based row-major from the top-left**, 1..15, with no off-by-one: the N1
does not override `getImageKeyValue()`. Slots 16-18 are second screens, two of which sit
under the round buttons. We do not draw those yet.

### Input (512 bytes, no report ID byte)

| Byte | Meaning |
|---|---|
| 0-2 | `41 43 4B` (`ACK`) |
| 5-6 | `4F 4B` (`OK`) |
| 9 | control id |
| 10 | `01` press, `00` release |

| Control id | What |
|---|---|
| `0x01`-`0x0F` | LCD keys 1-15 |
| `0x1E`, `0x1F` | the two round buttons |
| `0x23` | knob press |
| `0x32` / `0x33` | knob turn left / right |
| `0x00` | filler, ignore |
| `0xFF` | write acknowledgement, ignore |

**The trap:** for a knob turn, byte 10 is **always `0x00`**. Decoding that as "not pressed"
makes the knob silently dead. One report per detent, no step count, so velocity means
counting reports.

Companion's `N1.ts` lists the control ids in decimal (30, 31, 35, 50, 51), which looks like
a missing `0x` but is correct: 30 decimal is `0x1E`. `protocol.js` accepts both those and
the sibling models' `0x30`/`0x31`/`0x35`/`0x50`/`0x51`; the two sets do not overlap.

### Do not touch
`LOG` writes the boot logo **to ROM** and the vendor's own comment says bad data may brick
the device. `M_V` page switching looks copy-pasted from another product. Neither is used.

## 3b. Seen on the actual hardware (photo, 27 Nov)

The pad booted into its **calculator** face: `Num + -` / `7 8 9` / `4 5 6` / `1 2 3` /
`0 . Enter`, with `*` and `/` on the top strip. So:

- **`MOD` byte `0x33` is CALCULATOR mode, not dock.** Both published sources are wrong for
  this unit, and they only looked like they agreed because `0x30+3` and `0x31+2` both give
  `0x33`. That shifts the table up by one, so dock is most likely **`0x34`**.
- In calculator mode the firmware owns the screens and silently ignores `BAT`. Every write
  is accepted and nothing appears, which is exactly what we saw.
- It also explains the zero input reports: in calculator mode presses go out as keystrokes
  on interface 1, not as reports on the vendor channel.

**The pad has 18 screens, not 15.** A strip of three small displays sits above the grid
(showing `*`, `/` and a brightness icon in calculator mode). Those are slots 16-18. The two
round buttons are plain physical buttons with no screens, labelled X and division on the case.

The main grid is confirmed **3 wide x 5 tall, row-major**, which matches the calculator's
own number layout.

## 3c. THE INIT ORDER (the thing that cost a whole afternoon)

**`CONNECT` must be sent before `MOD`, with pauses.** Nothing else unlocks the screens.

The pad ignores a mode switch until the host has announced itself. Send `MOD` first and it
is silently dropped. The pad then:

- stays on its built-in calculator face
- accepts every write without error
- draws nothing from `BAT`
- ignores `CLE`
- reports no key presses on the vendor channel
- **but still obeys `LIG`**, so the backlight responds perfectly

That last point is what makes this so hard to diagnose: brightness working "proves" the
framing is right and the pad is listening, which sends you hunting for a wrong mode byte.
Ten different `MOD` values were tried and none worked, because the byte was never the
problem. `0x33` was correct from the very first attempt.

Proven working order:

```
sleep 150 ms
CONNECT
sleep 300 ms
CONNECT
MOD 0x33
sleep 300 ms
DIS, LIG <pct>, CLE 0xFF
sleep 200 ms
STP
sleep 300 ms
CONNECT          (then every 2 s forever)
```

The pauses matter. Without them the mode switch does not take.

This also explains the vendor SDK's startup, which looked like an odd detail at the time:
it sleeps 100 ms and starts its heartbeat thread *before* calling `switchMode`. That
ordering is not incidental, it is load-bearing. And one community driver says flatly that
`CONNECT` "takes the device out of its idle demo mode" — the calculator **is** that demo
mode. Both clues were in the research from the start and were read as "keep-alive" rather
than "unlock".

### Diagnosis order for anything like this, in future

1. Does `LIG` change the backlight? Separates framing from everything else.
2. Do key presses arrive on the vendor channel? Separates mode from drawing.
3. Only then worry about image bytes.

## 4. Still unconfirmed (needs eyes on the pad)

- **Key pixel size.** 96 is the vendor SDK's N1 value, but third-party drivers say 100, and
  no source covers `5548:1002`. Wrong size shows as cropped or undersized art, not failure.
- **Slot numbering.** Identity is expected. If "1" lands bottom-left, the M18-style
  row flip applies instead: set `"slotScheme": "flip-rows"` in config.
- **Which round button is `0x1E`.** One press answers it.
- **What slot 18 draws on.** Three second screens, two round buttons.

## 4. How to confirm anything on the hardware

```powershell
node tools/probe.js            # list the pad's HID interfaces
node tools/probe.js watch      # dump input reports, changed bytes marked with *
node tools/probe.js send 43 52 54 00 00   # write one raw output report
```

`watch` is how the key, button and knob offsets get pinned down: press each control in turn
and read off which byte moved. Do that before trusting any offset taken from a sibling model.
