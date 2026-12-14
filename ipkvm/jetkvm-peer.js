/**
* @description MeshCentral IP-KVM JetKVM WebRTC peer connection setup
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

// werift RTCPeerConnection set up like the JetKVM web UI: one recvonly H.264 video transceiver and the reliable ordered datachannels
// "rpc" (JSON-RPC) and "hidrpc" (binary HID). The offer must not contain "H265" anywhere, the device then picks H.265. werift only
// puts the codecs of codecs.video in the SDP and creates no audio m-line without an audio transceiver.
const H264_FEEDBACK = [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }, { type: 'ccm', parameter: 'fir' }]; // PLI / FIR give an IDR

// werift is an optional module, loaded on the first JetKVM session
var weriftModule = null;
function loadWerift() {
    if (weriftModule == null) {
        try { weriftModule = require('werift'); }
        catch (e) { throw Object.assign(new Error('werift module missing'), { code: 'WERIFT_MISSING', kvmCode: 'weriftmissing', cause: e }); }
    }
    return weriftModule;
}

// High@5.0 as the device encoder emits and a baseline fallback, packetization-mode=1 for FU-A / STAP-A
function h264Codecs(werift) {
    return [
        new werift.RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90000, payloadType: 102, rtcpFeedback: H264_FEEDBACK, parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640032' }),
        new werift.RTCRtpCodecParameters({ mimeType: 'video/H264', clockRate: 90000, payloadType: 103, rtcpFeedback: H264_FEEDBACK, parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f' })
    ];
}

// Returns { pc, video, rpc, hid }
function createPeer(opts) {
    opts = opts || {};
    const werift = loadWerift();
    const pc = new werift.RTCPeerConnection({
        codecs: { video: h264Codecs(werift), audio: [] },
        iceServers: Array.isArray(opts.iceServers) ? opts.iceServers : [], // JetKVM needs no STUN / TURN on the LAN, host candidates are enough
        iceUseDefaultStunServer: false, // Else werift uses stun.l.google.com when there is no STUN server: a request to an outside server, stalls on isolated networks
        bundlePolicy: 'max-bundle'
    });
    const video = pc.addTransceiver('video', { direction: 'recvonly' });
    const rpc = pc.createDataChannel('rpc', { ordered: true });
    const hid = pc.createDataChannel('hidrpc', { ordered: true });
    return { pc, video, rpc, hid };
}

// Signaling offer / answer: base64(JSON { type, sdp })
function encodeSd(desc) { return Buffer.from(JSON.stringify({ type: desc.type, sdp: desc.sdp }), 'utf8').toString('base64'); }

function decodeSd(b64) {
    const o = JSON.parse(Buffer.from(String(b64), 'base64').toString('utf8'));
    if (!o || typeof o.sdp !== 'string') throw new Error('bad session description from JetKVM');
    return { type: o.type || 'answer', sdp: o.sdp };
}

module.exports.loadWerift = loadWerift;
module.exports.createPeer = createPeer;
module.exports.encodeSd = encodeSd;
module.exports.decodeSd = decodeSd;
