/**
* @description MeshCentral IP-KVM JetKVM RTP H.264 depacketizer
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

// RTP H.264 (RFC 6184, packetization-mode=1) to Annex-B access units: single NAL units, STAP-A and FU-A, other types are dropped.
// The marker bit or a timestamp change ends an access unit. Any sequence gap or broken FU-A drops the access unit, calls onLoss()
// (the driver then asks for a keyframe) and nothing is emitted until the next IDR, also at the start. A keyframe without SPS / PPS
// gets the last ones seen prepended.
const START_CODE = Buffer.from([0, 0, 0, 1]);
const NAL_IDR = 5;
const NAL_SPS = 7;
const NAL_PPS = 8;
const NAL_AUD = 9;
const NAL_STAP_A = 24;
const NAL_FU_A = 28;

// Limits for one access unit, over them it is dropped like a lost one
const MAX_AU_BYTES = require('./driver.js').MAX_VIDEO_FRAME_BYTES;
const MAX_AU_NALS = 1024;
const MAX_AU_PACKETS = 16384;   // FU-A fragments included

module.exports.CreateH264Depayloader = function (opts) {
    const obj = {};
    obj.onLoss = (opts && opts.onLoss) || null;
    obj.sps = null;
    obj.pps = null;

    // Drop the pending access unit and wait for the next IDR, the SPS / PPS cache is kept
    obj.reset = function () {
        obj.nals = [];          // NAL units (without start codes) of the pending access unit
        obj.bytes = 0;          // Size of the pending access unit, FU-A in progress included
        obj.packets = 0;
        obj.ts = null;          // RTP timestamp of the pending access unit
        obj.fu = null;          // Buffer[] of the FU-A being reassembled (header first)
        obj.lastSeq = null;
        obj.corrupt = false;    // The pending access unit lost data
        obj.waitKeyframe = true;
    };
    obj.reset();

    // Feed one RTP packet { payload, marker, sequenceNumber, timestamp }, returns the complete access units [{ data, key, timestamp }]
    obj.push = function (pkt) {
        const out = [];
        const seq = pkt.sequenceNumber & 0xffff;
        if (obj.lastSeq !== null) {
            const expected = (obj.lastSeq + 1) & 0xffff;
            if (seq !== expected) {
                const behind = (expected - seq) & 0xffff;
                if (behind > 0 && behind < 0x8000) return out; // Older or duplicate packet (late retransmission)
                loss('sequence gap ' + obj.lastSeq + ' -> ' + seq);
            }
        }
        obj.lastSeq = seq;
        if (obj.ts !== null && pkt.timestamp !== obj.ts && (obj.nals.length || obj.fu || obj.bytes)) { flush(out); } // Previous access unit ended without a marker
        obj.ts = pkt.timestamp;
        parse(pkt.payload);
        if (pkt.marker) flush(out);
        return out;
    };

    function loss(reason) {
        obj.corrupt = true;
        obj.fu = null;
        obj.waitKeyframe = true;
        if (obj.onLoss) obj.onLoss(reason);
    }

    function parse(p) {
        if (!p || p.length < 1) return;
        if (obj.corrupt && (obj.nals.length === 0) && (obj.bytes > 0)) return; // Dropped as too large, until the access unit ends
        obj.bytes += p.length;
        if ((obj.bytes > MAX_AU_BYTES) || (obj.nals.length >= MAX_AU_NALS) || (++obj.packets > MAX_AU_PACKETS)) {
            // Too large: drop it and the rest of this access unit (flush resets), wait for an IDR
            obj.nals = [];
            obj.bytes = 1;
            if (!obj.corrupt) loss('access unit too large'); else obj.fu = null;
            return;
        }
        const type = p[0] & 0x1f;
        if (type >= 1 && type <= 23) {
            if (obj.fu) loss('FU-A interrupted');
            obj.nals.push(p);
        } else if (type === NAL_STAP_A) {
            if (obj.fu) loss('FU-A interrupted');
            let o = 1;
            while (o + 2 <= p.length) {
                const size = p.readUInt16BE(o);
                o += 2;
                if (size === 0 || o + size > p.length) { loss('bad STAP-A'); return; }
                obj.nals.push(p.subarray(o, o + size));
                o += size;
            }
        } else if (type === NAL_FU_A) {
            if (p.length < 2) return;
            const fuh = p[1];
            const start = (fuh & 0x80) !== 0;
            const end = (fuh & 0x40) !== 0;
            if (start) {
                if (obj.fu) loss('FU-A restarted');
                obj.fu = [Buffer.from([(p[0] & 0xe0) | (fuh & 0x1f)]), p.subarray(2)];
            } else {
                if (!obj.fu) {
                    if (!obj.corrupt) loss('FU-A without start'); // Reported once per broken access unit
                    return;
                }
                obj.fu.push(p.subarray(2));
            }
            if (end && obj.fu) {
                obj.nals.push(Buffer.concat(obj.fu));
                obj.fu = null;
            }
        }
    }

    function flush(out) {
        if (obj.fu) { loss('FU-A incomplete at end of access unit'); }
        const nals = obj.nals;
        const corrupt = obj.corrupt;
        const ts = obj.ts;
        obj.nals = [];
        obj.bytes = 0;
        obj.packets = 0;
        obj.corrupt = false;
        obj.ts = null;
        if (!nals.length) return;

        let hasIdr = false, hasSps = false, hasPps = false;
        for (const n of nals) {
            const t = n[0] & 0x1f;
            if (t === NAL_IDR) hasIdr = true;
            else if (t === NAL_SPS) { hasSps = true; obj.sps = Buffer.from(n); }
            else if (t === NAL_PPS) { hasPps = true; obj.pps = Buffer.from(n); }
        }
        if (corrupt) { if (hasIdr) { obj.waitKeyframe = true; } return; } // A partial P-frame or damaged IDR can't be decoded
        if (obj.waitKeyframe && !hasIdr) return;

        const parts = [];
        if (hasIdr && (!hasSps || !hasPps)) {
            // Keyframe without parameter sets: AUD, SPS, PPS, then the rest
            const sps = hasSps ? nals.find((n) => (n[0] & 0x1f) === NAL_SPS) : obj.sps;
            const pps = hasPps ? nals.find((n) => (n[0] & 0x1f) === NAL_PPS) : obj.pps;
            for (const n of nals) if ((n[0] & 0x1f) === NAL_AUD) parts.push(START_CODE, n);
            if (sps) parts.push(START_CODE, sps);
            if (pps) parts.push(START_CODE, pps);
            for (const n of nals) {
                const t = n[0] & 0x1f;
                if (t !== NAL_AUD && t !== NAL_SPS && t !== NAL_PPS) parts.push(START_CODE, n);
            }
        } else {
            for (const n of nals) parts.push(START_CODE, n);
        }
        if (hasIdr) obj.waitKeyframe = false;
        out.push({ data: Buffer.concat(parts), key: hasIdr, timestamp: ts });
    }

    return obj;
};
