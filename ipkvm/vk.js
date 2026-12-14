/**
* @description MeshCentral IP-KVM Windows virtual key to W3C key code mapping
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

// MNG_KVM_KEY carries the browser keyCode (with the viewer's Firefox fixes), not a real VK. The extended flag is only set for
// Windows agents, so non-extended navigation keys are the navigation keys unless strictExtended asks for the Windows numpad meaning.
// Left / right modifiers arrive as the generic 16/17/18 except for Windows agents, AltGr from a Windows browser is VK 225.

// VKs whose code does not depend on the extended flag
const VK_TABLE = {
    0x08: 'Backspace', 0x09: 'Tab', 0x0C: 'Numpad5', 0x10: 'ShiftLeft', 0x13: 'Pause', 0x14: 'CapsLock', 0x1B: 'Escape',
    0x1C: 'Convert', 0x1D: 'NonConvert', 0x20: 'Space', 0x2C: 'PrintScreen', 0x5B: 'MetaLeft', 0x5C: 'MetaRight', 0x5D: 'ContextMenu',
    0x6A: 'NumpadMultiply', 0x6B: 'NumpadAdd', 0x6C: 'NumpadComma', 0x6D: 'NumpadSubtract', 0x6E: 'NumpadDecimal', 0x6F: 'NumpadDivide',
    0x90: 'NumLock', 0x91: 'ScrollLock', 0xA0: 'ShiftLeft', 0xA1: 'ShiftRight', 0xA2: 'ControlLeft', 0xA3: 'ControlRight', 0xA4: 'AltLeft', 0xA5: 'AltRight',
    0xAD: 'AudioVolumeMute', 0xAE: 'AudioVolumeDown', 0xAF: 'AudioVolumeUp',
    0xB5: 'AudioVolumeMute', 0xB6: 'AudioVolumeDown', 0xB7: 'AudioVolumeUp', // Firefox key codes
    0xBA: 'Semicolon', 0xBB: 'Equal', 0xBC: 'Comma', 0xBD: 'Minus', 0xBE: 'Period', 0xBF: 'Slash', 0xC0: 'Backquote',
    0xDB: 'BracketLeft', 0xDC: 'Backslash', 0xDD: 'BracketRight', 0xDE: 'Quote',
    0xE0: 'MetaLeft',       // Firefox key code for Meta (macOS)
    0xE1: 'AltRight',       // AltGr from the viewer on Windows browsers
    0xE2: 'IntlBackslash'
};

// VKs that change with the extended flag: [non-extended, extended]
const VK_EXTENDED = { 0x0D: ['Enter', 'NumpadEnter'], 0x11: ['ControlLeft', 'ControlRight'], 0x12: ['AltLeft', 'AltRight'] };

// Navigation cluster: [navigation key, numpad key with NumLock off]
const VK_NAV = {
    0x21: ['PageUp', 'Numpad9'], 0x22: ['PageDown', 'Numpad3'], 0x23: ['End', 'Numpad1'], 0x24: ['Home', 'Numpad7'], 0x25: ['ArrowLeft', 'Numpad4'],
    0x26: ['ArrowUp', 'Numpad8'], 0x27: ['ArrowRight', 'Numpad6'], 0x28: ['ArrowDown', 'Numpad2'], 0x2D: ['Insert', 'Numpad0'], 0x2E: ['Delete', 'NumpadDecimal']
};

// Generic modifier VKs and the codes they may stand for
const GENERIC_MODIFIERS = { 0x10: ['ShiftLeft', 'ShiftRight'], 0x11: ['ControlLeft', 'ControlRight'], 0x12: ['AltLeft', 'AltRight'] };

// W3C code of a VK (0-255) and extended flag, null if unmapped. options: { strictExtended }
function vkToCode(vk, extended, options) {
    vk = vk & 0xFF;
    if (vk >= 0x30 && vk <= 0x39) return 'Digit' + (vk - 0x30);
    if (vk >= 0x41 && vk <= 0x5A) return 'Key' + String.fromCharCode(vk);
    if (vk >= 0x60 && vk <= 0x69) return 'Numpad' + (vk - 0x60);
    if (vk >= 0x70 && vk <= 0x87) return 'F' + (vk - 0x6F);
    const ext = VK_EXTENDED[vk];
    if (ext) return ext[extended ? 1 : 0];
    const nav = VK_NAV[vk];
    if (nav) return (!extended && options && options.strictExtended) ? nav[1] : nav[0];
    return VK_TABLE[vk] || null;
}

module.exports.vkToCode = vkToCode;
module.exports.GENERIC_MODIFIERS = GENERIC_MODIFIERS;
