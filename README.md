# Station Flasher

An [edrys-Lite](https://github.com/edrys-labs/edrys-Lite) station module: students upload Arduino code to the
board at the station. The station sends the code to a compile server, gets the compiled program back and flashes
the board over Web Serial. Everyone in the station room sees the progress, compile errors and the board's serial output,
and can type to the board.

![A student's view: a compile error, then an upload to the Uno and the program's output](screenshot.png)

The station needs only Chrome or Edge and a board on USB. It doesn't need Docker or the Arduino IDE.

Supported boards: Arduino Uno, Arduino Nano, Arduino Nano with the old bootloader (most clones), Arduino Mega
2560, classic ESP32 devkits (with a CH340 or CP2102 USB chip), Arduino Nano ESP32 (also on the Arduino Alvik).
Boards the module recognises by their USB id but can't flash (Leonardo, Micro, Nano Every, Uno R4, RP2040
boards) are named at the station and in the room; their serial monitor still works. If an Uno, a Mega or a Nano
ESP32 is connected while the class is set to another board, the station says so.

A typical sketch flashes in about a second on AVR boards. Big programs take longer, as with the Arduino IDE:
150 KB on a Mega takes about 45 s. ESP32 boards get the whole flash layout the Arduino IDE writes (bootloader,
partition table, app, on the Nano ESP32 also Arduino's recovery program): about 3 s on a classic ESP32, 5 s on a
Nano ESP32.

The module follows the classroom's light or dark theme; the terminal stays dark.

## How it works

1. A student presses Run in the editor module. The editor sends its `execute` message with the code to the
   room.
2. The station puts the code in a queue. It flashes one at a time, and each student has at most one entry
   waiting (newer code replaces their waiting code and keeps its place).
3. The station sends the code to the compile server (`POST /compile`) and asks for the result every second.
4. AVR: it resets the board into its bootloader (DTR) and writes the program with the STK500 protocol, then reads
   it back to verify it. ESP32: it writes the images with [esptool-js](https://github.com/espressif/esptool-js)
   (see below).
5. It reopens the serial monitor; the program's output goes to everyone in the room.

### ESP32

esptool-js 0.7.1 is loaded from jsdelivr, only in classes whose board is an ESP32. Before writing, it reads which
chip the board has; a program for another chip is refused, so a wrong `board` setting can't overwrite the board's
bootloader.

- **Classic devkit:** esptool-js resets the board into its bootloader with DTR/RTS, on the same port.
- **Arduino Nano ESP32:** its sketch reboots into the chip's ROM bootloader when the port is opened at 1200 baud.
  The bootloader is another USB device (`303a:1001`), so Chrome needs one click at the station before the module
  may open it: the station shows **Allow bootloader port** until that is done. After the flash the board comes
  back as its sketch's USB device and the monitor reopens. A Nano ESP32 that runs MicroPython (as the Alvik ships)
  ignores the 1200-baud signal: double-tap its reset button once, then upload; from then on it runs Arduino code
  and switches by itself.

Three steps esptool-js 0.7.1 doesn't do by itself, all found on real boards: after flashing, the module resets the
chip itself (esptool-js's hard reset never raises RTS); on the Nano ESP32 it first clears the "force download"
flag the 1200-baud reboot set, or the chip would land in the bootloader again (Python esptool does the same); and
the serial monitor raises DTR on native USB boards, without which the Arduino core sends no output. esptool-js
waits for the chip with the page's timers, which Chrome slows in a background tab, so the module runs the flash
with timers from a worker.

Flashing has to happen at the station, because the board is on the station's USB. The compile server does the
heavy part: compiling.

## Lab entry

Add the module next to an editor in the station's room:

```yaml
modules:
  - url: https://edrys-labs.github.io/module-editor/
    name: Code
    config:
      language: cpp
      runCommand: execute
    showInCustom: station
  - url: https://edrys-labs.github.io/module-station-flasher/
    name: Arduino
    stationConfig:
      board: Arduino Uno
      baud: 9600
    showInCustom: station
```

## Configuration

All fields are in `stationConfig` (the teacher sets them for every station of the class):

| Field | Default | Meaning |
|-------|---------|---------|
| `board` | `Arduino Uno` | `Arduino Uno`, `Arduino Nano`, `Arduino Nano (old bootloader)`, `Arduino Mega 2560`, `ESP32 (classic devkit)` or `Arduino Nano ESP32`. Older Nanos and most clones need the old bootloader. |
| `baud` | `9600` (AVR), `115200` (ESP32) | baud rate of the serial monitor, as in `Serial.begin()` in the students' code. On the Nano ESP32 (native USB) it doesn't matter; on a classic ESP32 it must match. |
| `runCommand` | `execute` | message subject that uploads code; the same as `runCommand` of the editor |
| `server` | `http://localhost:8080` | address of the compile server; a school can run its own edrys-compile-server |
| `token` | none | only if the compile server requires a token |

**The token is not secret from the class.** Every config of a module, `stationConfig` too, reaches the browser of
every participant, so anyone in the class can read it in the devtools. Give each class its own token, so a
leaked one can be revoked without affecting others.

At the station, **Settings** can override the server address for that station only. The override is kept in the
station's browser, and so is an anonymous station id, which the compile server uses to share its queue fairly
between stations behind one school address.

## Using it at the station

1. Open the station link in Chrome or Edge, plug in the board, click **Connect board** and pick its port. Do this
   once: after a reload or replug the station reconnects by itself. For a Nano ESP32, also click **Allow
   bootloader port** once and pick the board in the list that opens.
2. Leave the window open; the tab may stay in the background or behind other windows. Students enter the
   station's room and upload code.

Use one Station Flasher per station room: two entries would both take every upload. Only one program can use the
board's port at a time: close the Arduino IDE's serial monitor and other tabs that
use the board.

If flashing fails with "the board did not answer", the `board` setting probably doesn't match the board. For a
Nano, try the other Nano entry. A classic ESP32 devkit without an auto-reset circuit needs its BOOT button held
while the upload starts.

On Linux, if the station reports "serial error: The device has been lost" right after connecting although the
board is still plugged in, another program (avrdude, the Arduino IDE, a Python script) left the port in a mode
Chrome can't read. Unplug and replug the board, or run `stty -F /dev/ttyACM0 min 1`.

## Contract

| | |
|---|---|
| `show-in` | `station` |
| Listens to | `execute` (or `runCommand`) from any module in the room: the sketch as a string, or `JSON.stringify({file: {name: content}})` with several files, as module-editor sends them |
| Messages | `station-flasher.output` (station → room: terminal text), `station-flasher.input` (room → station: keystrokes) |
| State | `station-flasher.status`: `{phase, board, baud, user, position, percent, message, queue}`, written by the station |
| Browsers | station: Chrome, Edge (Web Serial); everyone else: any browser |

The module must be served as an HTML page (GitHub Pages or a local server), not inlined as a YAML or `fetch`
module. Those run as `data:` pages, which the compile server refuses (`Origin: null`).

## Development

```sh
npx serve --cors .   # or any server that sends CORS headers
```

Tests are in [edrys-module-tests](https://github.com/edrys-labs/edrys-module-tests)
(`modules/module-station-flasher`). They use a fake compile server and a fake Arduino with an STK500 bootloader
behind a fake Web Serial port; for ESP32, a fake board that behaves as the real ones did on the bench, and a fake
esptool-js served in place of the jsdelivr one.

## Credits

`lib/stk500.js` is based on [js-stk500v1](https://github.com/jacobrosenthal/js-stk500v1) (npm `stk500` 2.0.3),
© 2014 Jacob Rosenthal, MIT License. The changes are listed at the top of that file.
`lib/stk500v2.js` (Mega 2560) follows Atmel's AVR068 and avrdude; its command parameters are those of
[js-stk500](https://github.com/Pinoccio/js-stk500) (npm `stk500-v2`), © 2014 Pinoccio, MIT License.
`xterm/` is [xterm.js](https://github.com/xtermjs/xterm.js), MIT License.
[esptool-js](https://github.com/espressif/esptool-js) (loaded from jsdelivr, not included) is © Espressif
Systems, Apache License 2.0.

## License

MIT, see [LICENSE](LICENSE).
