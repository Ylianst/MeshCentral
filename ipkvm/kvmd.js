/**
* @description MeshCentral IP-KVM driver for kvmd devices (PiKVM, BliKVM, GL.iNet Comet)
* @author github.com/DocterDum
* @license Apache-2.0
* @version v0.0.1
*/

/*jslint node: true */
/*jshint node: true */
/*jshint strict:false */
/*jshint -W097 */
/*jshint esversion: 8 */
"use strict";

// Sockets: control (/api/ws?stream=0) for HID input and state events, always open while connected. While video is wanted,
// keeper (/api/ws?stream=1), kvmd only runs its streamer while such a client exists, and media (/api/media/ws) for H.264 frames.
// Options: host, port (443), user ('admin'), password, agent (pinning agent from tls.js, required).
const WebSocket = require('ws');
const https = require('https');
const driver = require('./driver.js');
const checkPinning = require('./tls.js').checkPinning;

const PING_MS = 1000;           // Media heartbeat, same as the GL.iNet web UI
const CONTROL_PING_MS = 10000;
const MAX_MISSED_PONGS = 5;
const NO_FRAME_WARN_MS = 5000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const MERGE_MAX_DEPTH = 16;     // kvmd state events are a few levels deep
const BUTTON_NAMES = { left: 'left', right: 'right', middle: 'middle', back: 'up', forward: 'down' }; // kvmd mouse button names

