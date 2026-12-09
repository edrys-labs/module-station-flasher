# Station Flasher

An [edrys-Lite](https://github.com/edrys-labs/edrys-Lite) station module: students upload code to the board at
the station. Everyone in the station room sees the progress, compile errors and the board's serial output, and
can type to the board.

![A student's view: a compile error, then an upload to the Uno and the program's output](screenshot.png)

The station needs only a browser with Web Serial (Chrome, Edge or Firefox 151+) and a board on USB. It doesn't
need Docker or the Arduino IDE. A Nano ESP32 needs Chrome or Edge. On an Android phone (Chrome, board on a USB-OTG
adapter) the station reaches boards with their own USB chip, such as a genuine Uno, Mega or Leonardo, through WebUSB;
clones with a CH340 or CP2102 chip don't work there. iPhones have neither Web Serial nor WebUSB.

- **Arduino Uno, Nano, Mega, UNO WiFi Rev2 and Adafruit Circuit Playground Classic code** is compiled in the station's browser, with the same compiler, core and
  libraries as the Arduino IDE ([avr-gcc-wasm](https://github.com/edrys-labs/avr-gcc-wasm)); the station flashes
  the result over Web Serial. No compile server needed.
- **ESP32 code** is compiled on a compile server (edrys-compile-server), then flashed the same way.
- **MicroPython code** is copied to the board and run there, with no compile server.

## Usage

Add the module to your class with this URL:

```
https://edrys-labs.github.io/module-station-flasher/
```

## Supported boards

| Language | Boards |
|----------|--------|
| Arduino | Uno, Nano, Nano with the old bootloader (most clones), Mega 2560, Adafruit Circuit Playground Classic, UNO WiFi Rev2, classic ESP32 devkits (CH340 or CP2102 USB chip), Nano ESP32 (also on the Arduino Alvik) |
| MicroPython | Calliope mini 1.x/2.x, Calliope mini 3 (not tested on a real board yet), Raspberry Pi Pico, other boards running MicroPython (an ESP32, for example) |

Boards the module recognises but can't flash (Leonardo, Micro, Nano Every, Uno R4, RP2040 boards without
MicroPython) are named at the station; their serial monitor still works.

## Lab entry

Add the module next to an editor in the station's room:

```yaml
modules:
  - url: https://edrys-labs.github.io/module-monaco-editor/
    config:
      language: cpp
      runCommand: execute
    showInCustom: station
  - url: https://edrys-labs.github.io/module-station-flasher/
    stationConfig:
      board: Arduino Uno
      baud: 9600
      runCommand: execute
    showInCustom: station
```

For a MicroPython board, set the editor's `language` to `python` and `board`, for example, to
`Calliope mini 1.x/2.x (MicroPython)`. `baud` is optional; `server` and `token` are only needed for ESP32 boards.

Use one Station Flasher per station room: two entries would both take every upload.

## Configuration

All fields are in `stationConfig` (the teacher sets them for every station of the class):

| Field | Default | Meaning |
|-------|---------|---------|
| `board` | `Arduino Uno` | `Arduino Uno`, `Arduino Nano`, `Arduino Nano (old bootloader)`, `Arduino Mega 2560`, `Adafruit Circuit Playground Classic`, `Arduino UNO WiFi Rev2`, `ESP32 (classic devkit)`, `Arduino Nano ESP32`, `Calliope mini 1.x/2.x (MicroPython)`, `Calliope mini 3 (MicroPython)`, `Raspberry Pi Pico (MicroPython)` or `Other MicroPython board` |
| `baud` | `9600` (AVR), `115200` (ESP32, MicroPython) | baud rate of the serial monitor, as in `Serial.begin()` in the students' code |
| `runCommand` | `execute` | message subject that uploads code; the same as `runCommand` of the editor |
| `compiler` | `browser` | `browser`: Uno, Nano, Mega, UNO WiFi Rev2 and Circuit Playground compile in the station's browser. `server`: they compile on the compile server too. ESP32 boards always use the compile server |
| `compilerUrl` | `https://edrys-labs.github.io/avr-gcc-wasm/v1/compiler.js` | where the station loads the browser compiler from: a local build, or a copy on your own server (any server that sends CORS headers); relative URLs are relative to the module |
| `server` | `http://localhost:8080` | address of the compile server (ESP32 boards, or `compiler: server`) |
| `token` | none | only if the compile server requires a token |
| `enable` | `{student: true, teacher: true}` | who may upload code and type to the board ("Allowed to control"); the station itself always may. The station checks the sender's role, which edrys-Lite signs, and tells a blocked user in their terminal |

## At the station

1. Open the station link in Chrome or Edge, plug in the board, click **Connect board** and pick its port. Do this
   once: after a reload or replug the station reconnects by itself.
2. Leave the window open. Students enter the station's room and upload code.

Firefox (151+) works too, except for the Nano ESP32. The first time, it asks you to install a small add-on that
allows serial ports for the site. It forgets the port on every reload: click **Connect board** again after one.

With the browser compiler, the station downloads about 6 MB the first time (the compiler and the Arduino core)
and says **Compiler ready**; a library is downloaded the first time a sketch uses it (most are a few KB, FastLED
5 MB, U8g2 4 MB). The browser keeps them for the next visits. A Blink sketch compiles in under a second.

For boards that use the compile server, **Settings** (hidden otherwise) shows whether it can be reached and can override its
address for that station only.

### Browser compiler

- A sketch (`.ino`), or a project with several files: more `.ino` files, `.h`, `.hpp`, `.cpp` and `.c` files.
  The main file is `sketch.ino`, or else the first `.ino` file. Folders and `.S` files are not supported.
- These libraries, in the versions the edrys compile server has: AccelStepper, Adafruit BME280, Adafruit BMP280,
  Adafruit BusIO, Adafruit GFX, Adafruit ILI9341, Adafruit MPU6050, Adafruit NeoPixel, Adafruit SH110X,
  Adafruit SSD1306, Adafruit STMPE610, Adafruit TouchScreen, Adafruit TSC2007, Adafruit Unified Sensor,
  ArduinoJson, Bounce2, DallasTemperature, DHT sensor library, EEPROM, FastLED, Firmata, HID, HX711, IRremote,
  Keypad, LiquidCrystal, LiquidCrystal I2C, LiquidCrystal_PCF8574, MFRC522, NewPing, OneWire, RTClib, SD, Servo,
  SoftwareSerial, SPI, Stepper, TM1637, U8g2, Wire. Any other library fails with
  "`X.h: No such file or directory`"; use `compiler: server` for it.
- **Programs are about 16 % bigger** than in the IDE (up to 35 % with FastLED): the IDE uses link-time
  optimisation, which can't run in the browser. A sketch that just fits into an Uno in the IDE may be too big
  here; the station says so, and the board keeps its previous program.

Only one program can use the board's port at a time: close the Arduino IDE's serial monitor and other tabs that
use the board.

### Adafruit Circuit Playground Classic

Uploads go through the board's bootloader, which is another USB device. Neither of the two USB devices has a
serial number, so Chrome forgets the permission for the board's port whenever it switches between them. The
station's Chrome needs a policy that allows both for the address of the edrys page (the one in the address bar,
not the module's), e.g. on Linux in
`/etc/opt/chrome/policies/managed/edrys-serial.json` (Chromium: `/etc/chromium/policies/managed/`); it applies
after a restart or at `chrome://policy`, **Reload policies**:

```json
{
  "SerialAllowUsbDevicesForUrls": [
    {
      "devices": [
        { "vendor_id": 9114, "product_id": 32785 },
        { "vendor_id": 9114, "product_id": 17 }
      ],
      "urls": ["https://edrys-labs.github.io"]
    }
  ]
}
```

(9114 = 0x239a Adafruit, 32785 = 0x8011 the program, 17 = 0x0011 the bootloader.) If an upload finds no
bootloader, press the board's reset button twice and upload again.

### Arduino UNO WiFi Rev2

Needs Chrome or Edge (WebHID). The board has no bootloader: uploads go through its on-board debugger (mEDBG),
whose serial port is the one to connect, and whose HID interface writes the ATmega4809 directly. Click **Allow
bootloader port** once and pick the board in the list that opens; the policy `WebHidAllowDevicesForUrls` (same
place and form as above, with vendor 1003 = 0x03eb and product 8517 = 0x2145) does the same without the click.
In edrys the module's frame must allow WebHID (`allow="hid"`). On Linux the debugger's HID device needs a udev
rule for the logged-in user, e.g. `/etc/udev/rules.d/70-atmel-medbg.rules`:

```
SUBSYSTEMS=="usb", ATTRS{idVendor}=="03eb", ATTRS{idProduct}=="2145", TAG+="uaccess"
```

### Arduino Nano ESP32

Needs Chrome or Edge at the station: Firefox can't tell the board's two USB devices apart, so uploads fail there.

Uploads go through the board's bootloader, which is another USB device. Click **Allow bootloader port** once and
pick the board in the list that opens. A Nano ESP32 that runs MicroPython (as the Alvik ships) needs a double-tap
on its reset button before the first upload; from then on it runs Arduino code.

### MicroPython boards

MicroPython must already be installed on the board; the module doesn't install it.

- **Calliope mini:** drag the Calliope MicroPython `.hex` file for your version onto its `MINI` drive.
- **Raspberry Pi Pico:** hold BOOTSEL while plugging it in and copy the MicroPython `.uf2` file onto the
  `RPI-RP2` drive.
- **ESP32:** write the official MicroPython firmware once with esptool or Thonny.

The code is saved as `student.py` and started with `import student`; the board's own `main.py` stays untouched.
Students can type to the program, stop it with Ctrl-C and try things at the `>>>` prompt. After a reset or a
replug the board runs its own program again; the student uploads again.

In a project with several files, every file is copied under its own name and `main.py` runs (saved as
`student.py`); without a `main.py`, the first `.py` file runs. File names may contain letters, digits, `_` and
`-`, no folders.

Limits:

- A Calliope mini 1.x/2.x has 9 KB of free RAM and compiles the code on the board: larger programs fail with a
  `MemoryError` in the terminal.
- Every upload runs the board's `boot.py`. If it waits for something, such as Wi-Fi, the upload fails after 5 s.
  For that reason the Arduino Alvik is used with the
  [WebREPL module](https://github.com/edrys-labs/module-micropython-webrepl) instead.

## Troubleshooting

| Message | What to do |
|---------|------------|
| "the board did not answer" | The `board` setting probably doesn't match the board. For a Nano, try the other Nano entry. A classic ESP32 devkit without an auto-reset circuit needs its BOOT button held while the upload starts. |
| "the board does not answer like MicroPython" | MicroPython isn't installed (a Calliope with a MakeCode program, for example), or a program on it ignores Ctrl-C: install MicroPython, or press the board's reset button and upload again. |
| "The compiler could not be loaded" | The station could not download the browser compiler from `compilerUrl`. Check the network (and the URL, if you set one), then reload the station. |
| "compile server not reachable" | Check the address in **Settings**, that the server runs, and that it allows the page the module is served from. |
| "serial error: The device has been lost" right after connecting (Linux) | Another program (avrdude, the Arduino IDE, a Python script) left the port in a mode Chrome can't read. Replug the board, or run `stty -F /dev/ttyACM0 min 1`. |

## Contract

| | |
|---|---|
| `show-in` | `station` |
| Listens to | `execute` (or `runCommand`) from any module in the room: the code as a string, or `JSON.stringify({file: {name: content}})` with several files, as module-editor sends them |
| Messages | `station-flasher.output` (station → room: terminal text), `station-flasher.input` (room → station: keystrokes), `station-flasher.denied` (station → one user: not allowed by `enable`) |
| State | `station-flasher.status`: `{phase, board, baud, user, position, percent, message, queue}`, written by the station |
| Browsers | station: Chrome, Edge, Firefox 151+ (Web Serial, Web Workers, WebAssembly; Nano ESP32: Chrome, Edge only); everyone else: any browser |

The station flashes one upload at a time. Each student has at most one upload waiting; newer code replaces it
and keeps its place.

The module must be served as an HTML page (GitHub Pages or a local server), not inlined as a YAML or `fetch`
module. Those run as `data:` pages, which the compile server refuses (`Origin: null`), and the browser compiler's
worker must come from the module's own origin.

## Development

```sh
npx serve --cors .   # or any server that sends CORS headers
```

Tests are in [edrys-module-tests](https://github.com/edrys-labs/edrys-module-tests)
(`modules/module-station-flasher`); they fake the compile server, the boards and esptool-js, and run the browser compiler from a local
avr-gcc-wasm build.

How the protocols work, and what was measured on real boards, is described at the top of the files in `lib/`.

## Credits

`lib/stk500.js` is based on [js-stk500v1](https://github.com/jacobrosenthal/js-stk500v1) (npm `stk500` 2.0.3),
© 2014 Jacob Rosenthal, MIT License. The changes are listed at the top of that file.
`lib/stk500v2.js` (Mega 2560) follows Atmel's AVR068 and avrdude; its command parameters are those of
[js-stk500](https://github.com/Pinoccio/js-stk500) (npm `stk500-v2`), © 2014 Pinoccio, MIT License.
The browser compiler ([avr-gcc-wasm](https://github.com/edrys-labs/avr-gcc-wasm), GPL-3, loaded at run time,
not included) is Arduino's avr-gcc, binutils, core and libraries built as WebAssembly.
`xterm/` is [xterm.js](https://github.com/xtermjs/xterm.js), MIT License.
[esptool-js](https://github.com/espressif/esptool-js) 0.7.1 (loaded from jsdelivr, not included) is © Espressif
Systems, Apache License 2.0.

## License

MIT, see [LICENSE](LICENSE).
