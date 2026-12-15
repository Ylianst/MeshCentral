/**
* @description MeshCentral IP-KVM remote desktop input translator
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

// MeshCentral desktop input (MNG_KVM_KEY, MNG_KVM_KEY_UNICODE, MNG_KVM_MOUSE, MNG_CTRLALTDEL) to driver calls. Mouse positions
// are in the pixel space of the last MNG_KVM_SCREEN sent to the viewer (setScreenSize).
const vkToCode = require('./vk.js').vkToCode;
const GENERIC_MODIFIERS = require('./vk.js').GENERIC_MODIFIERS;
const charToKeystroke = require('./unicode.js').charToKeystroke;
const isModifier = require('./keycodes.js').isModifier;

// MNG_KVM_MOUSE button byte, Windows MOUSEEVENTF_* flags
const MOUSE_FLAGS = { LEFT_DOWN: 0x02, LEFT_UP: 0x04, RIGHT_DOWN: 0x08, RIGHT_UP: 0x10, MIDDLE_DOWN: 0x20, MIDDLE_UP: 0x40, DOUBLE_CLICK: 0x88 };
const BUTTON_BITS = [
    [MOUSE_FLAGS.LEFT_DOWN, 'left', true], [MOUSE_FLAGS.LEFT_UP, 'left', false],
    [MOUSE_FLAGS.RIGHT_DOWN, 'right', true], [MOUSE_FLAGS.RIGHT_UP, 'right', false],
    [MOUSE_FLAGS.MIDDLE_DOWN, 'middle', true], [MOUSE_FLAGS.MIDDLE_UP, 'middle', false]
];
const WHEEL_PER_NOTCH = 360;    // The viewer sends wheelDelta * 3 or -detail * 120
const TYPE_QUEUE_MAX = 4096;    // Unicode characters waiting for typeText, more are dropped

function clamp01(v) { return (v < 0) ? 0 : ((v > 1) ? 1 : v); }

// options: { strictExtended } Windows semantics for non-extended navigation keys (vk.js)
module.exports.CreateMeshInputTranslator = function (driver, options) {
    if (!driver) throw new Error('driver required');
    const obj = {};
    obj.driver = driver;
    obj.strictExtended = !!(options && options.strictExtended);
    obj.screenWidth = 0;
    obj.screenHeight = 0;
    obj.heldKeys = new Set();       // W3C codes pressed and not released, in order
    obj.heldButtons = new Set();
    obj.capsLock = false;           // Best guess of the target's CapsLock state
    var wheelAcc = 0;
    var typeQueue = Promise.resolve(); // typeText calls run one at a time, in order
    var typePending = 0;
    var lastX = null, lastY = null;

    obj.setScreenSize = function (width, height) {
        obj.screenWidth = Math.max(0, Math.floor(width) || 0);
        obj.screenHeight = Math.max(0, Math.floor(height) || 0);
    };

    // MNG_KVM_KEY action byte: 0 down, 1 up, 3 extended up, 4 extended down
    obj.handleKeyAction = function (action, vk) { return obj.handleKey(vk, (action === 1) || (action === 3), (action === 3) || (action === 4)); };

    // Returns true if the key was mapped
    obj.handleKey = function (vk, up, extended) {
        vk = vk & 0xFF;
        if (up) {
            // A generic 16/17/18 key up releases either side: the viewer sends them on every screen change to release modifiers,
            // a right-hand modifier pressed with an extended or left / right VK would stay stuck otherwise.
            const generic = GENERIC_MODIFIERS[vk];
            if (generic && !extended) {
                for (const c of generic) keyUp(c);
                return true;
            }
            const code = vkToCode(vk, extended, { strictExtended: obj.strictExtended });
            if (!code) return false;
            keyUp(code);
            return true;
        }
        const code = vkToCode(vk, extended, { strictExtended: obj.strictExtended });
        if (!code) return false;
        if ((code === 'CapsLock') && !obj.heldKeys.has(code)) obj.capsLock = !obj.capsLock;
        obj.heldKeys.add(code); // Auto-repeat downs are forwarded
        obj.driver.sendKey(code, true);
        return true;
    };

    // MNG_KVM_KEY_UNICODE: the key is tapped on the down event, the up event is ignored, as the Linux agent does. Only Shift and AltGr
    // are adjusted, held Control / Meta / AltLeft stay (macOS Cmd+C arrives as Meta down and unicode 'c'). Characters without a
    // keystroke go to the driver's typeText when it has one. Returns true if typed.
    obj.handleUnicode = function (charCode, up) {
        if (up) return true;
        const ch = (typeof charCode === 'string') ? charCode : String.fromCharCode(charCode & 0xFFFF);
        const recipe = charToKeystroke(ch);
        if (!recipe) {
            const caps = obj.driver.capabilities;
            if (caps && caps.typeText) {
                // One request at a time, concurrent requests (kvmd: one HTTP POST each) could type out of order
                if (typePending >= TYPE_QUEUE_MAX) return false;
                typePending++;
                const drv = obj.driver;
                typeQueue = typeQueue.then(function () { return drv.typeText(ch); }).catch(function () { }).then(function () { typePending--; });
                return true;
            }
            return false;
        }

        // CapsLock inverts Shift for characters that have case
        let needShift = !!recipe.shift;
        if (obj.capsLock && (ch.toLowerCase() !== ch.toUpperCase())) needShift = !needShift;
        const needAltGr = !!recipe.altGr;
        const heldShifts = ['ShiftLeft', 'ShiftRight'].filter((c) => obj.heldKeys.has(c));
        const altGrHeld = obj.heldKeys.has('AltRight');
        const release = [];     // Held modifiers lifted for the keystroke
        const press = [];       // Modifiers added for the keystroke
        if (needShift) { if (heldShifts.length === 0) press.push('ShiftLeft'); }
        else { for (const c of heldShifts) release.push(c); }
        if (needAltGr) { if (!altGrHeld) press.push('AltRight'); }
        else if (altGrHeld) { release.push('AltRight'); }

        for (const c of release) obj.driver.sendKey(c, false);
        for (const c of press) obj.driver.sendKey(c, true);
        obj.driver.sendKey(recipe.code, true);
        obj.driver.sendKey(recipe.code, false);
        for (let i = press.length - 1; i >= 0; i--) obj.driver.sendKey(press[i], false);
        for (let i = release.length - 1; i >= 0; i--) obj.driver.sendKey(release[i], true);
        return true;
    };

    // MNG_KVM_MOUSE: every message has an absolute position, buttons are events. Move, then buttons, then the wheel.
    obj.handleMouse = function (buttonFlags, x, y, wheel) {
        buttonFlags = buttonFlags & 0xFF;
        if (buttonFlags === MOUSE_FLAGS.DOUBLE_CLICK) return; // The two down / up pairs are sent anyway

        if ((obj.screenWidth > 0) && (obj.screenHeight > 0)) {
            // The last pixel maps to 1.0
            const nx = clamp01((obj.screenWidth > 1) ? (x / (obj.screenWidth - 1)) : 0);
            const ny = clamp01((obj.screenHeight > 1) ? (y / (obj.screenHeight - 1)) : 0);
            if ((nx !== lastX) || (ny !== lastY)) {
                lastX = nx;
                lastY = ny;
                obj.driver.sendMouseMove(nx, ny);
            }
        }

        // The Windows agent ORs the byte into its flags, so it is a bit field
        for (const b of BUTTON_BITS) {
            if ((buttonFlags & b[0]) === 0) continue;
            const button = b[1], down = b[2];
            if (down) {
                if (obj.heldButtons.has(button)) continue;
                obj.heldButtons.add(button);
                obj.driver.sendMouseButton(button, true);
            } else {
                if (!obj.heldButtons.has(button)) continue;
                obj.heldButtons.delete(button);
                obj.driver.sendMouseButton(button, false);
            }
        }

        if (wheel) handleWheel(wheel);
    };

    function handleWheel(raw) {
        // The viewer encodes negative deltas as one's complement, -360 arrives as -361
        let delta = (raw < 0) ? (raw + 1) : raw;
        if (delta === 0) return;
        if ((wheelAcc !== 0) && ((wheelAcc > 0) !== (delta > 0))) wheelAcc = 0; // Direction changed
        wheelAcc += delta;
        const notches = Math.trunc(wheelAcc / WHEEL_PER_NOTCH);
        if (notches !== 0) {
            wheelAcc -= notches * WHEEL_PER_NOTCH;
            obj.driver.sendWheel(0, notches);
        }
    }

    // MNG_CTRLALTDEL: the real chord over HID, modifiers the user holds are not pressed or released again
    obj.ctrlAltDel = function () {
        const pressed = ['ControlLeft', 'AltLeft', 'Delete'].filter((c) => !obj.heldKeys.has(c));
        for (const c of pressed) obj.driver.sendKey(c, true);
        for (let i = pressed.length - 1; i >= 0; i--) obj.driver.sendKey(pressed[i], false);
    };

    // Release everything held (non-modifier keys first), then the driver's own releaseAll
    obj.releaseAll = function () {
        for (const b of Array.from(obj.heldButtons)) obj.driver.sendMouseButton(b, false);
        obj.heldButtons.clear();
        const keys = Array.from(obj.heldKeys).reverse();
        for (const c of keys) if (!isModifier(c)) obj.driver.sendKey(c, false);
        for (const c of keys) if (isModifier(c)) obj.driver.sendKey(c, false);
        obj.heldKeys.clear();
        wheelAcc = 0;
        if (typeof obj.driver.releaseAll === 'function') obj.driver.releaseAll();
    };

    function keyUp(code) {
        if (!obj.heldKeys.has(code)) return;
        obj.heldKeys.delete(code);
        obj.driver.sendKey(code, false);
    }

    return obj;
};

