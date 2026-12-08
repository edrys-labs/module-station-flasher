/**
 * The Web Serial object the station uses. Chrome on Android has
 * navigator.serial but lists no USB boards there; WebUSB reaches USB CDC
 * boards (genuine Uno, Mega, Leonardo, Pico, …) through Google's
 * web-serial-polyfill (Apache-2.0, v1.0.15, lib/web-serial-polyfill.js, with a
 * patched read loop, see its pull()).
 * USB-serial chips with their own protocol (CH340, CP210x, FTDI) stay out of reach.
 */
import { serial as usbSerial } from './web-serial-polyfill.js'

// shortcut: Android is detected by user agent; drop the polyfill once Chrome on Android lists USB ports in Web Serial
export const serial = /Android/i.test(navigator.userAgent) && navigator.usb ? usbSerial : navigator.serial
