/**
* @description MeshCentral IP-KVM driver for JetKVM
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

// One WebRTC peer connection carries everything: H.264 video, the "rpc" datachannel (JSON-RPC: state events, power) and the "hidrpc"
// datachannel (binary HID input), startVideo / stopVideo only gate the 'video' events. Signaling is a websocket to
// /webrtc/signaling/client. JetKVM allows one session, the last one wins: when another client takes over, the driver stops and
// does not reconnect until connect() or reclaim(). Needs the optional werift module, without it connect() fails and does not retry.
// Options: host, https (false), port (80 or 443), password (none in noPassword mode), agent (pinning agent from tls.js, required with
// https), iceServers ([], host candidates only).
const WebSocket = require('ws');
const http = require('http');
const https = require('https');
const driver = require('./driver.js');
const checkPinning = require('./tls.js').checkPinning;
const peer = require('./jetkvm-peer.js');
const hidrpc = require('./jetkvm-hidrpc.js');

const USER_AGENT = 'MeshCentral';
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const CONNECT_TIMEOUT_MS = 20000;
const RPC_TIMEOUT_MS = 5000;
const SIGNAL_PING_MS = 15000;           // Text "ping", the device answers "pong"
const PLI_MIN_INTERVAL_MS = 300;        // The device coalesces keyframe requests closer than this
const DC_POWER_CYCLE_MS = 5000;
const TEXT_CHUNK_CHARS = 512;           // Same as the JetKVM web UI
const TEXT_MAX_BYTES = 1 << 20;         // Device paste limit
const TEXT_DELAY_MS = 20;
const TAKEN_OVER_MSG = 'Session taken over by another JetKVM client';
const SIGNAL_SESSION_EXPIRED = 4003;    // Signaling close code: login replaced or idle timeout

// base = { host, port, https, agent }, resolves { status, headers, body }
function request(base, method, path, { json, cookie, timeoutMs = 10000 } = {}) {
    const headers = { 'User-Agent': USER_AGENT, 'Accept': 'application/json' };
    let payload = null;
    if (json !== undefined) {
        payload = Buffer.from(JSON.stringify(json), 'utf8');
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
    }
    if (cookie) headers['Cookie'] = cookie;
    const opts = { host: base.host, port: base.port, method, path, headers };
    if (base.https) { opts.rejectUnauthorized = false; if (base.agent) opts.agent = base.agent; }
    return driver.deviceRequest(base.https ? https : http, opts, payload, { timeoutMs, label: method + ' ' + path });
}

// Error text from a device message (string or { message }), never the raw object
function errorText(e) {
    if (typeof e === 'string') return e.substring(0, 200);
    if ((e != null) && (typeof e === 'object') && (typeof e.message === 'string')) return e.message.substring(0, 200);
    return 'unknown error';
}

function getSetCookie(headers, name) {
    const list = headers['set-cookie'] || [];
    for (const c of list) {
        const m = /^\s*([^=;]+)=([^;]*)/.exec(c);
        if (m && m[1] === name && /^[\x21-\x7E]{1,4096}$/.test(m[2])) return m[2];
    }
    return null;
}

// Reachability check that does not take the device's single session: GET /device/status (no login), resolves the answer
async function probe(options, timeoutMs = 5000) {
    const o = Object.assign({ https: false }, options);
    if (o.port == null) o.port = o.https ? 443 : 80;
    if (o.https) checkPinning(o.agent);
    let r;
    try { r = await request({ host: o.host, port: o.port, https: !!o.https, agent: o.agent }, 'GET', '/device/status', { timeoutMs }); }
    catch (err) {
        // The device answered the connection but not with HTTP (timeout, reset, invalid HTTP): not a JetKVM
        if (err.answered) throw Object.assign(new Error('not a JetKVM (' + err.message + ')'), { kvmCode: 'notjetkvm', cause: err });
        throw err;
    }
    if (r.status !== 200 || !r.body || typeof r.body !== 'object') throw Object.assign(new Error('not a JetKVM (HTTP ' + r.status + ' on /device/status)'), { kvmCode: 'notjetkvm' });
    return r.body;
}

// Compare dotted versions ("0.5.12-dev..." is 0.5.12)
function versionAtLeast(v, min) {
    const a = String(v || '').split(/[-+]/)[0].split('.').map(Number);
    const b = min.split('.').map(Number);
    for (let i = 0; i < b.length; i++) {
        const x = a[i] || 0;
        if (Number.isNaN(x)) return false;
        if (x !== b[i]) return x > b[i];
    }
    return true;
}

module.exports.CreateJetKvmDriver = function (options) {
    const o = Object.assign({ https: false }, options);
    if (o.port == null) o.port = o.https ? 443 : 80;
    const obj = driver.CreateKvmDriver(o);
    if (!obj.options.host) throw new Error('host is required');
    if (obj.options.https) checkPinning(obj.options.agent);
    obj.base = { host: obj.options.host, port: obj.options.port, https: !!obj.options.https, agent: obj.options.agent || null };
    obj.closed = true;
    obj.takenOver = false;
    obj.wantVideo = false;
    obj.gen = 0;                        // Session generation, stale callbacks compare against it
    obj.cookie = null;
    obj.sig = null;                     // Signaling websocket
    obj.pc = null;
    obj.rpcChannel = null;
    obj.hidChannel = null;
    obj.videoTransceiver = null;
    obj.abortOpen = null;
    obj.rpcId = 0;
    obj.pending = new Map();            // rpc id -> { resolve, reject, timer }
    obj.kbd = hidrpc.CreateKeyboardState();
    obj.buttons = new Set();
    obj.mouse = { x: 0.5, y: 0.5 };
    obj.depay = require('./jetkvm-h264depay.js').CreateH264Depayloader({ onLoss: () => obj.requestKeyframe() });
    obj.ssrc = null;
    obj.lastPli = 0;
    obj.version = null;
    obj.extension = null;               // getActiveExtension, null = not known yet
    obj.qualityFactor = null;           // getStreamQualityFactor, null = unknown
    obj.textRun = 0;
    obj.textWaiters = new Map();        // run -> { resolve, reject, timer, started }
    obj.timers = {};
    obj.backoff = BACKOFF_MIN_MS;

    Object.defineProperty(obj, 'capabilities', {
        get: function () {
            return {
                video: ['h264'],
                power: (obj.extension == null) ? null : (obj.extension === 'atx-power' || obj.extension === 'dc-power'),
                typeText: versionAtLeast(obj.version, '0.5.12'), // hidrpc TypeText
                relativeMouse: false,
                virtualMedia: false
            };
        }
    });

    obj.connect = async function () {
        obj.closed = false;
        obj.takenOver = false;
        clearTimeout(obj.timers.retry);
        teardown();
        if (obj.status.code === 'takenover') obj.setStatus({ message: null });
        // werift is optional, report it and don't retry
        try { peer.loadWerift(); } catch (e) {
            obj.closed = true;
            obj.setStatus({ connected: false, message: e.message, code: 'weriftmissing' });
            throw e;
        }
        const gen = obj.gen;
        try {
            await openSession();
        } catch (e) {
            onSessionLost(e, gen);
            throw e;
        }
    };

    // Take the session back after another JetKVM client took it over
    obj.reclaim = function () { return obj.connect(); };

    obj.close = async function () {
        obj.closed = true;
        obj.wantVideo = false;
        for (const t of Object.values(obj.timers)) { clearTimeout(t); clearInterval(t); }
        obj.timers = {};
        teardown();
        obj.setStatus({ connected: false });
    };

    // Close signaling and peer connection of the current generation and fail everything waiting on it
    function teardown() {
        obj.gen++;
        clearInterval(obj.timers.sigPing);
        if (obj.abortOpen) { const a = obj.abortOpen; obj.abortOpen = null; a(new Error('JetKVM connect superseded')); }
        const err = new Error('JetKVM session closed');
        for (const p of obj.pending.values()) { clearTimeout(p.timer); p.reject(err); }
        obj.pending.clear();
        for (const w of obj.textWaiters.values()) { clearTimeout(w.timer); w.reject(err); }
        obj.textWaiters.clear();
        if (obj.sig) { const s = obj.sig; s.removeAllListeners(); s.on('error', () => { }); try { s.terminate(); } catch (e) { } }
        if (obj.pc) { const pc = obj.pc; Promise.resolve().then(() => pc.close()).catch(() => { }); }
        obj.sig = obj.pc = obj.rpcChannel = obj.hidChannel = obj.videoTransceiver = null;
        obj.ssrc = null;
        obj.kbd.clear(); obj.buttons.clear(); // The device releases held input when a session ends
    }

    // POST /auth/login-local { password } sets the authToken cookie. Nothing to do in noPassword mode.
    async function login() {
        obj.cookie = null;
        const password = obj.options.password;
        if (password == null || password === '') return;
        const r = await request(obj.base, 'POST', '/auth/login-local', { json: { password: String(password) } });
        if (r.status === 200) {
            const tok = getSetCookie(r.headers, 'authToken');
            if (!tok) throw new Error('JetKVM login returned no authToken cookie');
            obj.cookie = 'authToken=' + tok;
            return;
        }
        if (r.status === 400) return; // Login is disabled in noPassword mode
        if (r.status === 401) { obj.setStatus({ message: 'JetKVM password rejected', code: 'loginfailed' }); throw Object.assign(new Error('JetKVM login failed: wrong password'), { status: 401, kvmCode: 'loginfailed' }); }
        if (r.status === 429) throw Object.assign(new Error('JetKVM login rate-limited'), { status: 429, kvmCode: 'ratelimited' });
        throw Object.assign(new Error('JetKVM login failed (HTTP ' + r.status + ')'), { status: r.status });
    }

    function openSession() {
        const gen = obj.gen;
        return new Promise((resolve, reject) => {
            let settled = false;
            const settle = () => { settled = true; clearTimeout(timer); if (obj.abortOpen === abort) obj.abortOpen = null; };
            const abort = (err) => { if (!settled) { settle(); reject(err); } }; // Teardown of this generation while still connecting
            const fail = (err) => {
                if (settled) { onSessionLost(err, gen); return; }
                settle(); reject(err);
            };
            const ok = () => { if (!settled) { settle(); resolve(); } };
            const timer = setTimeout(() => fail(new Error('JetKVM connect timeout')), CONNECT_TIMEOUT_MS);
            obj.abortOpen = abort;

            login().then(() => {
                if ((gen !== obj.gen) || obj.closed) return fail(new Error('superseded'));
                const url = (obj.base.https ? 'wss://' : 'ws://') + obj.base.host + ':' + obj.base.port + '/webrtc/signaling/client';
                const headers = { 'User-Agent': USER_AGENT };
                if (obj.cookie) headers.Cookie = obj.cookie;
                const wsOptions = { headers, perMessageDeflate: false, handshakeTimeout: 10000, maxPayload: driver.MAX_MESSAGE_BYTES, rejectUnauthorized: false };
                if (obj.base.https && obj.base.agent) wsOptions.agent = obj.base.agent;
                const ws = new WebSocket(url, wsOptions);
                obj.sig = ws;
                ws.on('open', () => {
                    obj.timers.sigPing = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('ping'); }, SIGNAL_PING_MS);
                });
                ws.on('message', (data, isBinary) => {
                    if (gen !== obj.gen || isBinary) return;
                    const text = data.toString('utf8');
                    if (text === 'pong') return;
                    let msg; try { msg = JSON.parse(text); } catch (e) { return; }
                    if ((msg == null) || (typeof msg !== 'object')) return;
                    try { onSignal(msg, gen, ok, fail); } catch (e) { fail(e); } // Device data never throws out of the socket handler
                });
                ws.on('unexpected-response', (req, res) => {
                    ws.removeAllListeners('close');
                    if (res.statusCode === 401) obj.setStatus({ message: obj.options.password ? 'JetKVM login expired' : 'JetKVM requires a password', code: 'loginfailed' });
                    fail(Object.assign(new Error('signaling HTTP ' + res.statusCode), { status: res.statusCode }));
                });
                ws.on('error', (err) => { if (!settled) fail(err); else obj.emitError(err); });
                ws.on('close', (code) => {
                    if (gen !== obj.gen) return;
                    if (code === SIGNAL_SESSION_EXPIRED) {
                        obj.setStatus({ message: 'JetKVM login expired (another login or idle timeout)', code: 'loginfailed' });
                        fail(Object.assign(new Error('JetKVM session expired'), { status: 401 }));
                    } else fail(new Error('signaling socket closed (' + code + ')'));
                });
            }).catch(fail);
        });
    }

    // The device sends device-metadata, we send an offer, it answers, candidates trickle as new-ice-candidate
    function onSignal(msg, gen, ok, fail) {
        if (msg.error) { fail(new Error('JetKVM signaling error: ' + errorText(msg.error))); return; }
        switch (msg.type) {
            case 'device-metadata':
                if (msg.data && (typeof msg.data.deviceVersion === 'string')) obj.version = msg.data.deviceVersion.substring(0, 64);
                startPeer(gen, ok, fail).catch(fail);
                break;
            case 'answer':
                if (!obj.pc) return;
                Promise.resolve().then(() => obj.pc.setRemoteDescription(peer.decodeSd(msg.data))).catch(fail);
                break;
            case 'new-ice-candidate':
                if (obj.pc && msg.data && (typeof msg.data === 'object') && (typeof msg.data.candidate === 'string')) {
                    Promise.resolve().then(() => obj.pc.addIceCandidate(msg.data)).catch((e) => obj.emitError(e));
                }
                break;
            default: break;
        }
    }

    async function startPeer(gen, ok, fail) {
        if (obj.pc) return; // device-metadata is sent once per socket
        const { pc, video, rpc, hid } = peer.createPeer({ iceServers: obj.options.iceServers });
        obj.pc = pc; obj.videoTransceiver = video; obj.rpcChannel = rpc; obj.hidChannel = hid;

        pc.connectionStateChange.subscribe((state) => {
            if (gen !== obj.gen) return;
            if (state === 'failed' || state === 'closed') fail(new Error('WebRTC connection ' + state));
        });

        // Device data never throws into werift
        video.onTrack.subscribe((track) => {
            if (track.ssrc) obj.ssrc = track.ssrc;
            track.onReceiveRtp.subscribe((rtp) => { if (gen === obj.gen) { try { onRtp(rtp); } catch (e) { obj.emitError(e); } } });
        });

        rpc.onMessage.subscribe((data) => { if (gen === obj.gen) { try { obj.onRpcMessage(data); } catch (e) { obj.emitError(e); } } });
        rpc.stateChanged.subscribe((state) => {
            if (gen !== obj.gen) return;
            if (state === 'open') {
                initialState(gen).then(() => {
                    if (gen !== obj.gen) return;
                    obj.backoff = BACKOFF_MIN_MS;
                    obj.setStatus({ connected: true, message: null });
                    if (obj.wantVideo) { obj.depay.reset(); obj.emit('videostart'); obj.requestKeyframe(); }
                    ok();
                }).catch(fail);
            } else if (state === 'closed') fail(new Error('rpc datachannel closed'));
        });

        hid.onMessage.subscribe((data) => { if (gen === obj.gen) { try { onHidMessage(data); } catch (e) { obj.emitError(e); } } });
        hid.stateChanged.subscribe((state) => { if (gen === obj.gen && state === 'open') sendHid(hidrpc.handshake()); });

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer); // werift resolves after gathering, the candidates are inline
        if (gen !== obj.gen) return;
        const desc = pc.localDescription;
        if (/H265/i.test(desc.sdp)) throw new Error('internal: offer mentions H265');
        obj.sig.send(JSON.stringify({ type: 'offer', data: { sd: peer.encodeSd(desc) } }));
    }

    async function initialState(gen) {
        const [video, ext, ver, quality] = await Promise.all([
            call('getVideoState').catch(() => null),
            call('getActiveExtension').catch(() => null),
            call('getLocalVersion').catch(() => null),
            call('getStreamQualityFactor').catch(() => null)
        ]);
        if (gen !== obj.gen) return;
        if (video) applyVideoState(video);
        if (ver && (typeof ver.appVersion === 'string')) obj.version = ver.appVersion.substring(0, 64);
        if ((typeof quality === 'number') && Number.isFinite(quality)) obj.qualityFactor = quality;
        await applyExtension(ext);
    }

    function onSessionLost(err, gen) {
        if (gen !== obj.gen) return;
        teardown();
        if (obj.closed || obj.takenOver) return;
        obj.setStatus((err && (err.kvmCode === 'certchanged')) ? { connected: false, message: err.message, code: 'certchanged' } : { connected: false });
        obj.emitError(err);
        clearTimeout(obj.timers.retry);
        const delay = obj.backoff;
        obj.backoff = Math.min(delay * 2, BACKOFF_MAX_MS);
        obj.timers.retry = setTimeout(() => {
            if (obj.closed || obj.takenOver) return;
            const g = obj.gen;
            openSession().catch((e) => onSessionLost(e, g));
        }, delay);
    }

    // Another client took the session, the device retires our input and closes our peer connection
    function onTakenOver() {
        obj.takenOver = true;
        clearTimeout(obj.timers.retry);
        teardown();
        obj.setStatus({ connected: false, message: TAKEN_OVER_MSG, code: 'takenover' });
    }

    // JSON-RPC call on the rpc datachannel
    function call(method, params, timeoutMs) {
        return new Promise((resolve, reject) => {
            const dc = obj.rpcChannel;
            if (!dc || dc.readyState !== 'open') { reject(new Error('JetKVM not connected')); return; }
            const id = ++obj.rpcId;
            const req = { jsonrpc: '2.0', id, method };
            if (params !== undefined) req.params = params;
            const timer = setTimeout(() => { obj.pending.delete(id); reject(new Error('JetKVM rpc timeout: ' + method)); }, timeoutMs || RPC_TIMEOUT_MS);
            obj.pending.set(id, { resolve, reject, timer });
            try { dc.send(JSON.stringify(req)); } catch (e) { clearTimeout(timer); obj.pending.delete(id); reject(e); }
        });
    }

    obj.onRpcMessage = function (data) {
        let msg; try { msg = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data)); } catch (e) { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.id != null && obj.pending.has(msg.id)) {
            const p = obj.pending.get(msg.id);
            obj.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error('JetKVM rpc error: ' + errorText(msg.error)));
            else p.resolve(msg.result);
            return;
        }
        if (!msg.method) return;
        const params = msg.params;
        switch (msg.method) {
            case 'otherSessionConnected': onTakenOver(); break;
            case 'videoInputState': if (params) applyVideoState(params); break;
            case 'usbState': obj.setStatus({ hidOnline: params === 'configured' }); break;
            case 'localVersion': if (params && (typeof params.appVersion === 'string')) obj.version = params.appVersion.substring(0, 64); break;
            case 'atxState': if (obj.extension === 'atx-power' && params) obj.setStatus({ power: !!params.power }); break;
            case 'dcState': if (obj.extension === 'dc-power' && params) obj.setStatus({ power: !!params.isOn }); break;
            case 'keyboardMacroState': if (params) onMacroState(!!params.state, (typeof params.run === 'number') ? (params.run | 0) : 0); break; // Only without a hidrpc handshake
            default: break;
        }
    };

    // getVideoState / videoInputState: { ready, error, width, height, fps }
    function applyVideoState(v) {
        if ((v == null) || (typeof v !== 'object')) return;
        const signal = !!v.ready && !v.error && v.width > 0 && v.height > 0; // setStatus drops bad sizes
        obj.setStatus({ signal, width: signal ? v.width : null, height: signal ? v.height : null });
    }

    async function applyExtension(ext) {
        if (typeof ext === 'string') obj.extension = driver.deviceText(ext, 32); // Unchanged (maybe still unknown) when the call failed
        let power = null;
        try {
            if (obj.extension === 'atx-power') power = !!(await call('getATXState')).power;
            else if (obj.extension === 'dc-power') power = !!(await call('getDCPowerState')).isOn;
        } catch (e) { power = null; }
        obj.setStatus({ power });
    }

    obj.startVideo = async function () {
        if (obj.wantVideo) return;
        obj.wantVideo = true;
        obj.depay.reset(); // The first emitted frame is an IDR
        obj.emit('videostart');
        obj.requestKeyframe();
    };

    obj.stopVideo = async function () { obj.wantVideo = false; };

    // RTCP PLI, the device encoder then sends an IDR
    obj.requestKeyframe = function () {
        const now = Date.now();
        if (now - obj.lastPli < PLI_MIN_INTERVAL_MS) return;
        if (!obj.videoTransceiver || !obj.ssrc) return;
        obj.lastPli = now;
        Promise.resolve().then(() => obj.videoTransceiver.receiver.sendRtcpPLI(obj.ssrc)).catch((e) => obj.emitError(e));
    };

    function onRtp(rtp) {
        const h = rtp.header;
        if (!obj.ssrc) obj.ssrc = h.ssrc;
        if (!obj.wantVideo) return;
        if (obj.depay.waitKeyframe && Date.now() - obj.lastPli >= 1000) obj.requestKeyframe(); // Waiting for an IDR, ask again at most once per second
        const frames = obj.depay.push({ payload: rtp.payload, marker: h.marker, sequenceNumber: h.sequenceNumber, timestamp: h.timestamp });
        for (const f of frames) { obj.emit('video', { data: f.data, key: f.key, ts: Date.now() }); }
    }

    function hidOpen() { return !!(obj.hidChannel && obj.hidChannel.readyState === 'open'); }

    function sendHid(buf) {
        if (!hidOpen()) return false;
        try { obj.hidChannel.send(buf); return true; } catch (e) { obj.emitError(e); return false; }
    }

    function onHidMessage(data) {
        if (!Buffer.isBuffer(data) || data.length < 1) return;
        if (data[0] === hidrpc.TYPE_KEYBOARD_MACRO_STATE && data.length >= 2) onMacroState(data[1] === 1, data[2] || 0); // [state][run]
    }

    obj.sendKey = function (code, down) {
        if (!hidOpen()) return;
        if (obj.kbd.set(code, !!down)) sendHid(obj.kbd.report());
    };

    obj.sendMouseMove = function (x, y) {
        obj.mouse = { x: Math.min(1, Math.max(0, Number(x) || 0)), y: Math.min(1, Math.max(0, Number(y) || 0)) };
        sendHid(hidrpc.pointerReport(obj.mouse.x, obj.mouse.y, hidrpc.buttonMask(obj.buttons)));
    };

    obj.sendMouseButton = function (button, down) {
        if (!driver.MOUSE_BUTTONS.includes(button) || !hidOpen()) return;
        if (down) obj.buttons.add(button); else obj.buttons.delete(button);
        sendHid(hidrpc.pointerReport(obj.mouse.x, obj.mouse.y, hidrpc.buttonMask(obj.buttons)));
    };

    obj.sendWheel = function (dx, dy) {
        if (!dx && !dy) return;
        sendHid(hidrpc.wheelReport(dx, dy));
    };

    obj.releaseAll = function () {
        const hadKeys = obj.kbd.codes.size > 0, hadButtons = obj.buttons.size > 0;
        obj.kbd.clear(); obj.buttons.clear();
        if (hadKeys) sendHid(obj.kbd.report());
        if (hadButtons) sendHid(hidrpc.pointerReport(obj.mouse.x, obj.mouse.y, 0));
    };

    // Type text with the device's own layout-aware typer in paste mode: chunks with FIRST / LAST flags and one run id,
    // done when the device reports the run finished. Needs firmware 0.5.12 or later.
    obj.typeText = async function (text) {
        if (!obj.capabilities.typeText) throw new Error('JetKVM firmware ' + (obj.version || '?') + ' has no type-text support (needs >= 0.5.12)');
        if (!hidOpen()) throw new Error('JetKVM not connected');
        const normalized = String(text).replace(/\r\n?/g, '\n').normalize('NFC');
        if (!normalized) return;
        if (Buffer.byteLength(normalized, 'utf8') > TEXT_MAX_BYTES) throw new Error('text larger than the 1 MiB paste limit');
        const pieces = [];
        let piece = '', count = 0;
        const segs = (typeof Intl !== 'undefined' && Intl.Segmenter) ? Array.from(new Intl.Segmenter().segment(normalized), (s) => s.segment) : Array.from(normalized);
        for (const seg of segs) {
            const n = Array.from(seg).length;
            if (piece && count + n > TEXT_CHUNK_CHARS) { pieces.push(piece); piece = ''; count = 0; }
            piece += seg; count += n;
        }
        if (piece) pieces.push(piece);

        obj.textRun = (obj.textRun % 255) + 1;
        const run = obj.textRun;
        const timeoutMs = 30000 + Array.from(normalized).length * TEXT_DELAY_MS * 4;
        const done = new Promise((resolve, reject) => {
            const timer = setTimeout(() => { obj.textWaiters.delete(run); reject(new Error('JetKVM type-text timeout')); }, timeoutMs);
            obj.textWaiters.set(run, { resolve, reject, timer, started: false });
        });
        for (let i = 0; i < pieces.length; i++) {
            let flags = hidrpc.TEXT_PASTE;
            if (i === 0) flags |= hidrpc.TEXT_FIRST;
            if (i === pieces.length - 1) flags |= hidrpc.TEXT_LAST;
            if (!sendHid(hidrpc.typeText(pieces[i], { flags, run, delayMs: TEXT_DELAY_MS }))) {
                const w = obj.textWaiters.get(run);
                if (w) { clearTimeout(w.timer); obj.textWaiters.delete(run); }
                throw new Error('JetKVM type-text send failed');
            }
        }
        return done;
    };

    function onMacroState(state, run) {
        const w = obj.textWaiters.get(run);
        if (!w) return;
        if (state) { w.started = true; return; }
        clearTimeout(w.timer);
        obj.textWaiters.delete(run);
        if (w.started) w.resolve(); else w.reject(new Error('JetKVM did not run the text'));
    }

    // ATX extension: setATXPowerAction power-short, power-long or reset. DC extension: setDCPowerState { enabled }. Only one is active.
    obj.powerAction = async function (action) {
        if (!driver.POWER_ACTIONS.includes(action)) throw new Error('bad power action: ' + action);
        if (!obj.capabilities.power) throw new Error('No ATX/DC power extension active on this JetKVM');
        if (obj.extension === 'atx-power') {
            // A short press toggles: refuse on / off while the power state is unknown, don't press "on" when on or "off" when off
            if ((action === 'on' || action === 'off') && (typeof obj.status.power !== 'boolean')) throw new Error('Power state unknown, ' + action + ' refused (the ATX power button toggles)');
            if (action === 'on' && obj.status.power === true) return;
            if (action === 'off' && obj.status.power === false) return;
            const map = { on: 'power-short', off: 'power-short', off_hard: 'power-long', reset: 'reset' };
            await call('setATXPowerAction', { action: map[action] }, 10000);
            return;
        }
        if (action === 'on') await call('setDCPowerState', { enabled: true });
        else if (action === 'off' || action === 'off_hard') await call('setDCPowerState', { enabled: false });
        else {
            await call('setDCPowerState', { enabled: false });
            await new Promise((r) => setTimeout(r, DC_POWER_CYCLE_MS));
            await call('setDCPowerState', { enabled: true });
        }
    };

    // The only stream setting besides the codec is the encoder quality factor (getStreamQualityFactor / setStreamQualityFactor,
    // stored on the device), read when the session opens. The JetKVM web UI offers High 1, Medium 0.5 and Low 0.1.
    obj.getVideoSettings = async function () {
        if (obj.qualityFactor == null) return { params: {}, schema: [] };
        const options = [{ value: 1, label: 'High' }, { value: 0.5, label: 'Medium' }, { value: 0.1, label: 'Low' }];
        if (!options.some((x) => x.value === obj.qualityFactor)) options.push({ value: obj.qualityFactor, label: 'Custom (' + obj.qualityFactor + ')' });
        return { params: { quality: obj.qualityFactor }, schema: [{ key: 'quality', label: 'Stream quality', type: 'select', options }] };
    };

    obj.setVideoSettings = async function (params) {
        if (!params || params.quality == null) return obj.getVideoSettings();
        const factor = Number(params.quality);
        if (!Number.isFinite(factor) || factor < 0.01 || factor > 1) throw new Error('bad stream quality factor');
        await call('setStreamQualityFactor', { factor });
        obj.qualityFactor = factor;
        return obj.getVideoSettings();
    };

    return obj;
};

module.exports.probe = probe;
module.exports.TAKEN_OVER_MSG = TAKEN_OVER_MSG;
