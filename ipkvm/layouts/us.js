/**
* @description MeshCentral IP-KVM US keyboard layout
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

// US (ANSI, QWERTY) layout: character to { code, shift, altGr }, code is the W3C KeyboardEvent.code tapped with Shift / AltGr held as given
const chars = {};

function add(ch, code, shift, altGr) { chars[ch] = Object.freeze({ code: code, shift: !!shift, altGr: !!altGr }); }

for (let i = 0; i < 26; i++) {
    const lower = String.fromCharCode(0x61 + i);
    const code = 'Key' + lower.toUpperCase();
    add(lower, code, false);
    add(lower.toUpperCase(), code, true);
}
for (let i = 0; i < 10; i++) { add(String(i), 'Digit' + i, false); add(')!@#$%^&*('[i], 'Digit' + i, true); }

// [unshifted, shifted, code]
const PUNCTUATION = [
    ['-', '_', 'Minus'], ['=', '+', 'Equal'], ['[', '{', 'BracketLeft'], [']', '}', 'BracketRight'], ['\\', '|', 'Backslash'], [';', ':', 'Semicolon'],
    ['\'', '"', 'Quote'], ['`', '~', 'Backquote'], [',', '<', 'Comma'], ['.', '>', 'Period'], ['/', '?', 'Slash']
];
for (const p of PUNCTUATION) { add(p[0], p[2], false); add(p[1], p[2], true); }

add(' ', 'Space', false);
add('\n', 'Enter', false);
add('\r', 'Enter', false);
add('\t', 'Tab', false);
add('\b', 'Backspace', false);
add('\x1b', 'Escape', false);

module.exports = Object.freeze(chars);
