/**
* @description MeshCentral IP-KVM remote desktop protocol helpers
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

// Server to viewer desktop commands: u16 command, u16 size (header included), big-endian
const MNG_KVM_SCREEN = 7;
const MNG_KVM_MESSAGE = 17;
const MNG_JUMBO = 27;
const MNG_KVM_VIDEO = 91;
const JUMBO_THRESHOLD = 65500;  // Larger commands are wrapped in MNG_JUMBO, as the agent does
const MAX_JUMBO = 0xFFFFFF;     // The viewer reads the jumbo size as 24 bits

// MNG_KVM_VIDEO: u8 codec (1 = H.264 Annex-B), u8 flags, u16 reserved, u32 timestamp in ms since the stream start, one access unit
const VIDEO_CODEC_H264 = 1;
const VIDEO_FLAG_KEY = 1;
const VIDEO_FLAG_RESET = 2;

function command(cmd, payload) {
    const size = 4 + payload.length;
    if (size > JUMBO_THRESHOLD) {
        if (size > MAX_JUMBO) throw new Error('command too large for jumbo: ' + size);
        const b = Buffer.alloc(12);
        b.writeUInt16BE(MNG_JUMBO, 0); b.writeUInt16BE(8, 2);
        b.writeUInt32BE(size, 4);
        b.writeUInt16BE(cmd, 8); b.writeUInt16BE(0, 10);
        return Buffer.concat([b, payload]);
    }
    const h = Buffer.alloc(4);
    h.writeUInt16BE(cmd, 0); h.writeUInt16BE(size, 2);
    return Buffer.concat([h, payload]);
}

function encodeScreen(width, height) {
    const p = Buffer.alloc(4);
    p.writeUInt16BE(width, 0); p.writeUInt16BE(height, 2);
    return command(MNG_KVM_SCREEN, p);
}

// Message shown to the user
function encodeMessage(text) { return command(MNG_KVM_MESSAGE, Buffer.from(String(text), 'utf8')); }

function encodeVideo(au, key, reset, ts) {
    const p = Buffer.alloc(8);
    p[0] = VIDEO_CODEC_H264;
    p[1] = (key ? VIDEO_FLAG_KEY : 0) | (reset ? VIDEO_FLAG_RESET : 0);
    p.writeUInt16BE(0, 2);
    p.writeUInt32BE((ts >>> 0), 4);
    return command(MNG_KVM_VIDEO, Buffer.concat([p, au]));
}

// Copy of an encoded video command (plain or jumbo) with extra flags set
function withVideoFlags(cmd, flags) {
    const c = Buffer.from(cmd);
    c[(c.readUInt16BE(0) === MNG_JUMBO) ? 13 : 5] |= flags;
    return c;
}

// Split an Annex-B buffer into NAL units, without start codes
function splitNals(au) {
    const out = [];
    let i = 0, start = -1;
    const n = au.length;
    while (i + 2 < n) {
        if ((au[i] === 0) && (au[i + 1] === 0) && (au[i + 2] === 1)) {
            if (start >= 0) { let end = i; if ((end > start) && (au[end - 1] === 0)) end--; out.push(au.subarray(start, end)); }
            i += 3; start = i;
        } else { i++; }
    }
    if ((start >= 0) && (start < n)) out.push(au.subarray(start, n));
    return out;
}

// H.264 parameter set cache: remembers the last SPS and PPS and prepends them to a keyframe without them
function CreateH264ParamCache() {
    const obj = { sps: null, pps: null };
    const START = Buffer.from([0, 0, 0, 1]);
    obj.process = function (au, key) {
        let hasSps = false, hasPps = false;
        for (const nal of splitNals(au)) {
            const t = nal[0] & 0x1F;
            if (t === 7) { obj.sps = Buffer.from(nal); hasSps = true; }
            else if (t === 8) { obj.pps = Buffer.from(nal); hasPps = true; }
        }
        if (!key || (hasSps && hasPps) || (obj.sps == null) || (obj.pps == null)) return au;
        const parts = [];
        if (!hasSps) parts.push(START, obj.sps);
        if (!hasPps) parts.push(START, obj.pps);
        parts.push(au);
        return Buffer.concat(parts);
    };
    obj.reset = function () { obj.sps = obj.pps = null; };
    return obj;
}

module.exports.VIDEO_FLAG_RESET = VIDEO_FLAG_RESET;
module.exports.encodeScreen = encodeScreen;
module.exports.encodeMessage = encodeMessage;
module.exports.encodeVideo = encodeVideo;
module.exports.withVideoFlags = withVideoFlags;
module.exports.CreateH264ParamCache = CreateH264ParamCache;