// kvmd request, it answers JSON { ok, result }. Answer size and request time are limited (deviceRequest).
function request(base, method, path, { token, form, text, query, timeoutMs = 10000, raw = false } = {}) {
    let p = path;
    if (query) p += '?' + new URLSearchParams(query).toString();
    const headers = { 'User-Agent': 'MeshCentral' };
    let payload = null;
    if (form) {
        payload = Buffer.from(new URLSearchParams(form).toString());
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (text != null) {
        payload = Buffer.from(String(text), 'utf8');
        headers['Content-Type'] = 'text/plain; charset=utf-8';
    }
    if (payload) headers['Content-Length'] = payload.length;
    if (token) headers['Token'] = token;
    return driver.deviceRequest(https, Object.assign({ host: base.host, port: base.port, method, path: p, headers }, base.tls), payload, { timeoutMs, raw, label: method + ' ' + path });
}

// Status patch, with the reason when the device certificate no longer matches the pinned one
function certStatus(patch, err) { return (err && (err.kvmCode === 'certchanged')) ? Object.assign({}, patch, { message: err.message, code: 'certchanged' }) : patch; }

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
function closedError() { return new Error('KVM driver closed'); }

// Deep merge of kvmd state events, which may carry partial state. Prototype keys are skipped and deep nesting is dropped.
function merge(target, src, depth) {
    if (src === null || typeof src !== 'object' || Array.isArray(src)) return src;
    if ((depth || 0) >= MERGE_MAX_DEPTH) return null;
    const out = (target && typeof target === 'object' && !Array.isArray(target)) ? target : {};
    for (const k of Object.keys(src)) {
        if ((k === '__proto__') || (k === 'constructor') || (k === 'prototype')) continue;
        out[k] = merge(Object.prototype.hasOwnProperty.call(out, k) ? out[k] : undefined, src[k], (depth || 0) + 1);
    }
    return out;
}

// Video setting value from the device: number, boolean or short string, else null
function settingValue(v) { return ((typeof v === 'number') && Number.isFinite(v)) || (typeof v === 'boolean') ? v : ((typeof v === 'string') ? v.substring(0, 64) : null); }

// Object from the device, {} for anything else
function deviceObject(v) { return ((v != null) && (typeof v === 'object') && !Array.isArray(v)) ? v : {}; }

module.exports.CreateKvmdDriver = function (options) {
    const obj = driver.CreateKvmDriver(Object.assign({ port: 443, user: 'admin' }, options));
    if (!obj.options.host) throw new Error('host is required');
    checkPinning(obj.options.agent);
    obj.base = { host: obj.options.host, port: obj.options.port, tls: { rejectUnauthorized: false, agent: obj.options.agent } }; // Every request and websocket goes thru the pinning agent
    obj.token = null;
    obj.closed = true;
    obj.wantVideo = false;
    obj.state = {};                     // Merged kvmd state: { streamer, hid, atx }
    obj.held = new Set();               // Held key codes
    obj.heldButtons = new Set();
    obj.control = null;
    obj.keeper = null;
    obj.media = null;
    obj.timers = {};
    obj.backoff = { control: BACKOFF_MIN_MS, media: BACKOFF_MIN_MS };
    obj.lastFrameAt = 0;

    Object.defineProperty(obj, 'capabilities', { get: function () { return { video: ['h264'], power: !!(obj.state.atx && obj.state.atx.enabled), typeText: true, relativeMouse: false, virtualMedia: true }; } });

    obj.connect = async function () {
        obj.closed = false;
        await obj.login();
        await obj.refreshState();
        if (obj.closed) throw closedError();
        await openControl();
    };

    obj.close = async function () {
        obj.closed = true;
        obj.wantVideo = false;
        for (const t of Object.values(obj.timers)) { clearTimeout(t); clearInterval(t); }
        obj.timers = {};
        for (const ws of [obj.control, obj.keeper, obj.media]) { if (ws) { ws.removeAllListeners(); ws.on('error', () => { }); ws.terminate(); } }
        obj.control = obj.keeper = obj.media = null;
        if (obj.token) {
            try { await request(obj.base, 'POST', '/api/auth/logout', { token: obj.token, timeoutMs: 3000 }); } catch (e) { }
            obj.token = null;
        }
        obj.setStatus({ connected: false });
    };

    obj.login = async function () {
        if (obj.closed) throw closedError();
        let r;
        try { r = await request(obj.base, 'POST', '/api/auth/login', { form: { user: obj.options.user, passwd: obj.options.password || '', expire: '0' } }); }
        catch (err) {
            // A TLS server that does not answer the login with HTTP (timeout, reset, invalid HTTP) is not a kvmd device
            if (err.answered && !obj.closed) throw Object.assign(new Error('KVM login failed, not a kvmd device (' + err.message + ')'), { kvmCode: 'notkvmd', cause: err });
            throw err;
        }
        const res = ((r.status === 200) && r.body && r.body.ok && r.body.result) || {};
        if (obj.closed) {
            // Closed while logging in: don't keep a session open on the device
            if (typeof res.token === 'string') request(obj.base, 'POST', '/api/auth/logout', { token: res.token, timeoutMs: 3000 }).catch(() => { });
            throw closedError();
        }
        if (r.status === 429) throw Object.assign(new Error('KVM login rate-limited'), { kvmCode: 'ratelimited' });
        if (r.status !== 200 || !r.body || !r.body.ok) {
            const kvmdBody = (r.body != null) && (typeof r.body === 'object') && (typeof r.body.ok === 'boolean');
            const kvmCode = ((r.status === 401) || (r.status === 403)) ? 'loginfailed' : (((kvmdBody === false) || (r.status === 404)) ? 'notkvmd' : 'error');
            throw Object.assign(new Error('KVM login failed (HTTP ' + r.status + ')'), { kvmCode });
        }
        if (res.two_step_required) {
            obj.setStatus({ message: 'Two-step login is enabled on the KVM; disable it for this integration', code: 'twostep' });
            throw Object.assign(new Error('KVM two-step login enabled'), { kvmCode: 'twostep' });
        }
        if ((typeof res.token !== 'string') || !/^[\x21-\x7E]{1,512}$/.test(res.token)) throw Object.assign(new Error('KVM login returned no token'), { kvmCode: 'notkvmd' });
        obj.token = res.token;
    };

    // Request an /api path, logging in again once on 401
    async function api(method, path, opts) {
        let r = await request(obj.base, method, path, Object.assign({ token: obj.token }, opts));
        if (r.status === 401 && !obj.closed) {
            await obj.login();
            r = await request(obj.base, method, path, Object.assign({ token: obj.token }, opts));
        }
        if (r.status !== 200 || !r.body || r.body.ok === false) throw new Error(method + ' ' + path + ' failed (HTTP ' + r.status + ')');
        return r.body.result;
    }

    obj.refreshState = async function () {
        const [streamer, hid, atx] = await Promise.all([api('GET', '/api/streamer'), api('GET', '/api/hid'), api('GET', '/api/atx').catch(() => null)]);
        if (obj.closed) return;
        obj.state.streamer = streamer; obj.state.hid = hid; obj.state.atx = atx;
        applyState();
    };

    function applyState() {
        const s = obj.state;
        const src = s.streamer && s.streamer.streamer && s.streamer.streamer.source;
        let signal = false, width = null, height = null;
        if (src) {
            const rr = src.real_resolution;
            signal = !!src.online && typeof rr === 'string' && /^\d{1,5}x\d{1,5}$/.test(rr);
            if (signal) { [width, height] = rr.split('x').map(Number); }
            else if (src.resolution && src.online && rr !== 'no_signal') { width = src.resolution.width; height = src.resolution.height; signal = true; }
            if (signal && (!driver.isScreenSize(width) || !driver.isScreenSize(height))) { signal = false; width = height = null; }
        }
        const hid = s.hid || {};
        const hidOnline = (typeof hid.connected === 'boolean') ? hid.connected : !!((hid.keyboard && hid.keyboard.online) || (hid.mouse && hid.mouse.online));
        const atx = s.atx;
        const power = (atx && atx.enabled && atx.leds) ? !!atx.leds.power : null;
        obj.setStatus({ signal, width, height, hidOnline, power });
    }

    obj.newWs = function (path, query, maxPayload) {
        const q = new URLSearchParams(Object.assign({ auth_token: obj.token }, query)).toString();
        return new WebSocket('wss://' + obj.base.host + ':' + obj.base.port + path + '?' + q, Object.assign({ perMessageDeflate: false, handshakeTimeout: 10000, maxPayload: maxPayload || driver.MAX_MESSAGE_BYTES, headers: { 'User-Agent': 'MeshCentral' } }, obj.base.tls));
    };

    function openControl() {
        if (obj.closed) return Promise.reject(closedError());
        return new Promise((resolve, reject) => {
            const ws = obj.newWs('/api/ws', { stream: '0' });
            obj.control = ws;
            let opened = false;
            ws.on('open', () => {
                opened = true;
                obj.backoff.control = BACKOFF_MIN_MS;
                obj.setStatus({ connected: true, message: null });
                clearInterval(obj.timers.controlPing);
                obj.timers.controlPing = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from([0])); }, CONTROL_PING_MS);
                resolve();
            });
            ws.on('message', (data, isBinary) => {
                if (isBinary) return; // [255] pongs
                try {
                    let msg; try { msg = JSON.parse(data.toString('utf8')); } catch (e) { return; }
                    if (!msg || (typeof msg !== 'object') || (typeof msg.event_type !== 'string')) return;
                    if (['streamer', 'hid', 'atx'].includes(msg.event_type)) {
                        obj.state[msg.event_type] = merge(obj.state[msg.event_type], msg.event);
                        applyState();
                    }
                } catch (e) { obj.emitError(e); } // Device data never throws out of the socket handler
            });
            ws.on('unexpected-response', (req, res) => {
                const err = new Error('control socket HTTP ' + res.statusCode);
                err.status = res.statusCode;
                onControlLost(ws, err);
                if (!opened) reject(err);
            });
            ws.on('error', (err) => { if (!opened) { onControlLost(ws, err); reject(err); } else obj.emitError(err); });
            ws.on('close', () => { onControlLost(ws, new Error('control socket closed')); if (!opened) reject(new Error('control socket closed')); });
        });
    }

    // The control socket is gone. Only the current socket counts, so a socket reports its loss once.
    function onControlLost(ws, err) {
        if ((ws == null) || (ws !== obj.control)) return;
        clearInterval(obj.timers.controlPing);
        delete obj.timers.controlPing;
        ws.removeAllListeners(); ws.on('error', () => { }); ws.terminate();
        obj.control = null;
        obj.held.clear(); obj.heldButtons.clear(); // kvmd releases HID on socket close
        if (obj.closed) return;
        obj.setStatus(certStatus({ connected: false }, err));
        obj.emitError(err);
        scheduleControlRetry(err);
    }

    // Single control reconnect loop: one timer, replaced when scheduled again
    function scheduleControlRetry(err) {
        if (obj.closed) return;
        clearTimeout(obj.timers.controlRetry);
        const delay = obj.backoff.control;
        obj.backoff.control = Math.min(delay * 2, BACKOFF_MAX_MS);
        obj.timers.controlRetry = setTimeout(async () => {
            delete obj.timers.controlRetry;
            if (obj.closed || obj.control) return;
            try {
                if (err && (err.status === 401)) await obj.login();
                await obj.refreshState();
                if (obj.closed || obj.control) return;
                await openControl();
                if (obj.wantVideo && !obj.media) obj.openMedia();
            } catch (e) {
                // A failed control socket already rescheduled thru onControlLost, login and state errors did not
                if (!obj.closed && !obj.control && (obj.timers.controlRetry == null)) { obj.setStatus(certStatus({}, e)); obj.emitError(e); scheduleControlRetry(e); }
            }
        }, delay);
    }

    obj.startVideo = async function () {
        if (obj.wantVideo) return;
        obj.wantVideo = true;
        obj.openMedia();
    };

    obj.stopVideo = async function () {
        obj.wantVideo = false;
        clearInterval(obj.timers.mediaPing); clearTimeout(obj.timers.mediaRetry); clearInterval(obj.timers.noFrame);
        for (const k of ['media', 'keeper']) {
            const ws = obj[k];
            if (ws) { ws.removeAllListeners(); ws.on('error', () => { }); ws.close(); obj[k] = null; }
        }
    };

    obj.requestKeyframe = function () {
        if (obj.media && obj.media.readyState === WebSocket.OPEN) obj.media.send(Buffer.from([1]));
    };

    obj.openMedia = function () {
        if (obj.closed || !obj.wantVideo || obj.media) return;
        clearTimeout(obj.timers.mediaRetry); delete obj.timers.mediaRetry;
        // Keeper first, so the streamer runs when media subscribes
        if (!obj.keeper) {
            const k = obj.newWs('/api/ws', { stream: '1' });
            obj.keeper = k;
            k.on('message', () => { });
            k.on('error', () => { });
            k.on('unexpected-response', () => { k.removeAllListeners(); k.on('error', () => { }); k.terminate(); if (obj.keeper === k) { obj.keeper = null; obj.onMediaLost(obj.media, new Error('keeper socket refused')); } });
            k.on('close', () => { if (obj.keeper === k) { obj.keeper = null; obj.onMediaLost(obj.media, new Error('keeper socket closed')); } });
        }
        const ws = obj.newWs('/api/media/ws', {}, driver.MAX_VIDEO_FRAME_BYTES + 1024);
        obj.media = ws;
        let missed = 0;
        ws.on('open', () => {
            obj.backoff.media = BACKOFF_MIN_MS;
            obj.emit('videostart'); // New stream, frames of an earlier media socket are stale
            clearInterval(obj.timers.mediaPing); clearInterval(obj.timers.noFrame);
            obj.timers.mediaPing = setInterval(() => {
                if (++missed >= MAX_MISSED_PONGS) { ws.terminate(); return; }
                if (ws.readyState === WebSocket.OPEN) ws.send(Buffer.from([0]));
            }, PING_MS);
            obj.lastFrameAt = Date.now();
            obj.timers.noFrame = setInterval(() => {
                if (obj.status.signal && Date.now() - obj.lastFrameAt > NO_FRAME_WARN_MS) {
                    obj.setStatus({ message: 'No video frames from KVM (is GL "adaptive"/gl_webrtc mode enabled?)', code: 'novideo' });
                }
            }, NO_FRAME_WARN_MS);
        });
        ws.on('message', (data, isBinary) => {
            try { onMediaMessage(ws, data, isBinary, () => { missed = 0; }); } catch (e) { obj.emitError(e); } // Device data never throws out of the socket handler
        });
        ws.on('unexpected-response', (req, res) => { obj.onMediaLost(ws, new Error('media socket HTTP ' + res.statusCode)); });
        ws.on('error', (err) => obj.emitError(err));
        ws.on('close', () => obj.onMediaLost(ws, new Error('media socket closed')));
    };

    function onMediaMessage(ws, data, isBinary, alive) {
        if (!isBinary) {
            let msg; try { msg = JSON.parse(data.toString('utf8')); } catch (e) { return; }
            if (msg && (typeof msg === 'object') && msg.event_type === 'media') {
                if (!deviceObject(deviceObject(msg.event).video).h264) { obj.emitError(new Error('KVM offers no H.264 stream')); return; }
                ws.send(JSON.stringify({ event_type: 'start', event: { type: 'video', format: 'h264' } }));
                ws.send(Buffer.from([1])); // Ask for a keyframe so the first frame is decodable
            }
            return;
        }
        const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data);
        if (buf.length === 0) return;
        if (buf[0] === 0xFF) { alive(); return; }
        if (buf[0] === 0x01 && buf.length > 2) {
            alive();
            obj.lastFrameAt = Date.now();
            if (obj.status.code === 'novideo') obj.setStatus({ message: null });
            obj.emit('video', { data: buf.subarray(2), key: buf[1] === 1, ts: obj.lastFrameAt });
        }
    }

    // The media socket (or its keeper) is gone. Stale sockets are ignored, so there is one retry timer at most.
    obj.onMediaLost = function (ws, err) {
        if (ws !== obj.media) return;
        clearInterval(obj.timers.mediaPing); clearInterval(obj.timers.noFrame);
        if (ws) { ws.removeAllListeners(); ws.on('error', () => { }); ws.terminate(); obj.media = null; }
        if (obj.closed || !obj.wantVideo) return;
        obj.emitError(err);
        clearTimeout(obj.timers.mediaRetry);
        const delay = obj.backoff.media;
        obj.backoff.media = Math.min(delay * 2, BACKOFF_MAX_MS);
        obj.timers.mediaRetry = setTimeout(() => obj.openMedia(), delay);
    };

    // HID input, binary messages on the control socket
    function sendHid(buf) {
        if (obj.control && obj.control.readyState === WebSocket.OPEN) { obj.control.send(buf); return true; }
        return false;
    }

    obj.sendKey = function (code, down) {
        if (typeof code !== 'string' || !/^[A-Za-z0-9]{1,32}$/.test(code)) return;
        if (sendHid(Buffer.concat([Buffer.from([1, down ? 1 : 0]), Buffer.from(code, 'ascii')]))) {
            if (down) obj.held.add(code); else obj.held.delete(code);
        }
    };

    obj.sendMouseMove = function (x, y) {
        const b = Buffer.alloc(5);
        b[0] = 3;
        b.writeInt16BE(Math.round(clamp(x, 0, 1) * 65535) - 32768, 1);
        b.writeInt16BE(Math.round(clamp(y, 0, 1) * 65535) - 32768, 3);
        sendHid(b);
    };

    obj.sendMouseButton = function (button, down) {
        const name = BUTTON_NAMES[button];
        if (!name) return;
        if (sendHid(Buffer.concat([Buffer.from([2, down ? 1 : 0]), Buffer.from(name, 'ascii')]))) {
            if (down) obj.heldButtons.add(button); else obj.heldButtons.delete(button);
        }
    };

    obj.sendWheel = function (dx, dy) {
        const b = Buffer.alloc(4);
        b[0] = 5; b[1] = 0;
        b.writeInt8(clamp(Math.round(dx), -127, 127), 2);
        b.writeInt8(clamp(Math.round(dy), -127, 127), 3);
        sendHid(b);
    };

    obj.releaseAll = function () {
        for (const c of [...obj.held]) obj.sendKey(c, false);
        for (const b of [...obj.heldButtons]) obj.sendMouseButton(b, false);
    };

    // Long timeout: kvmd cancels the paste if the HTTP request disconnects
    obj.typeText = async function (text) {
        await api('POST', '/api/hid/print', { text, query: { limit: '0' }, timeoutMs: 120000 });
    };

    obj.powerAction = async function (action) {
        if (!driver.POWER_ACTIONS.includes(action)) throw new Error('bad power action: ' + action);
        if (!obj.capabilities.power) throw new Error('ATX power control not available on this KVM');
        if (action === 'reset') await api('POST', '/api/atx/power', { query: { action: 'reset_hard' } });
        else await api('POST', '/api/atx/power', { query: { action } });
    };

    // Encoder settings (GET /api/streamer, POST /api/streamer/set_params), limits from the device. Settings are device-wide.
    // Returns { params, schema: [{ key, label, type: 'number'|'select'|'bool', min, max, step, unit, options }] }.
    obj.getVideoSettings = async function () {
        const s = deviceObject(await api('GET', '/api/streamer'));
        obj.state.streamer = s;
        const p = deviceObject(s.params), lim = deviceObject(s.limits), feat = deviceObject(s.features);
        const range = (k, dmin, dmax) => ({ min: (lim[k] && Number.isFinite(lim[k].min)) ? lim[k].min : dmin, max: (lim[k] && Number.isFinite(lim[k].max)) ? lim[k].max : dmax });
        const schema = [];
        if ('h264_bitrate' in p) {
            const r = range('h264_bitrate', 100, 20000);
            r.min = Math.max(r.min, 100); // The device reports min 0, which would starve the encoder
            schema.push(Object.assign({ key: 'h264_bitrate', label: 'Bitrate', type: 'number', step: 100, unit: 'kbps' }, r));
        }
        if ('desired_fps' in p) schema.push(Object.assign({ key: 'desired_fps', label: 'Frame rate', type: 'number', step: 1, unit: 'fps, 0 = unlimited' }, range('desired_fps', 1, 60)));
        if ('h264_gop' in p) {
            const r = range('h264_gop', 1, 240);
            r.min = Math.max(r.min, 1); // The device reports min 0, which has no documented meaning
            schema.push(Object.assign({ key: 'h264_gop', label: 'Keyframe interval', type: 'number', step: 1, unit: 'frames' }, r));
        }
        if (('venc_mode' in p) && (feat.venc_mode !== false)) schema.push({ key: 'venc_mode', label: 'Encoder mode', type: 'select', options: [{ value: 'smart', label: 'Smart' }, { value: 'normal', label: 'Normal' }] });
        if (('zero_delay' in p) && (feat.zero_delay !== false)) schema.push({ key: 'zero_delay', label: 'Zero delay', type: 'bool' });
        const params = {};
        for (const e of schema) params[e.key] = settingValue(p[e.key]);
        return { params, schema };
    };

    // Apply the keys of the schema, values are validated and clamped
    obj.setVideoSettings = async function (params) {
        const { schema } = await obj.getVideoSettings();
        const query = {};
        for (const e of schema) {
            if (!params || !(e.key in params)) continue;
            const v = params[e.key];
            if (e.type === 'number') {
                const n = Number(v);
                if (!Number.isFinite(n)) continue;
                query[e.key] = String(clamp(Math.round(n), e.min, e.max));
            } else if (e.type === 'select') {
                if (e.options.some((o) => o.value === v)) query[e.key] = v;
            } else if (e.type === 'bool') {
                query[e.key] = v ? 'true' : 'false';
            }
        }
        if (Object.keys(query).length === 0) return obj.getVideoSettings();
        await api('POST', '/api/streamer/set_params', { query });
        setTimeout(() => obj.requestKeyframe(), 500); // The encoder restarts, a keyframe gets viewers back quickly
        return obj.getVideoSettings();
    };

    return obj;
};
