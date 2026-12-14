/**
* @description MeshCentral IP-KVM character to keystroke mapping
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

// MNG_KVM_KEY_UNICODE carries a character, an IP-KVM can only press USB keys: the keystroke { code, shift, altGr } that types
// the character with the US layout on the target, null for other characters (the caller uses typeText or drops them).
const US_LAYOUT = require('./layouts/us.js');

// ch is a one-character string or a code point
function charToKeystroke(ch) {
    if (typeof ch === 'number') {
        if (!Number.isInteger(ch) || ch < 0 || ch > 0x10FFFF) return null;
        ch = String.fromCodePoint(ch);
    }
    if (typeof ch !== 'string' || ch.length === 0) return null;
    return Object.prototype.hasOwnProperty.call(US_LAYOUT, ch) ? US_LAYOUT[ch] : null;
}

module.exports.charToKeystroke = charToKeystroke;
