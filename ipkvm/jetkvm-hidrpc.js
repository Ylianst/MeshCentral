/**
* @description MeshCentral IP-KVM JetKVM HID RPC messages
* @author github.com/DocterDum
* @license Apache-2.0
* @version v0.0.1
*/

/*jslint node: true */
/*jshint node: true */
/*jshint strict:false */
/*jshint -W097 */
/*jshint esversion: 6 */
"use strict";

// JetKVM "HID RPC" v1 binary messages of the hidrpc datachannel (JetKVM internal/hidrpc), big-endian
const codeToHid = require('./keycodes.js').codeToHid;
const HID_MODIFIER_BITS = require('./keycodes.js').HID_MODIFIER_BITS;

const TYPE_HANDSHAKE = 0x01;
const TYPE_KEYBOARD_REPORT = 0x02;
const TYPE_POINTER_REPORT = 0x03;
const TYPE_WHEEL_REPORT = 0x04;
const TYPE_TEXT = 0x0A;                     // Firmware 0.5.12 and later
const TYPE_KEYBOARD_MACRO_STATE = 0x34;
const VERSION = 0x01;
const KEY_SLOTS = 6;
const HID_ERROR_ROLLOVER = 0x01;
const ABS_MAX = 32767;                      // Absolute pointer range of the device
const BUTTON_BITS = { left: 1, right: 2, middle: 4, back: 8, forward: 16 }; // Browser MouseEvent.buttons bits
const TEXT_PASTE = 1, TEXT_FIRST = 2, TEXT_LAST = 4;

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

// [01][version], the device echoes it back
function handshake() { return Buffer.from([TYPE_HANDSHAKE, VERSION]); }

// [02][modifier][k1..k6], no auto-release for this message type
function keyboardReport(modifier, keys) {
    const b = Buffer.alloc(2 + KEY_SLOTS);
    b[0] = TYPE_KEYBOARD_REPORT;
    b[1] = modifier & 0xff;
    for (let i = 0; i < KEY_SLOTS && i < keys.length; i++) b[2 + i] = keys[i] & 0xff;
    return b;
}

// [03][i32 x][i32 y][buttons], x and y in [0,1]
function pointerReport(x, y, buttons) {
    const b = Buffer.alloc(10);
    b[0] = TYPE_POINTER_REPORT;
    b.writeInt32BE(Math.round(clamp(Number(x) || 0, 0, 1) * ABS_MAX), 1);
    b.writeInt32BE(Math.round(clamp(Number(y) || 0, 0, 1) * ABS_MAX), 5);
    b[9] = buttons & 0x1f;
    return b;
}

// [04][i8 wheelY][i8 wheelX], positive Y = scroll up, positive X = right
function wheelReport(dx, dy) {
    const b = Buffer.alloc(3);
    b[0] = TYPE_WHEEL_REPORT;
    b.writeInt8(clamp(Math.round(dy) || 0, -127, 127), 1);
    b.writeInt8(clamp(Math.round(dx) || 0, -127, 127), 2);
    return b;
}

// [0A][flags][run][u16 delayMs][utf8 text]
function typeText(text, { flags = 0, run = 0, delayMs = 20 } = {}) {
    const t = Buffer.from(String(text), 'utf8');
    const b = Buffer.alloc(5 + t.length);
    b[0] = TYPE_TEXT;
    b[1] = flags & 0xff;
    b[2] = run & 0xff;
    b.writeUInt16BE(clamp(delayMs | 0, 0, 0xffff), 3);
    t.copy(b, 5);
    return b;
}

// Held W3C codes to a boot keyboard report. Keys keep press order, more than 6 give the ErrorRollOver report like the device does.
function CreateKeyboardState() {
    const obj = {};
    obj.modifier = 0;
    obj.keys = [];          // HID usages, press order
    obj.codes = new Set();  // Held W3C codes

    // Returns true if the report changed
    obj.set = function (code, down) {
        const hid = codeToHid(code);
        if (hid === null) return false;
        if (down === obj.codes.has(code)) return false;
        if (down) obj.codes.add(code); else obj.codes.delete(code);
        const bit = HID_MODIFIER_BITS[code];
        if (bit) {
            if (down) obj.modifier |= bit; else obj.modifier &= ~bit;
        } else if (down) {
            obj.keys.push(hid);
        } else {
            const i = obj.keys.indexOf(hid);
            if (i >= 0) obj.keys.splice(i, 1);
        }
        return true;
    };

    obj.clear = function () { obj.modifier = 0; obj.keys = []; obj.codes.clear(); };

    obj.report = function () { return keyboardReport(obj.modifier, (obj.keys.length > KEY_SLOTS) ? new Array(KEY_SLOTS).fill(HID_ERROR_ROLLOVER) : obj.keys.slice()); };

    return obj;
}

// Button names to a bitmask
function buttonMask(held) {
    let m = 0;
    for (const b of held) m |= BUTTON_BITS[b] || 0;
    return m;
}

module.exports.TYPE_KEYBOARD_MACRO_STATE = TYPE_KEYBOARD_MACRO_STATE;
module.exports.TEXT_PASTE = TEXT_PASTE;
module.exports.TEXT_FIRST = TEXT_FIRST;
module.exports.TEXT_LAST = TEXT_LAST;
module.exports.handshake = handshake;
module.exports.pointerReport = pointerReport;
module.exports.wheelReport = wheelReport;
module.exports.typeText = typeText;
module.exports.buttonMask = buttonMask;
module.exports.CreateKeyboardState = CreateKeyboardState;
