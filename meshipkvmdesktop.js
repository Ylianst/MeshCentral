/**
* @description MeshCentral IP-KVM remote desktop, the server is the desktop peer of the viewers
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

// The viewers of a device share one H.264 stream from the IP-KVM (MNG_KVM_VIDEO), their input goes to the device as HID
const proto = require('./ipkvm/protocol.js');
const ipKvmDriver = require('./ipkvm/driver.js');

// Mesh rights
const MESHRIGHT_MANAGECOMPUTERS = 0x00000004;
const MESHRIGHT_REMOTECONTROL = 0x00000008;
const MESHRIGHT_REMOTEVIEWONLY = 0x00000100;
const MESHRIGHT_DESKLIMITEDINPUT = 0x00001000;
const MESHRIGHT_NODESKTOP = 0x00010000;
const MESHRIGHT_ADMIN = 0xFFFFFFFF;

// Limits
const GOP_CACHE_MAX_BYTES = 8 * 1024 * 1024;    // Late joiner cache, over this the GOP is not cached until the next keyframe
const VIEWER_QUEUE_MAX_BYTES = 4 * 1024 * 1024; // Live video queued for a viewer, over this its queued video is dropped
const VIEWER_QUEUE_MAX_FRAMES = 50;             // About 2 seconds of video
const VIEWER_CTRL_MAX_BYTES = 1024 * 1024;      // Everything else queued for a viewer (console, metadata, rtt), over this the viewer is closed
const VIEWER_MESSAGE_MAX_BYTES = 64 * 1024;     // Largest message from a viewer, a larger one closes it
const VIEWER_RESYNC_MS = 5000;                  // A viewer is resynced (cached GOP or device keyframe) at most this often, later requests wait
const VIDEO_SETTINGS_CACHE_MS = 5000;           // Device video settings are read at most this often
const VIDEO_SETTINGS_MAX_REQUESTS = 5;          // Video settings requests per viewer in VIDEO_SETTINGS_CACHE_MS, more are ignored
const RECORDING_QUEUE_MAX_BYTES = 16 * 1024 * 1024; // Recording writes waiting for the disk, over this video is dropped until the next keyframe
const RECORDING_KEYFRAME_MS = 10000;            // Force a keyframe this often while recording (matches the mcrec.js index interval)

// Console messages, the msgid's are in ipKvmConsoleMessages of the web pages
const MSG_H264_REQUIRED = 15;
const MSG_NO_SIGNAL = 16;
const MSG_NOT_CONNECTED = 17;
const MSG_WAITING = 18;
const MSG_CLOSED = 19;
const TEXT_H264_REQUIRED = "This device requires a browser with H.264 (WebCodecs) support";
const TEXT_CLOSED = "IP-KVM session closed by the server";

// Limited input (MESHRIGHT_DESKLIMITEDINPUT): the keys the web viewer allows, mouse, printable ASCII, no CTRL+ALT+DEL
function limitedKeyAllowed(vk) { return (vk == 8) || (vk == 13) || ((vk >= 32) && (vk <= 90)); }
function limitedUnicodeAllowed(c) { return (c >= 0x20) && (c <= 0x7E); }

// Full site administrators see the device's error text (addresses, device answers), other users the text of the status code
function isFullAdmin(user) { return (user != null) && (user.siteadmin === 0xFFFFFFFF); }

// Kind of viewer for console messages: 'admin' (full site administrator), 'user' or 'guest' (device share, no reason at all)
function viewerKind(v) { return (v.pid != null) ? 'guest' : (v.fullAdmin ? 'admin' : 'user'); }

// code: IP-KVM status code of the reason, the web UI translates the reason by code
function consoleMsg(msg, msgid, msgargs, code) {
    const x = { ctrlChannel: '102938', type: 'console', msg: msg };
    if (msgid != null) { x.msgid = msgid; }
    if (msgargs != null) { x.msgargs = msgargs; }
    if (code != null) { x.code = code; }
    return JSON.stringify(x);
}

function closeViewerSocket(ws) { try { ws.close(); } catch (ex) { } try { ws._socket.resume(); } catch (ex) { } }

// Same as in meshrelay.js and meshdesktopmultiplex.js, which don't export it
function checkDeviceSharePublicIdentifier(parent, domain, nodeid, pid, extraKey, func) {
    parent.db.GetAllTypeNodeFiltered([nodeid], domain.id, 'deviceshare', null, function (err, docs) {
        if ((err != null) || (docs == null) || (docs.length == 0)) { func(false); return; }
        var found = false;
        for (var i = 0; i < docs.length; i++) { if ((docs[i].publicid == pid) && ((docs[i].extrakey == null) || (docs[i].extrakey === extraKey))) { found = true; } }
        func(found);
    });
}

// If there is a recording quota, remove any old recordings if needed. Same as in meshrelay.js and meshdesktopmultiplex.js, parent is the web server.
function cleanUpRecordings(parent, domain) {
    if ((parent.cleanUpRecordingsActive !== true) && domain.sessionrecording && ((typeof domain.sessionrecording.maxrecordings == 'number') || (typeof domain.sessionrecording.maxrecordingsizemegabytes == 'number') || (typeof domain.sessionrecording.maxrecordingdays == 'number'))) {
        parent.cleanUpRecordingsActive = true;
        setTimeout(function () {
            var recPath = null, fs = require('fs'), now = Date.now();
            if (domain.sessionrecording.filepath) { recPath = domain.sessionrecording.filepath; } else { recPath = parent.parent.recordpath; }
            fs.readdir(recPath, function (err, files) {
                if ((err != null) || (files == null)) { delete parent.cleanUpRecordingsActive; return; }
                var recfiles = [];
                for (var i in files) {
                    if (files[i].endsWith('.mcrec')) {
                        var j = files[i].indexOf('-');
                        if (j > 0) {
                            var stats = null;
                            try { stats = fs.statSync(parent.parent.path.join(recPath, files[i])); } catch (ex) { }
                            if (stats != null) { recfiles.push({ n: files[i], r: files[i].substring(j + 1), s: stats.size, t: stats.mtimeMs }); }
                        }
                    }
                }
                recfiles.sort(function (a, b) { if (a.r < b.r) return 1; if (a.r > b.r) return -1; return 0; });
                var totalFiles = 0, totalSize = 0;
                for (var i in recfiles) {
                    var overQuota = false;
                    if ((typeof domain.sessionrecording.maxrecordings == 'number') && (domain.sessionrecording.maxrecordings > 0) && (totalFiles >= domain.sessionrecording.maxrecordings)) { overQuota = true; }
                    else if ((typeof domain.sessionrecording.maxrecordingsizemegabytes == 'number') && (domain.sessionrecording.maxrecordingsizemegabytes > 0) && (totalSize >= (domain.sessionrecording.maxrecordingsizemegabytes * 1048576))) { overQuota = true; }
                    else if ((typeof domain.sessionrecording.maxrecordingdays == 'number') && (domain.sessionrecording.maxrecordingdays > 0) && (((now - recfiles[i].t) / 1000 / 60 / 60 / 24) >= domain.sessionrecording.maxrecordingdays)) { overQuota = true; }
                    if (overQuota) { fs.unlinkSync(parent.parent.path.join(recPath, recfiles[i].n)); }
                    totalFiles++;
                    totalSize += recfiles[i].s;
                }
                delete parent.cleanUpRecordingsActive;
            });
        }, 500);
    }
}

// Create a viewer connection for "meshrelay.ashx?p=2" to an IP-KVM device (meshipkvm.js handleDesktopRelay).
// parent is the web server, manager is the IP-KVM driver manager of this node.
module.exports.CreateIpKvmDesktopViewer = function (parent, ws, req, domain, user, cookie, manager) {
    // Only browser viewers, there is no agent side to pair with
    if ((cookie != null) && (typeof cookie.expire == 'number') && (cookie.expire <= Date.now())) { parent.parent.debug('relay', 'IPKVM: Expired cookie (' + req.clientIp + ')'); closeViewerSocket(ws); return null; }
    if ((req.query.browser == null) || (user == null) || (domain == null) || (manager.domainid != domain.id)) { parent.parent.debug('relay', 'IPKVM: Rejected non-browser or unauthenticated connection (' + req.clientIp + ')'); closeViewerSocket(ws); return null; }

    // Device share guest cookie, must allow the desktop and the share must still exist
    if ((cookie != null) && (typeof cookie.nid == 'string') && (typeof cookie.pid == 'string')) {
        if ((typeof cookie.p != 'number') || ((cookie.p & 2) == 0)) { closeViewerSocket(ws); return null; }
        checkDeviceSharePublicIdentifier(parent, domain, cookie.nid, cookie.pid, cookie.k, function (result) {
            if ((result == false) || (manager.started !== true)) { closeViewerSocket(ws); return; } // Or the device was stopped meanwhile
            CreateIpKvmDesktopViewerEx(parent, ws, req, domain, user, cookie, manager);
        });
        return null;
    }
    return CreateIpKvmDesktopViewerEx(parent, ws, req, domain, user, cookie, manager);
};

function CreateIpKvmDesktopViewerEx(parent, ws, req, domain, user, cookie, manager) {
    const obj = {};
    obj.ws = ws;
    obj.user = user;
    obj.nodeid = manager.nodeid;
    obj.viewOnly = ((cookie != null) && (cookie.vo == 1));
    obj.vcodecs = null;
    obj.streaming = false;      // Sent "2" and supports H.264
    obj.paused = false;
    obj.waitKey = true;         // Skip delta frames until the next keyframe
    obj.screenSent = null;      // "WxH" of the last SCREEN command sent to this viewer
    obj.sending = false;
    obj.sendQueue = [];         // { d: data, k: 0 = other, 1 = live video, 2 = GOP replay, l: length }
    obj.queueBytes = 0;         // Live video queued
    obj.queueFrames = 0;
    obj.queueCtrlBytes = 0;     // Everything else queued
    obj.lastResync = 0;
    obj.resyncTimer = null;
    obj.videoReqWindow = 0;
    obj.videoReqCount = 0;
    obj.startTime = Date.now();
    if ((typeof domain.desktop == 'object') && (domain.desktop.viewonly == true)) { obj.viewOnly = true; }

    // Rights, same as the desktop multiplexor
    const rights = parent.GetNodeRights(user, manager.meshid, manager.nodeid);
    if ((rights & MESHRIGHT_REMOTECONTROL) == 0) { closeViewerSocket(ws); return null; }
    if ((rights != MESHRIGHT_ADMIN) && ((rights & MESHRIGHT_NODESKTOP) != 0)) { closeViewerSocket(ws); return null; }
    if ((rights != MESHRIGHT_ADMIN) && ((rights & MESHRIGHT_REMOTEVIEWONLY) != 0)) { obj.viewOnly = true; }
    obj.limitedInput = ((rights != MESHRIGHT_ADMIN) && ((rights & MESHRIGHT_DESKLIMITEDINPUT) != 0));
    obj.fullAdmin = isFullAdmin(user);
    obj.canEditVideo = ((rights == MESHRIGHT_ADMIN) || ((rights & MESHRIGHT_MANAGECOMPUTERS) != 0)); // Device-wide encoder settings, guests and view only excluded below

    // Guest sharing
    if ((cookie != null) && (typeof cookie.pid == 'string')) {
        obj.pid = cookie.pid;
        obj.fullAdmin = false;
        obj.limitedInput = false; // Guest sharing is not allowed with limited input (meshuser.js createDeviceShareLink)
        obj.guestName = cookie.gn;
        parent.parent.AddEventDispatch([obj.nodeid], obj);
        obj.HandleEvent = function (source, event, ids, id) { if ((event.action == 'removedDeviceShare') && (obj.pid == event.publicid)) { obj.close(); } };
    }

    // Accounting
    obj.relaySessionCounted = true;
    parent.relaySessionCount++;
    if (parent.trafficStats.ipkvmDesktop == null) { parent.trafficStats.ipkvmDesktop = { connections: 1, sessions: 0, in: 0, out: 0, input: 0, inputBlocked: 0 }; } else { parent.trafficStats.ipkvmDesktop.connections++; }
    ws._socket.bytesReadEx = 0;
    ws._socket.bytesWrittenEx = 0;
    function accountTraffic(s) {
        try {
            parent.trafficStats.ipkvmDesktop.in += (s.bytesRead - s.bytesReadEx);
            parent.trafficStats.ipkvmDesktop.out += (s.bytesWritten - s.bytesWrittenEx);
            s.bytesReadEx = s.bytesRead;
            s.bytesWrittenEx = s.bytesWritten;
        } catch (ex) { }
    }

    obj.close = function () {
        if (obj.ws == null) return;
        try { obj.ws.close(); } catch (ex) { }
        if (obj.relaySessionCounted) { parent.relaySessionCount--; delete obj.relaySessionCounted; }
        if (obj.expireTimer != null) { clearTimeout(obj.expireTimer); delete obj.expireTimer; }
        if (obj.resyncTimer != null) { clearTimeout(obj.resyncTimer); obj.resyncTimer = null; }
        if (obj.pid != null) { parent.parent.RemoveAllEventDispatch(obj); }
        if (obj.session != null) { obj.session.removeViewer(obj); delete obj.session; }
        delete obj.ws;
        obj.sendQueue = [];
    };

    // Send with flow control. kind: true = live video and 2 = GOP replay are dropped when the viewer falls behind, too much of anything else closes it.
    obj.send = function (data, kind) {
        if ((obj.ws == null) || (data == null) || obj.overflow) return;
        kind = (kind === true) ? 1 : ((kind === 2) ? 2 : 0);
        if (obj.sending == false) {
            obj.sending = true;
            try { obj.ws.send(data, sendNext); } catch (ex) { obj.sending = false; }
            return;
        }
        const len = Buffer.byteLength(data);
        obj.sendQueue.push({ d: data, k: kind, l: len });
        if (kind == 0) {
            obj.queueCtrlBytes += len;
            if (obj.queueCtrlBytes > VIEWER_CTRL_MAX_BYTES) {
                // The viewer doesn't read (or floods requests): close it, after the current fan-out loop
                parent.parent.debug('relay', 'IPKVM: Viewer send queue full, closing (' + req.clientIp + ')');
                obj.overflow = true;
                obj.sendQueue = [];
                setImmediate(obj.close);
            }
            return;
        }
        if (kind == 1) { obj.queueBytes += len; obj.queueFrames++; }
        if ((obj.queueBytes > VIEWER_QUEUE_MAX_BYTES) || (obj.queueFrames > VIEWER_QUEUE_MAX_FRAMES)) {
            // Too far behind, drop all queued video. The viewer is resynced from a keyframe.
            obj.sendQueue = obj.sendQueue.filter(function (x) { return (x.k == 0); });
            obj.queueBytes = obj.queueFrames = 0;
            if (obj.session != null) { obj.session.resyncViewer(obj); } else { obj.waitKey = true; }
        }
    };
    function sendNext() {
        if (obj.ws == null) { obj.sending = false; return; }
        if (obj.sendQueue.length > 0) {
            const x = obj.sendQueue.shift();
            if (x.k == 0) { obj.queueCtrlBytes -= x.l; } else if (x.k == 1) { obj.queueBytes -= x.l; obj.queueFrames--; }
            try { obj.ws.send(x.d, sendNext); } catch (ex) { obj.sending = false; }
        } else {
            obj.sending = false;
        }
    }

    // Session expire timer
    function setExpireTimer() {
        if (obj.expireTimer != null) { clearTimeout(obj.expireTimer); delete obj.expireTimer; }
        if (cookie && (typeof cookie.expire == 'number')) {
            const timeToExpire = (cookie.expire - Date.now());
            if (timeToExpire < 1) { obj.close(); }
            else if (timeToExpire >= 0x7FFFFFFF) { obj.expireTimer = setTimeout(setExpireTimer, 0x7FFFFFFF); }
            else { obj.expireTimer = setTimeout(obj.close, timeToExpire); }
        }
    }

    // Process text frames
    function processText(str) {
        if (str == '2') {
            if ((obj.session == null) || (obj.connected !== true)) return;
            if ((obj.vcodecs == null) || (obj.vcodecs.indexOf('h264') == -1)) {
                // This viewer can't decode H.264, tell it and do not stream.
                obj.send(consoleMsg(TEXT_H264_REQUIRED, MSG_H264_REQUIRED));
                obj.send(proto.encodeMessage(TEXT_H264_REQUIRED));
                return;
            }
            obj.session.startStreaming(obj);
            return;
        }
        var json = null;
        try { json = JSON.parse(str); } catch (ex) { }
        if ((json == null) || (typeof json != 'object')) return;
        if (json.type == 'options') {
            if (Array.isArray(json.vcodecs)) { obj.vcodecs = json.vcodecs.filter(function (x) { return (typeof x == 'string'); }).map(function (x) { return x.toLowerCase(); }); }
            return;
        }
        if (json.ctrlChannel == '102938') {
            if (json.type == 'rtt') { if ((typeof json.time == 'number') && isFinite(json.time)) { obj.send(JSON.stringify({ ctrlChannel: 102938, type: 'rtt', time: json.time })); } } // Never echo the client's own message
            else if (json.type == 'ping') { obj.send('{"ctrlChannel":"102938","type":"pong"}'); }
            else if (json.type == 'close') { obj.close(); }
            else if ((json.type == 'ipkvmvideo') && (obj.session != null) && videoRequestAllowed()) { obj.session.handleVideoSettings(obj, json); }
            // lock / autolock / webrtc are ignored, there is no OS session on the other side.
        }
    }

    // Video settings requests per viewer are limited, more are ignored
    function videoRequestAllowed() {
        const now = Date.now();
        if ((now - obj.videoReqWindow) >= VIDEO_SETTINGS_CACHE_MS) { obj.videoReqWindow = now; obj.videoReqCount = 0; }
        return (++obj.videoReqCount <= VIDEO_SETTINGS_MAX_REQUESTS);
    }

    // Process binary frames, the viewer may pack several commands in one message.
    function processBinary(data) {
        if ((obj.session == null) || (obj.connected !== true) || (data.length < 4)) return;
        var off = 0;
        while (data.length - off >= 4) {
            const cmd = data.readUInt16BE(off), size = data.readUInt16BE(off + 2);
            if ((size < 4) || (off + size > data.length)) break;
            obj.session.processViewerCommand(obj, cmd, size, data.subarray(off, off + size));
            off += size;
        }
    }

    ws.on('message', function (data, isBinary) {
        accountTraffic(this._socket);
        if ((data != null) && (data.length > VIEWER_MESSAGE_MAX_BYTES)) { parent.parent.debug('relay', 'IPKVM: Viewer message too large, closing (' + req.clientIp + ')'); obj.close(); return; }
        try {
            if (typeof data == 'string') { processText(data); }
            else if (isBinary === false) { processText(data.toString()); }
            else { if (!Buffer.isBuffer(data)) { data = Buffer.from(data); } processBinary(data); }
        } catch (ex) { parent.parent.debug('relay', 'IPKVM: Viewer message error: ' + ex); } // A bad message must never take the server down
    });
    ws.on('error', function (err) { parent.relaySessionErrorCount++; parent.parent.debug('relay', 'IPKVM: Viewer error ' + err); obj.close(); });
    ws.on('close', function () { accountTraffic(this._socket); obj.close(); });

    setExpireTimer();
    if (obj.ws == null) return null;
    try { ws._socket.setKeepAlive(true, 240000); } catch (ex) { }

    // Join the node session, unless the device is no longer managed
    if (obj.pid != null) { obj.canEditVideo = false; }
    if (obj.viewOnly) { obj.canEditVideo = false; }
    const session = (manager.started === true) ? manager.getDesktopSession(domain, (obj.viewOnly == false) && (obj.pid == null)) : null; // Only viewers that can control the device take a JetKVM session back
    if (session == null) { obj.close(); return null; }
    obj.session = session;
    obj.session.addViewer(obj);
    ws._socket.resume();
    return obj;
}

// Create the desktop session of an IP-KVM device, shared by all viewers. manager is the driver manager of this node.
module.exports.CreateIpKvmDesktop = function (ipKvmManager, manager, nodeid, domain) {
    const server = ipKvmManager.parent;          // MeshCentral server
    const webserver = server.webserver;
    const recordingEntry = require('./meshrelay.js').recordingEntry;
    const obj = {};
    obj.nodeid = nodeid;
    obj.meshid = manager.meshid;
    obj.id = 'ipkvm-' + Buffer.from(server.crypto.randomBytes(9), 'binary').toString('base64').replace(/\+/g, '@').replace(/\//g, '$');
    obj.viewers = [];
    obj.userIds = [];
    obj.startTime = null;
    obj.screen = null;                  // { w, h } currently advertised
    obj.haveKey = false;                // A keyframe was relayed since the stream or the screen size changed, deltas before it are dropped
    obj.gop = null;                     // [keyframeCmd, deltaCmd...] since the last keyframe, for late joiners. null when not cached (over the cap).
    obj.gopBytes = 0;
    obj.lastConsole = { admin: null, user: null, guest: null }; // Cached console ctrl message for late joiners, per viewerKind
    obj.deviceConnected = false;        // Viewers join (get "c") only while the device is connected, until then they wait
    obj.lastWait = { admin: null, user: null, guest: null };    // Cached waiting console message, per viewerKind
    obj.resetPending = true;            // Next keyframe gets the RESET flag
    obj.streamStart = Date.now();
    obj.recordingFile = null;
    obj.disposed = false;
    const paramCache = proto.CreateH264ParamCache();
    var recordingKeyTimer = null;
    var sessionRecordingChecked = false;
    var anyJoined = false;              // A viewer joined the session (got "c"/"cr")

    obj.translator = require('./ipkvm/input.js').CreateMeshInputTranslator(manager.input, { strictExtended: true });

    if (webserver.trafficStats.ipkvmDesktop == null) { webserver.trafficStats.ipkvmDesktop = { connections: 0, sessions: 1, in: 0, out: 0, input: 0, inputBlocked: 0 }; } else { webserver.trafficStats.ipkvmDesktop.sessions++; }

    function getDevice() {
        const m = webserver.meshes[obj.meshid];
        return { name: ((typeof manager.name == 'string') ? manager.name : ''), meshname: (m ? m.name : '') };
    }

    // ===== Viewers

    obj.addViewer = function (viewer) {
        if (obj.disposed) { viewer.close(); return; }
        if (obj.viewers.indexOf(viewer) >= 0) return;
        obj.viewers.push(viewer);
        if ((viewer.user != null) && (obj.userIds.indexOf(viewer.user._id) == -1)) { obj.userIds.push(viewer.user._id); }
        updateUserAccess(viewer);

        // The device is not connected: the viewer waits (no "c", so no session, events or recording yet) and joins when it connects
        if (obj.deviceConnected) { joinViewer(viewer); } else { viewer.waiting = true; viewer.send(obj.lastWait[viewerKind(viewer)]); }
    };

    function joinViewer(viewer) {
        const wasWaiting = (viewer.waiting === true);
        viewer.waiting = false;

        // Recording for this user (onlyselectedusers / onlyselectedusergroups)
        startRecording(userRequiresRecording(viewer), function () {
            if (viewer.ws == null) return;
            viewer.send(obj.recordingFile ? 'cr' : 'c');
            viewer.connected = true;
            anyJoined = true;
            if (wasWaiting) { viewer.send(consoleMsg(null)); } // Clear the waiting message
            const c = obj.lastConsole[viewerKind(viewer)];
            if (c != null) { viewer.send(c); }

            // Log events
            const targets = ['*', obj.nodeid, obj.meshid];
            if (viewer.user != null) { targets.push(viewer.user._id); }
            if (obj.startTime == null) {
                obj.startTime = Date.now();
                const event = { etype: 'relay', action: 'relaylog', domain: domain.id, nodeid: obj.nodeid, userid: viewer.user._id, username: viewer.user.name, msgid: 145, msgArgs: [obj.id], msg: "Started desktop multiplex session \"" + obj.id + "\"", protocol: 2 };
                server.DispatchEvent(targets, obj, event);
            }
            const event2 = { etype: 'relay', action: 'relaylog', domain: domain.id, nodeid: obj.nodeid, userid: viewer.user._id, username: viewer.user.name, msgid: 143, msgArgs: [obj.id], msg: "Joined desktop multiplex session \"" + obj.id + "\"", protocol: 2 };
            if (viewer.guestName) { event2.guestname = viewer.guestName; }
            server.DispatchEvent(targets, obj, event2);
            obj.sendSessionMetadata();
        });
    }

    obj.removeViewer = function (viewer) {
        const i = obj.viewers.indexOf(viewer);
        if (i == -1) return;
        obj.viewers.splice(i, 1);
        if (viewer.resyncTimer != null) { clearTimeout(viewer.resyncTimer); viewer.resyncTimer = null; }
        if (viewer.viewOnly == false) {
            // Release the held keys and buttons when the last viewer that can send input left
            var inputLeft = false;
            for (var j in obj.viewers) { if (obj.viewers[j].viewOnly == false) { inputLeft = true; } }
            if (inputLeft == false) { obj.translator.releaseAll(); }
        }

        logViewerLeft(viewer);
        if (obj.viewers.length == 0) { manager.releaseDesktopSession(obj); return; }
        updateVideoWanted();
        obj.sendSessionMetadata();
    };

    // Log leaving, viewers that never joined (still waiting for the device) did not join the session
    function logViewerLeft(viewer) {
        if ((obj.startTime == null) || (viewer.connected !== true)) return;
        var inTraffic, outTraffic;
        try { inTraffic = viewer.ws._socket.bytesRead; } catch (ex) { }
        try { outTraffic = viewer.ws._socket.bytesWritten; } catch (ex) { }
        const sessionSeconds = Math.floor((Date.now() - viewer.startTime) / 1000);
        const event = { etype: 'relay', action: 'relaylog', domain: domain.id, nodeid: obj.nodeid, msgid: 144, msgArgs: [obj.id, sessionSeconds], msg: "Left the desktop multiplex session \"" + obj.id + "\" after " + sessionSeconds + " second(s).", protocol: 2, bytesin: inTraffic, bytesout: outTraffic };
        if (viewer.user != null) { event.userid = viewer.user._id; event.username = viewer.user.name; }
        if (viewer.guestName) { event.guestname = viewer.guestName; }
        const targets = ['*', obj.nodeid, obj.meshid];
        if (viewer.user != null) { targets.push(viewer.user._id); }
        server.DispatchEvent(targets, obj, event);
    }

    obj.startStreaming = function (viewer) {
        if (viewer.streaming) return;
        viewer.streaming = true;
        viewer.waitKey = true;
        if (obj.screen != null) { sendScreen(viewer); }
        obj.resyncViewer(viewer); // Late joiner: the cached GOP, else the next keyframe
        updateVideoWanted();
    };

    // Give a viewer without a decodable picture the cached GOP, or ask the device for a keyframe. At most once every VIEWER_RESYNC_MS per viewer.
    obj.resyncViewer = function (viewer) {
        viewer.waitKey = true;
        if ((viewer.ws == null) || (viewer.streaming !== true) || viewer.paused || obj.disposed) return;
        const wait = (viewer.lastResync + VIEWER_RESYNC_MS) - Date.now();
        if (wait > 0) {
            if (viewer.resyncTimer == null) { viewer.resyncTimer = setTimeout(function () { viewer.resyncTimer = null; if (viewer.waitKey && (obj.viewers.indexOf(viewer) >= 0)) { obj.resyncViewer(viewer); } }, wait); }
            return;
        }
        viewer.lastResync = Date.now();
        if ((obj.gop != null) && (obj.screen != null)) {
            if (viewer.screenSent == null) { sendScreen(viewer); }
            viewer.waitKey = false;
            viewer.send(proto.withVideoFlags(obj.gop[0], proto.VIDEO_FLAG_RESET), 2);
            for (var i = 1; (i < obj.gop.length) && (viewer.waitKey == false); i++) { viewer.send(obj.gop[i], 2); }
        } else {
            manager.requestKeyframe();
        }
    };

    // Device-wide encoder settings: { type: 'ipkvmvideo' } reads them, with params changes them (manage computers rights, not guests or view only)
    function videoSettingsMsg(viewer, settings, error) {
        const m = { ctrlChannel: '102938', type: 'ipkvmvideo', canEdit: (viewer.canEditVideo === true) };
        if (settings) { m.params = settings.params; m.schema = settings.schema; }
        if (error) { m.error = error; }
        return JSON.stringify(m);
    }
    // The device's error text only for full site administrators
    function videoSettingsError(viewer, err) {
        try {
            const text = String((err && err.message) || err).substring(0, 200);
            server.debug('relay', 'IPKVM: video settings error: ' + text);
            viewer.send(videoSettingsMsg(viewer, null, viewer.fullAdmin ? text : "Unable to access the video settings"));
        } catch (ex) { } // Last handler of the video settings promise chains
    }
    function videoSettingsShape(settings) {
        if ((settings == null) || (typeof settings != 'object') || (settings.params == null) || (typeof settings.params != 'object') || !Array.isArray(settings.schema)) return { params: {}, schema: [] };
        return settings;
    }

    // Device video settings: read at most once per VIDEO_SETTINGS_CACHE_MS, one read at a time, shared by the viewers of the session
    var videoSettingsCache = null;      // { drv, time, settings }
    var videoSettingsRead = null;       // { drv, promise } read in progress
    var videoSettingsChanging = false;  // A change is in progress
    function readVideoSettings(drv) {
        if ((videoSettingsCache != null) && (videoSettingsCache.drv === drv) && ((Date.now() - videoSettingsCache.time) < VIDEO_SETTINGS_CACHE_MS)) return Promise.resolve(videoSettingsCache.settings);
        if ((videoSettingsRead != null) && (videoSettingsRead.drv === drv)) return videoSettingsRead.promise;
        const read = { drv: drv };
        read.promise = Promise.resolve().then(function () { return drv.getVideoSettings(); }).then(function (settings) {
            if (videoSettingsRead === read) { videoSettingsRead = null; }
            settings = videoSettingsShape(settings);
            videoSettingsCache = { drv: drv, time: Date.now(), settings: settings };
            return settings;
        }, function (err) { if (videoSettingsRead === read) { videoSettingsRead = null; } throw err; });
        videoSettingsRead = read;
        return read.promise;
    }

    obj.handleVideoSettings = function (viewer, json) {
        const drv = manager.driver;
        if ((drv == null) || (typeof drv.getVideoSettings != 'function')) { viewer.send(videoSettingsMsg(viewer, { params: {}, schema: [] }, 'Device not connected')); return; }
        if ((json.params != null) && (typeof json.params == 'object')) {
            if (viewer.canEditVideo !== true) { viewer.send(videoSettingsMsg(viewer, null, 'Not allowed')); return; }
            if (videoSettingsChanging) { viewer.send(videoSettingsMsg(viewer, null, 'Busy, try again')); return; }
            videoSettingsChanging = true;
            const params = json.params;
            Promise.resolve().then(function () { return drv.setVideoSettings(params); }).then(function (settings) {
                videoSettingsChanging = false;
                settings = videoSettingsShape(settings);
                videoSettingsCache = { drv: drv, time: Date.now(), settings: settings };
                for (var i in obj.viewers) { if (obj.viewers[i].connected) { obj.viewers[i].send(videoSettingsMsg(obj.viewers[i], settings)); } }
                // Log the keys the driver knows with their resulting values, not the raw client JSON
                const applied = [];
                if (Array.isArray(settings.schema) && (settings.params != null)) {
                    for (var j = 0; j < settings.schema.length; j++) {
                        const k = settings.schema[j].key;
                        if ((typeof k == 'string') && Object.prototype.hasOwnProperty.call(params, k)) { applied.push(k + '=' + String(settings.params[k]).substring(0, 32)); }
                    }
                }
                if (applied.length == 0) return;
                const event = { etype: 'relay', action: 'relaylog', domain: domain.id, nodeid: obj.nodeid, userid: viewer.user ? viewer.user._id : null, username: viewer.user ? viewer.user.name : null, msg: "Changed IP-KVM video settings: " + applied.join(', '), protocol: 2 };
                server.DispatchEvent(['*', obj.nodeid, obj.meshid], obj, event);
            }).catch(function (err) { videoSettingsChanging = false; videoSettingsError(viewer, err); });
        } else {
            readVideoSettings(drv).then(function (settings) { viewer.send(videoSettingsMsg(viewer, settings)); }).catch(function (err) { videoSettingsError(viewer, err); });
        }
    };

    function sendScreen(viewer) {
        viewer.screenSent = obj.screen.w + 'x' + obj.screen.h;
        viewer.send(proto.encodeScreen(obj.screen.w, obj.screen.h));
    }

    // Viewer to device commands
    obj.processViewerCommand = function (viewer, cmd, size, d) {
        try {
            if ((cmd == 1) || (cmd == 2) || (cmd == 10) || (cmd == 85)) {
                // Input command, count it (and drop it for view only viewers)
                const stats = webserver.trafficStats.ipkvmDesktop;
                if (viewer.viewOnly) { stats.inputBlocked = (stats.inputBlocked || 0) + 1; return; }
                stats.input = (stats.input || 0) + 1;
            }
            switch (cmd) {
                case 1: // MNG_KVM_KEY
                    if ((viewer.viewOnly == false) && (size >= 6)) {
                        if (viewer.limitedInput && !limitedKeyAllowed(d[5])) { webserver.trafficStats.ipkvmDesktop.inputBlocked++; break; }
                        obj.translator.handleKeyAction(d[4], d[5]);
                    }
                    break;
                case 85: // MNG_KVM_KEY_UNICODE
                    if ((viewer.viewOnly == false) && (size >= 7)) {
                        if (viewer.limitedInput && !limitedUnicodeAllowed(d.readUInt16BE(5))) { webserver.trafficStats.ipkvmDesktop.inputBlocked++; break; }
                        obj.translator.handleUnicode(d.readUInt16BE(5), d[4] == 1);
                    }
                    break;
                case 2: // MNG_KVM_MOUSE
                    if ((viewer.viewOnly == false) && (size >= 10)) { obj.translator.handleMouse(d[5], d.readUInt16BE(6), d.readUInt16BE(8), (size >= 12) ? d.readInt16BE(10) : 0); }
                    break;
                case 10: // MNG_CTRLALTDEL
                    if (viewer.limitedInput) { webserver.trafficStats.ipkvmDesktop.inputBlocked++; break; }
                    if (viewer.viewOnly == false) { obj.translator.ctrlAltDel(); }
                    break;
                case 6: // MNG_KVM_REFRESH, the viewer wants a full picture
                    if (viewer.streaming) { obj.resyncViewer(viewer); }
                    break;
                case 8: // MNG_KVM_PAUSE
                    if (size >= 5) {
                        const paused = (d[4] == 1), resume = (viewer.paused && !paused);
                        viewer.paused = paused;
                        if (paused) { viewer.waitKey = true; } else if (resume) { obj.resyncViewer(viewer); }
                    }
                    break;
                default: // 5, 11, 12, 14, 15, 82, 87 and others are ignored
                    break;
            }
        } catch (ex) { server.debug('relay', 'IPKVM: viewer command error: ' + ex); }
    };

    obj.sendToAll = function (data, record) {
        for (var i in obj.viewers) { if (obj.viewers[i].connected) { obj.viewers[i].send(data); } }
        if (record) { recordData(data); }
    };

    obj.sendSessionMetadata = function () {
        const allUsers = {};
        for (var i in obj.viewers) {
            const v = obj.viewers[i];
            if ((v.connected === true) && (v.user != null) && (v.user._id != null)) {
                var id = v.user._id;
                if (v.guestName) { id += '/guest:' + Buffer.from(v.guestName).toString('base64'); }
                if (allUsers[id] == null) { allUsers[id] = 1; } else { allUsers[id]++; }
            }
        }
        obj.sendToAll(JSON.stringify({ ctrlChannel: '102938', type: 'metadata', users: allUsers, startTime: obj.startTime }));
        // Device sessions as for a desktop multiplexor ("kvm" and "multidesk"), viewers waiting for the device are not sessions
        setDeviceSessions((Object.keys(allUsers).length > 0) ? { kvm: allUsers, multidesk: allUsers } : null);
    };

    function setDeviceSessions(sessions) {
        const portInfo = ipKvmManager.managedPorts[obj.nodeid];
        if (portInfo == null) return;
        if (sessions == null) { if (portInfo.sessions == null) return; delete portInfo.sessions; } else { portInfo.sessions = sessions; }
        const event = { etype: 'node', action: 'devicesessions', nodeid: obj.nodeid, domain: domain.id, sessions: portInfo.sessions, nolog: 1 };
        server.DispatchEvent(webserver.CreateMeshDispatchTargets(obj.meshid, [obj.nodeid]), obj, event);
    }

    function updateUserAccess(viewer) {
        if ((viewer.user == null) || (viewer.guestName != null)) return;
        const user = webserver.users[viewer.user._id];
        if (user == null) return;
        const timeNow = Math.floor(Date.now() / 1000);
        if (user.access < (timeNow - 300)) {
            user.access = timeNow;
            webserver.db.SetUser(user);
            const message = { etype: 'user', userid: user._id, username: user.name, account: webserver.CloneSafeUser(user), action: 'accountchange', domain: domain.id, nolog: 1 };
            if (webserver.db.changeStream) { message.noact = 1; }
            const targets = ['*', 'server-users', user._id];
            if (user.groups) { for (var i in user.groups) { targets.push('server-users:' + i); } }
            server.DispatchEvent(targets, obj, message);
        }
    }

    function updateVideoWanted() {
        var want = (obj.recordingFile != null);
        for (var i in obj.viewers) { if (obj.viewers[i].streaming) { want = true; } }
        manager.setVideoWanted(want);
    }

    // ===== Driver events (called by the manager)

    // Console messages of a device status per viewerKind: device error text for full site administrators, status code text for users, no reason for guests
    function statusMessages(status) {
        if (!status.connected) {
            const guest = consoleMsg("IP-KVM device is not connected", MSG_NOT_CONNECTED, ['']); // No reason, no colon
            if (!status.message) return { admin: guest, user: guest, guest: guest };
            const code = status.code || 'error', detail = String(status.message).substring(0, 200), text = ipKvmDriver.statusText(code);
            return { admin: consoleMsg("IP-KVM device is not connected: " + detail, MSG_NOT_CONNECTED, [detail], code), user: consoleMsg("IP-KVM device is not connected: " + text, MSG_NOT_CONNECTED, [text], code), guest: guest };
        }
        if (!status.signal) { const m = consoleMsg("No video signal", MSG_NO_SIGNAL); return { admin: m, user: m, guest: m }; }
        return { admin: null, user: null, guest: null };
    }

    obj.onStatus = function (status) {
        if ((status == null) || (typeof status != 'object')) return;

        // Screen size, only a sane one (SCREEN has 16 bits, the device could say anything)
        if (status.connected && status.signal && ipKvmDriver.isScreenSize(status.width) && ipKvmDriver.isScreenSize(status.height)) {
            if ((obj.screen == null) || (obj.screen.w != status.width) || (obj.screen.h != status.height)) { setScreen(status.width, status.height); }
        }

        // Console message
        const msgs = statusMessages(status);
        if (msgs.admin != obj.lastConsole.admin) {
            const empty = consoleMsg(null);
            for (var i in obj.viewers) {
                const v = obj.viewers[i];
                if (!v.connected) continue;
                const kind = viewerKind(v), prev = obj.lastConsole[kind], next = msgs[kind];
                if (next == prev) continue; // Nothing changed for this kind of viewer
                // The web viewer appends console messages: clear the previous status, then show the new one
                if (prev != null) { v.send(empty); }
                if (next != null) { v.send(next); }
            }
            recordData(msgs.user || empty); // Recordings get the text of the status code
            obj.lastConsole = msgs;
        }

        // Waiting viewers join when the device connects, "no signal" is a live session
        obj.deviceConnected = (status.connected == true);
        if (obj.deviceConnected) {
            if (sessionRecordingChecked == false) { sessionRecordingChecked = true; startRecording(sessionRequiresRecording(), function () { }); }
            const waiting = obj.viewers.filter(function (v) { return (v.waiting === true); });
            for (var j = 0; j < waiting.length; j++) { joinViewer(waiting[j]); }
        } else {
            const code = status.message ? (status.code || 'error') : 'connecting';
            const detail = status.message ? String(status.message).substring(0, 200) : 'Connecting', text = status.message ? ipKvmDriver.statusText(code) : 'Connecting';
            const wait = { admin: consoleMsg("Waiting for the IP-KVM device: " + detail, MSG_WAITING, [detail], code), user: consoleMsg("Waiting for the IP-KVM device: " + text, MSG_WAITING, [text], code), guest: consoleMsg("Waiting for the IP-KVM device", MSG_WAITING, ['']) };
            if (wait.admin != obj.lastWait.admin) {
                const prev = obj.lastWait;
                obj.lastWait = wait;
                // The web viewer appends console messages: clear, then show the new reason. The guest text does not change.
                for (var k in obj.viewers) {
                    const v = obj.viewers[k], kind = viewerKind(v);
                    if ((v.waiting === true) && (wait[kind] != prev[kind])) { if (prev[kind] != null) { v.send(consoleMsg(null)); } v.send(wait[kind]); }
                }
            }
        }
    };

    function setScreen(w, h) {
        obj.screen = { w: w, h: h };
        obj.translator.setScreenSize(w, h);
        obj.haveKey = false;
        obj.gop = null;
        obj.gopBytes = 0;
        obj.resetPending = true;
        const cmd = proto.encodeScreen(w, h);
        for (var i in obj.viewers) {
            const v = obj.viewers[i];
            if (v.streaming) { v.screenSent = w + 'x' + h; v.waitKey = true; v.send(cmd); }
        }
        if (obj.recordingFile != null) { recordData(cmd); obj.recordWaitKey = true; }
        manager.requestKeyframe();
    }

    obj.onVideoStarted = function () {
        // The driver (re)started its stream, the previous GOP is stale.
        obj.haveKey = false;
        obj.gop = null;
        obj.gopBytes = 0;
        obj.resetPending = true;
        obj.streamStart = Date.now();
        paramCache.reset();
    };

    obj.onVideo = function (frame) {
        if ((obj.disposed) || (obj.screen == null) || (frame == null) || !Buffer.isBuffer(frame.data) || (frame.data.length == 0)) return;
        const key = (frame.key === true);
        if (frame.data.length > ipKvmDriver.MAX_VIDEO_FRAME_BYTES) { lostVideo('a ' + frame.data.length + ' byte frame is too large'); return; }
        const au = paramCache.process(frame.data, key);
        if ((obj.haveKey == false) && !key) {
            // No keyframe since the stream or screen changed, nobody can decode this.
            return;
        }
        const reset = (key && obj.resetPending);
        const ts = Math.max(0, ((typeof frame.ts == 'number') ? frame.ts : Date.now()) - obj.streamStart);
        var cmd;
        try { cmd = proto.encodeVideo(au, key, reset, ts); } catch (ex) { lostVideo('' + ex); return; }
        if (reset) { obj.resetPending = false; }

        // GOP cache for late joiners. Over the cap it is not cached until the next keyframe, the live video goes on.
        if (key) { obj.haveKey = true; obj.gop = [cmd]; obj.gopBytes = cmd.length; }
        else if (obj.gop != null) {
            obj.gop.push(cmd);
            obj.gopBytes += cmd.length;
            if (obj.gopBytes > GOP_CACHE_MAX_BYTES) { obj.gop = null; obj.gopBytes = 0; }
        }

        // Recording
        if (obj.recordingFile != null) {
            if (key) { obj.recordWaitKey = false; }
            recordVideo(cmd);
        }

        // Fan out
        for (var i in obj.viewers) {
            const v = obj.viewers[i];
            if (!v.streaming || v.paused) continue;
            if (v.waitKey) { if (!key) continue; v.waitKey = false; }
            if (v.screenSent == null) { sendScreen(v); }
            v.send(cmd, true);
        }
    };

    // A frame could not be relayed, the frames after it can't be decoded: everyone waits for the next keyframe
    function lostVideo(reason) {
        server.debug('relay', 'IPKVM: video frame dropped, ' + reason);
        obj.haveKey = false;
        obj.gop = null;
        obj.gopBytes = 0;
        for (var i in obj.viewers) { obj.viewers[i].waitKey = true; }
        if (obj.recordingFile != null) { obj.recordWaitKey = true; }
        manager.requestKeyframe();
    }

    // ===== Recording (same policy and file naming as the desktop multiplexor)

    function sessionRequiresRecording() {
        const sr = domain.sessionrecording;
        if (!((sr == true) || ((typeof sr == 'object') && ((sr.protocols == null) || (sr.protocols.indexOf(2) >= 0))))) return false;
        if ((typeof sr == 'object') && ((sr.onlyselecteddevicegroups === true) || (sr.onlyselectedusergroups === true) || (sr.onlyselectedusers === true))) {
            if (sr.onlyselecteddevicegroups === true) {
                const m = webserver.meshes[obj.meshid];
                if ((m != null) && (m.flags != null) && ((m.flags & 4) != 0)) return true;
            }
            return false;
        }
        return true;
    }

    function userRequiresRecording(viewer) {
        const sr = domain.sessionrecording;
        if (typeof sr != 'object') return false;
        if ((sr.protocols != null) && (sr.protocols.indexOf(2) == -1)) return false;
        if ((sr.onlyselectedusers === true) && (viewer.user != null) && (viewer.user.flags != null) && ((viewer.user.flags & 2) != 0)) return true;
        if ((sr.onlyselectedusergroups === true) && (viewer.user != null)) {
            const user = webserver.users[viewer.user._id];
            if ((user != null) && (user.links != null) && (user.links[obj.meshid] == null) && (user.links[obj.nodeid] == null)) {
                for (var i in user.links) {
                    const ugrp = webserver.userGroups[i];
                    if ((ugrp != null) && (typeof ugrp.flags == 'number') && ((ugrp.flags & 2) != 0) && (ugrp.links != null) && ((ugrp.links[obj.meshid] != null) || (ugrp.links[obj.nodeid] != null))) return true;
                }
            }
        }
        return false;
    }

    function startRecording(start, func) {
        if ((obj.pendingRecording != null) || (obj.recordingFile != null) || (start == false)) {
            if (obj.pendingRecording != null) { obj.pendingRecording.push(func); } else { func(); }
            return;
        }
        obj.pendingRecording = [func];
        const now = new Date(Date.now());
        const z = webserver.common.zeroPad;
        const recFilename = 'desktopSession' + ((domain.id == '') ? '' : '-') + domain.id + '-' + now.getUTCFullYear() + '-' + z(now.getUTCMonth() + 1, 2) + '-' + z(now.getUTCDate(), 2) + '-' + z(now.getUTCHours(), 2) + '-' + z(now.getUTCMinutes(), 2) + '-' + z(now.getUTCSeconds(), 2) + '-' + obj.nodeid.split('/')[2] + '.mcrec';
        var recFullFilename;
        if (domain.sessionrecording.filepath) {
            try { server.fs.mkdirSync(domain.sessionrecording.filepath); } catch (e) { }
            recFullFilename = server.path.join(domain.sessionrecording.filepath, recFilename);
        } else {
            try { server.fs.mkdirSync(server.recordpath); } catch (e) { }
            recFullFilename = server.path.join(server.recordpath, recFilename);
        }
        server.fs.open(recFullFilename, 'w', function (err, fd) {
            const funcs = obj.pendingRecording;
            delete obj.pendingRecording;
            if ((err != null) || obj.disposed) {
                // The session ended while the file was being opened: remove the empty file
                if (err != null) { server.debug('relay', 'IPKVM: Unable to record to file: ' + recFullFilename); } else { server.fs.close(fd, function () { server.fs.unlink(recFullFilename, function () { }); }); }
                for (var i in funcs) { funcs[i](); }
                return;
            }
            server.debug('relay', 'IPKVM: Started recording to file: ' + recFullFilename);
            const dev = getDevice();
            const metadata = { magic: 'MeshCentralRelaySession', ver: 1, nodeid: obj.nodeid, meshid: obj.meshid, time: new Date().toLocaleString(), protocol: 2, devicename: dev.name, devicegroup: dev.meshname, vcodec: 'h264', ipkvm: 1 };
            obj.recordingFile = { fd: fd, text: 0, size: 0, filename: recFullFilename, queue: [], queueBytes: 0, writing: false, video: false };
            obj.recordingStart = Date.now();
            writeRecord(1, JSON.stringify(metadata));

            // Start with the screen size, then the next keyframe (or the cached GOP)
            obj.recordWaitKey = true;
            if (obj.screen != null) {
                writeRecord(2, proto.encodeScreen(obj.screen.w, obj.screen.h));
                if (obj.gop != null) { obj.recordWaitKey = false; for (var j = 0; j < obj.gop.length; j++) { recordVideo(obj.gop[j]); } }
            }
            if (obj.lastConsole.user != null) { writeRecord(2, obj.lastConsole.user); }
            if (obj.recordWaitKey) { manager.requestKeyframe(); }
            recordingKeyTimer = setInterval(function () { manager.requestKeyframe(); }, RECORDING_KEYFRAME_MS);
            updateVideoWanted();
            for (var k in funcs) { funcs[k](); }
        });
    }

    function recordData(data) { if (obj.recordingFile != null) { writeRecord(2, data); } }

    // Record a video frame. When the disk falls too far behind, video is dropped until the next keyframe.
    function recordVideo(cmd) {
        const rf = obj.recordingFile;
        if ((rf == null) || obj.recordWaitKey) return;
        if ((rf.queueBytes + cmd.length) > RECORDING_QUEUE_MAX_BYTES) { obj.recordWaitKey = true; server.debug('relay', 'IPKVM: recording writes fall behind, video dropped until the next keyframe: ' + rf.filename); return; }
        writeRecord(2, cmd);
        rf.video = true;
    }

    // Record writes are serialized so the records stay in order
    function writeRecord(type, data, func) {
        const rf = obj.recordingFile;
        if (rf == null) return;
        const len = Buffer.byteLength(data);
        rf.queue.push({ t: type, d: data, f: func, l: len });
        rf.queueBytes += len;
        if (rf.writing == false) { writeNextRecord(rf); }
    }
    function writeNextRecord(rf) {
        if (rf.queue.length == 0) { rf.writing = false; return; }
        rf.writing = true;
        const x = rf.queue.shift();
        rf.queueBytes -= x.l;
        recordingEntry(rf, x.t, 0, x.d, function () { if (x.f) { x.f(); } writeNextRecord(rf); });
    }

    function closeRecording() {
        const rf = obj.recordingFile;
        if (rf == null) return;
        if (recordingKeyTimer != null) { clearInterval(recordingKeyTimer); recordingKeyTimer = null; }
        const sessionStart = obj.startTime || obj.recordingStart;
        const sessionLength = Math.round((Date.now() - sessionStart) / 1000);
        if (anyJoined == false) {
            // Nobody joined the session (viewers left while waiting), don't keep a recording of nothing
            writeRecord(3, 'MeshCentralMCREC', function () {
                obj.recordingFile = null;
                server.fs.close(rf.fd, function () { server.fs.unlink(rf.filename, function () { }); });
                server.debug('relay', 'IPKVM: Removed empty recording: ' + rf.filename);
            });
            return;
        }
        writeRecord(3, 'MeshCentralMCREC', function () {
            obj.recordingFile = null;
            server.fs.close(rf.fd, function () {
                if (domain.sessionrecording.index && (domain.sessionrecording.index !== false)) { server.certificateOperations.acceleratorPerformOperation('indexMcRec', rf.filename); }
                const dev = getDevice();
                const basefile = server.path.basename(rf.filename);
                const event = { etype: 'relay', action: 'recording', domain: domain.id, nodeid: obj.nodeid, msgid: 146, msgArgs: [obj.id, sessionLength], msg: "Finished recording session \"" + obj.id + "\", " + sessionLength + " second(s)", filename: basefile, size: rf.size, protocol: 2, icon: 1, name: dev.name, meshid: obj.meshid, userids: obj.userIds, multiplex: true, startTime: sessionStart, lengthTime: sessionLength, meshname: dev.meshname };
                server.DispatchEvent(['*', 'recording', obj.nodeid, obj.meshid], obj, event);
                cleanUpRecordings(webserver, domain);
            });
        });
    }

    // ===== Clean up, called by the manager when the last viewer left or the device is no longer managed

    obj.dispose = function () {
        if (obj.disposed) return;
        obj.disposed = true;
        const viewers = obj.viewers;
        obj.viewers = [];
        const closedMsg = consoleMsg(TEXT_CLOSED, MSG_CLOSED);
        for (var i in viewers) {
            // Device changed or removed, or server stop: tell the viewer and log it left, then close it
            const v = viewers[i];
            logViewerLeft(v);
            if (v.ws != null) { try { v.ws.send(consoleMsg(null)); v.ws.send(closedMsg); } catch (ex) { } }
            delete v.session;
            v.close();
        }
        try { obj.translator.releaseAll(); } catch (ex) { }
        closeRecording();
        if (obj.startTime != null) {
            const secs = Math.floor((Date.now() - obj.startTime) / 1000);
            const event = { etype: 'relay', action: 'relaylog', domain: domain.id, nodeid: obj.nodeid, msgid: 147, msgArgs: [obj.id, secs], msg: "Closed desktop multiplex session \"" + obj.id + "\", " + secs + ' second(s)', protocol: 2 };
            server.DispatchEvent(['*', obj.nodeid, obj.meshid], obj, event);
            obj.startTime = null;
        }
        setDeviceSessions(null);
        obj.gop = null;
        obj.haveKey = false;
        videoSettingsCache = videoSettingsRead = null;
        manager.setVideoWanted(false);
    };

    // Apply the current device status, this starts session level recording (record everything / device group flag) once the device is connected
    obj.onStatus(manager.getStatus());

    return obj;
};
