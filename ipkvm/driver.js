/**
* @description MeshCentral IP-KVM driver base and device helpers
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

// Drivers use W3C KeyboardEvent.code key names, mouse positions in [0,1], wheel notches (positive = up) and emit
// 'status', 'video' ({ data: H.264 Annex-B access unit, key, ts }), 'videostart' and non-fatal 'error' events.
const MOUSE_BUTTONS = ['left', 'right', 'middle', 'back', 'forward'];
const POWER_ACTIONS = ['on', 'off', 'off_hard', 'reset'];
const STATUS_CODES = ['connecting', 'unreachable', 'refused', 'loginfailed', 'ratelimited', 'twostep', 'enablehttps', 'takenover', 'weriftmissing', 'notjetkvm', 'notkvmd', 'novideo', 'certchanged', 'notsetup', 'error'];

// Text of each status code, for users that don't get the device's own error text (addresses, device answers)
const STATUS_TEXT = {
    connecting: 'Connecting', unreachable: 'Not reachable', refused: 'Not reachable, connection refused', loginfailed: 'Login failed',
    ratelimited: 'Too many login attempts, try again later', twostep: 'Two-step login is enabled on the KVM', enablehttps: 'Enable HTTPS on the JetKVM, it only answers plain HTTP',
    takenover: 'Session taken over by another JetKVM client', weriftmissing: 'JetKVM support is not installed on the server', notjetkvm: 'This device is not a JetKVM',
    notkvmd: 'This device is not a GL.iNet Comet, PiKVM or BliKVM', novideo: 'No video frames from the KVM', certchanged: 'Device certificate changed, connection refused',
    notsetup: 'JetKVM is not set up yet', error: 'Device error'
};

// Limits for data from devices
const MAX_SCREEN_SIZE = 16384;                  // Largest accepted width / height
const MAX_VIDEO_FRAME_BYTES = 8 * 1024 * 1024;  // Larger access units are dropped (the viewer reads jumbo sizes as 24 bits)
const MAX_RESPONSE_BYTES = 1024 * 1024;         // HTTP answers from devices
const MAX_MESSAGE_BYTES = 1024 * 1024;          // Websocket control / signaling messages from devices

// Status code of a failure: err.kvmCode when the driver set one, else from the network error
function errorStatusCode(err) {
    if (err == null) return 'error';
    if (STATUS_CODES.indexOf(err.kvmCode) >= 0) return err.kvmCode;
    if (err.code === 'ECONNREFUSED') return 'refused';
    if (['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'ENOTFOUND', 'EAI_AGAIN'].indexOf(err.code) >= 0) return 'unreachable';
    return 'error';
}

function statusText(code) { return (typeof code == 'string') && Object.prototype.hasOwnProperty.call(STATUS_TEXT, code) ? STATUS_TEXT[code] : STATUS_TEXT.error; }
function isScreenSize(v) { return (typeof v == 'number') && Number.isInteger(v) && (v >= 1) && (v <= MAX_SCREEN_SIZE); }
function deviceText(v, max) { return (typeof v == 'string') ? v.substring(0, max || 200) : ''; }
function tlsEstablished(s) { return (typeof s.getPeerFinished === 'function') && (s.getPeerFinished() != null); } // The pinning agent hands sockets over after the handshake

// HTTP(S) request to a device, resolves { status, headers, body }. body is parsed JSON for a JSON answer, else text (a Buffer with opts.raw).
// The answer is limited to opts.maxBytes and the request to opts.timeoutMs. Errors after the TLS handshake, and answers that are not HTTP, get err.answered.
function deviceRequest(mod, options, payload, opts) {
    opts = opts || {};
    const timeoutMs = opts.timeoutMs || 10000, maxBytes = opts.maxBytes || MAX_RESPONSE_BYTES, label = opts.label || (options.method + ' ' + options.path);
    return new Promise((resolve, reject) => {
        let done = false, secure = false, req = null;
        const finish = (err, r) => {
            if (done) return;
            done = true;
            clearTimeout(deadline);
            if (err == null) { resolve(r); return; }
            if ((err.kvmCode == null) && (secure || /^HPE_/.test(err.code || ''))) err.answered = true;
            reject(err);
        };
        const fail = (err) => { finish(err); if (req) req.destroy(); };
        const deadline = setTimeout(() => fail(Object.assign(new Error('HTTP timeout: ' + label), { code: 'ETIMEDOUT' })), timeoutMs);
        try {
            req = mod.request(options, (res) => {
                const chunks = [];
                let size = 0;
                const tooLarge = () => fail(Object.assign(new Error('HTTP answer too large: ' + label), { code: 'ETOOLARGE' }));
                if (parseInt(res.headers['content-length'], 10) > maxBytes) { tooLarge(); return; }
                res.on('data', (c) => { if (done) return; size += c.length; if (size > maxBytes) { tooLarge(); return; } chunks.push(c); });
                res.on('error', (err) => fail(err));
                res.on('close', () => { if (!res.complete) fail(Object.assign(new Error('HTTP answer incomplete: ' + label), { code: 'ECONNRESET' })); });
                res.on('end', () => {
                    if (done) return;
                    const buf = Buffer.concat(chunks);
                    if (opts.raw) { finish(null, { status: res.statusCode, headers: res.headers, body: buf }); return; }
                    const text = buf.toString('utf8');
                    let body = text;
                    if (/\bjson\b/i.test(res.headers['content-type'] || '')) { try { body = JSON.parse(text); } catch (e) { body = text; } }
                    finish(null, { status: res.statusCode, headers: res.headers, body: body });
                });
            });
        } catch (err) { finish(err); return; }
        req.on('socket', (s) => { if (tlsEstablished(s)) secure = true; else s.once('secureConnect', () => { secure = true; }); });
        req.on('error', (err) => finish(err));
        if (payload) req.write(payload);
        req.end();
    });
}

// Common part of the drivers: options, status and events
module.exports.CreateKvmDriver = function (options) {
    const obj = new (require('events').EventEmitter)();
    obj.options = Object.assign({}, options);
    obj.status = { connected: false, signal: false, width: null, height: null, hidOnline: false, power: null, message: null, code: null };

    // Non-fatal error, without crashing when nobody listens
    obj.emitError = function (err) { if (obj.listenerCount('error') > 0) obj.emit('error', err); };

    // Merge a partial status, emit 'status' only when something changed. A message without a code is an 'error', a bad screen size is null.
    obj.setStatus = function (patch) {
        if (('message' in patch) && !('code' in patch)) { patch = Object.assign({}, patch, { code: (patch.message == null) ? null : 'error' }); }
        if ((('width' in patch) && (patch.width != null) && !isScreenSize(patch.width)) || (('height' in patch) && (patch.height != null) && !isScreenSize(patch.height))) {
            patch = Object.assign({}, patch, { width: null, height: null, signal: false });
        }
        let changed = false;
        for (const k of Object.keys(patch)) {
            if (obj.status[k] !== patch[k]) { obj.status[k] = patch[k]; changed = true; }
        }
        if (changed) obj.emit('status', Object.assign({}, obj.status));
    };

    return obj;
};

module.exports.MOUSE_BUTTONS = MOUSE_BUTTONS;
module.exports.POWER_ACTIONS = POWER_ACTIONS;
module.exports.MAX_VIDEO_FRAME_BYTES = MAX_VIDEO_FRAME_BYTES;
module.exports.MAX_MESSAGE_BYTES = MAX_MESSAGE_BYTES;
module.exports.errorStatusCode = errorStatusCode;
module.exports.statusText = statusText;
module.exports.isScreenSize = isScreenSize;
module.exports.deviceText = deviceText;
module.exports.deviceRequest = deviceRequest;
