/*
Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

// Linux parts of the clipboard module, named linux- so the server leaves them out of the windows cores
// The X11 clipboard over the X server's unix socket, for a device without xclip
var promise = require('promise');
var MAX_TEXT_BYTES = 1048576, MAX_PACKET = 2 * MAX_TEXT_BYTES, TIMEOUT_MS = 5000, IDLE_MS = 60000, RETRY_MS = 10000, MAX_SENDS = 8;
var XA_ATOM = 4, XA_INTEGER = 19, XA_STRING = 31;       // Fixed by the protocol
var ATOMS = ['CLIPBOARD', 'TARGETS', 'TIMESTAMP', 'INCR', 'UTF8_STRING', 'text/plain;charset=utf-8', 'MESH_CLIPBOARD'];
var _conn = null;
var _failed = null;     // { key, err, until } of a connection that never got ready, so a poll per second does not start a cat each time

function newPromise() { return (new promise(function (res, rej) { this._res = res; this._rej = rej; })); }
function words() { var b = Buffer.alloc(arguments.length * 4); for (var i = 0; i < arguments.length; ++i) { b.writeUInt32LE(arguments[i] >>> 0, i * 4); } return (b); }

function request(c, op, arg, body, cb)
{
    var pad = (4 - (body.length & 3)) & 3, h = Buffer.alloc(4);
    h[0] = op; h[1] = arg; h.writeUInt16LE((4 + body.length + pad) / 4, 2);
    c.seq = (c.seq + 1) & 0xFFFF;
    if (cb) { c.pending[c.seq] = cb; }
    c.sock.write(Buffer.concat([h, body, Buffer.alloc(pad)]));
}

// The cookies for this display. Read as the user, because root would also read another user's file that XAUTHORITY points at
function readCookies(xinfo, uid, num, done)
{
    var cat = xinfo.xauthority ? require('lib-finderV2').findBinary('cat') : null;      // Looked up, NixOS has no /bin/cat
    if (cat == null) { done([]); return; }
    var parts = [], bytes = 0, child = require('child_process').execFile(cat, ['cat', xinfo.xauthority], { uid: uid });
    var timer = setTimeout(function () { try { child.kill(); } catch (e) { } }, TIMEOUT_MS);
    child.stderr.on('data', function () { });
    child.stdout.on('data', function (d) { bytes += d.length; if (bytes <= 65536) { parts.push(Buffer.concat([d])); } });
    child.on('exit', function ()
    {
        try { clearTimeout(timer); } catch (e) { }
        var b = Buffer.concat(parts), p = 0, ret = [];
        var field = function () { var n = b.readUInt16BE(p), d = b.slice(p + 2, p + 2 + n); p += 2 + n; return (d); };
        try
        {
            while (p < b.length)
            {
                var family = b.readUInt16BE(p); p += 2; field();
                var n = field().toString(), name = field().toString(), data = field();
                if (((family == 256) || (family == 65535)) && (!n || (n == num)) && (name == 'MIT-MAGIC-COOKIE-1')) { ret.push(data); }
            }
        }
        catch (e) { }
        done(ret);
    });
}

// Calls cb(err, c) with the connection of this display, an open one is reused
function withConn(xinfo, uid, cb)
{
    var m = /^:([0-9]+)/.exec(xinfo.display), key = uid + xinfo.display;
    // An empty display is one that monitor-info found dead
    if (m == null) { cb(xinfo.display ? ('Not a local X display: ' + xinfo.display) : module.exports.ERR_NO_DISPLAY); return; }
    if ((_conn != null) && (_conn.key != key)) { closeConn(_conn, 'The display changed'); }
    if ((_conn == null) && (_failed != null) && (_failed.key == key) && (Date.now() < _failed.until)) { cb(_failed.err); return; }
    if (_conn != null) { _conn.lastUse = Date.now(); if (_conn.ready) { cb(null, _conn); } else { _conn.waiting.push(cb); } return; }

    var c = _conn = { key: key, path: '/tmp/.X11-unix/X' + m[1], sock: null, closed: false, ready: false, waiting: [cb], lastUse: Date.now(), watcher: null, owned: null, read: null, readSeq: 0, sends: {} };
    c.timer = setTimeout(function () { closeConn(c, 'The X display did not answer'); }, TIMEOUT_MS * 2);
    readCookies(xinfo, uid, m[1], function (list) { c.cookies = list; if (!c.closed) { openSocket(c); } });
}

function openSocket(c)
{
    var cookie = c.cookies.shift(), name = cookie ? 'MIT-MAGIC-COOKIE-1' : '';
    c.chunks = []; c.have = 0; c.need = 8; c.setup = false; c.seq = 0; c.pending = {}; c.atom = {};
    var s = c.sock = require('net').createConnection({ path: c.path, metadata: 'x11-clipboard' });
    // A socket that never connected is told apart, only that counts as no display for the caller
    var ended = function () { if (c.sock === s) { closeConn(c, c.connected ? 'The X display closed the connection' : module.exports.ERR_NO_DISPLAY); } };
    s.on('error', ended); s.on('close', ended); s.on('end', ended);
    s.on('connect', function ()
    {
        c.connected = true;
        s.on('data', function (d) { if (c.sock === s) { feed(c, d); } });
        var h = Buffer.alloc(12);
        h[0] = 0x6C;        // Little endian
        h.writeUInt16LE(11, 2); h.writeUInt16LE(name.length, 6); h.writeUInt16LE(cookie ? cookie.length : 0, 8);
        s.write(cookie ? Buffer.concat([h, Buffer.from(name), Buffer.alloc(2), cookie, Buffer.alloc((4 - (cookie.length & 3)) & 3)]) : h);
    });
}

function closeConn(c, err)
{
    if (c.closed) { return; }
    c.closed = true;
    if (_conn === c) { _conn = null; }
    _failed = c.ready ? null : { key: c.key, err: err, until: Date.now() + RETRY_MS };
    try { clearTimeout(c.timer); } catch (e) { }
    try { clearInterval(c.idle); } catch (e) { }
    if (c.read != null) { endRead(c, c.read, err); }
    if (c.writeDone) { c.writeDone(err); }
    for (var k in c.sends) { try { clearTimeout(c.sends[k].timer); } catch (e) { } }
    var s = c.sock, w = c.watcher; c.sock = null; c.watcher = null;
    if (s != null) { try { s.end(); } catch (e) { } }
    c.waiting.forEach(function (cb) { cb(err); });
    if (w != null) { w.end(err); }
}

// The display belongs to the user, so a length it sends is never trusted
function feed(c, d)
{
    c.chunks.push(Buffer.concat([d]));      // The agent reuses its memory for the next read
    c.have += d.length;
    while (!c.closed && (c.have >= c.need))
    {
        var b = (c.chunks.length == 1) ? c.chunks[0] : Buffer.concat(c.chunks), len = 32;
        if (!c.setup) { len = 8 + (b.readUInt16LE(6) * 4); }
        else if ((b[0] == 1) || ((b[0] & 0x7F) == 35)) { len = 32 + (b.readUInt32LE(4) * 4); }
        if (len > MAX_PACKET) { closeConn(c, 'Unexpected answer from the X display'); return; }
        c.chunks = [b];
        if (b.length < len) { c.need = len; return; }
        var sock = c.sock;
        c.chunks = (b.length > len) ? [b.slice(len)] : [];      // An empty rest would keep the whole packet in memory
        c.have = b.length - len; c.need = 32;
        if (c.setup) { onPacket(c, b.slice(0, len)); } else { onSetup(c, b.slice(0, len)); }
        if (c.sock !== sock) { return; }
    }
}

function onSetup(c, b)
{
    if (b[0] != 1)      // Refused, a file with old entries has more than one cookie to try
    {
        var s = c.sock; c.sock = null;
        try { s.end(); } catch (e) { }
        if (c.cookies.length > 0) { openSocket(c); } else { closeConn(c, 'The X display refused the connection'); }
        return;
    }
    c.setup = true;
    c.base = b.readUInt32LE(12);
    c.maxChunk = (b.readUInt16LE(26) * 4) - 32;
    c.root = b.readUInt32LE(40 + ((b.readUInt16LE(24) + 3) & ~3) + (b[29] * 8));
    c.win = c.base + 1;
    createWindow(c, c.win);
    ATOMS.forEach(function (n) { request(c, 16, 0, Buffer.concat([words(n.length), Buffer.from(n)]), function (r) { if (r) { c.atom[n] = r.readUInt32LE(8); } }); });
    request(c, 98, 0, Buffer.concat([words(6), Buffer.from('XFIXES')]), function (r)
    {
        if ((r == null) || (r[8] == 0)) { closeConn(c, 'The X display has no XFixes'); return; }
        c.fixesEvent = r[10];
        var op = r[9];
        request(c, op, 0, words(5, 0), function ()
        {
            request(c, op, 2, words(c.win, c.atom['CLIPBOARD'], 7));
            c.ready = true;
            try { clearTimeout(c.timer); } catch (e) { }
            c.idle = setInterval(function () { if ((c.owned == null) && (c.watcher == null) && ((Date.now() - c.lastUse) > IDLE_MS)) { closeConn(c, 'Idle'); } }, IDLE_MS / 2);
            var list = c.waiting; c.waiting = [];
            list.forEach(function (cb) { cb(null, c); });
        });
    });
}

// An input only window that reports its property changes
function createWindow(c, id) { request(c, 1, 0, words(id, c.root, 0, 0x10001, 0x20000, 0, 0x800, 0x400000)); }

function onPacket(c, b)
{
    var t = b[0] & 0x7F, r = c.read;
    if (b[0] <= 1)      // 0 is an error, it only matters to a request that waits for an answer
    {
        var seq = b.readUInt16LE(2), cb = c.pending[seq];
        if (cb) { delete c.pending[seq]; cb((b[0] == 1) ? b : null); }
    }
    else if (t == 28)   // PropertyNotify
    {
        var win = b.readUInt32LE(4), prop = b.readUInt32LE(8), send = c.sends[win + ':' + prop];
        if (b[16] == 1) { if (send) { sendNext(c, send); } }
        else if ((r != null) && r.incr && (win == r.win)) { fetch(c, r); }
    }
    else if (t == 29)   // SelectionClear. During a write it can still be about the previous text, the owner the write asks for then decides
    {
        if ((b.readUInt32LE(8) == c.win) && !c.writeDone) { c.owned = null; }
    }
    else if (t == 30) { serve(c, b); }                                          // SelectionRequest
    else if (t == 31)   // SelectionNotify
    {
        if ((r == null) || (b.readUInt32LE(8) != r.win) || (b.readUInt32LE(16) != r.target)) { return; }
        if (b.readUInt32LE(20) != 0) { fetch(c, r); }
        else if (r.target != XA_STRING) { r.target = XA_STRING; convert(c, r); }
        else { endRead(c, r); }     // Empty, or no text in it
    }
    else if (t == c.fixesEvent)
    {
        if ((c.owned != null) && (b.readUInt32LE(8) == c.win)) { c.owned.time = b.readUInt32LE(20); }
        if (c.watcher != null) { c.watcher.change(); }
    }
}

function read(xinfo, uid)
{
    var ret = newPromise();
    withConn(xinfo, uid, function (err, c)
    {
        if (err) { ret._rej(err); return; }
        if (c.owned != null) { ret._res(c.owned.text); return; }
        if (c.read != null) { c.read.wait.push(ret); return; }
        // A window per read, so a late answer to an ended read finds its window gone
        var r = c.read = { win: c.base + 2 + (c.readSeq++ % 1000), target: c.atom['UTF8_STRING'], incr: false, parts: [], bytes: 0, wait: [ret] };
        r.timer = setTimeout(function () { endRead(c, r, 'The program that holds the clipboard did not answer'); }, TIMEOUT_MS);
        createWindow(c, r.win);
        convert(c, r);
    });
    return (ret);
}

function convert(c, r) { request(c, 24, 0, words(r.win, c.atom['CLIPBOARD'], r.target, c.atom['MESH_CLIPBOARD'], 0)); }

// Takes the property and deletes it, which asks an INCR owner for the next part
function fetch(c, r)
{
    request(c, 20, 1, words(r.win, c.atom['MESH_CLIPBOARD'], 0, 0, (MAX_TEXT_BYTES / 4) + 1), function (b)
    {
        if (c.read !== r) { return; }
        if (b == null) { endRead(c, r, 'The clipboard could not be read'); return; }
        if (b.readUInt32LE(8) == c.atom['INCR']) { r.incr = true; return; }
        var n = (b[1] == 8) ? b.readUInt32LE(16) : 0;
        r.bytes += n;
        if ((b.readUInt32LE(12) > 0) || (r.bytes > MAX_TEXT_BYTES)) { endRead(c, r, module.exports.ERR_TOO_LARGE); return; }
        if (n > 0) { r.parts.push(b.slice(32, 32 + n)); }
        if (!r.incr || (n == 0)) { endRead(c, r); }
    });
}

function endRead(c, r, err)
{
    c.read = null;
    try { clearTimeout(r.timer); } catch (e) { }
    if (!c.closed) { request(c, 4, 0, words(r.win)); }
    var txt = err ? null : toText(Buffer.concat(r.parts), r.target == XA_STRING);
    r.wait.forEach(function (p) { if (err) { p._rej(err); } else { p._res(txt); } });
}

// Drops NUL bytes. The agent's toString() stops at the first one, so the length of what it returns tells where that is
function toText(b, latin1)
{
    if (latin1) { b = latin1ToUtf8(b); }
    var s = b.toString();       // null for an empty buffer
    if (s == null) { return (''); }
    if (Buffer.from(s).length == b.length) { return (s); }

    var parts = [], at = 0;
    while (at < b.length)
    {
        s = b.slice(at).toString();
        if (s) { parts.push(s); at += Buffer.from(s).length; }
        ++at;                   // The NUL itself
    }
    return (parts.join(''));
}

// STRING is Latin-1, every byte above 127 becomes two bytes in UTF-8
function latin1ToUtf8(b)
{
    var out = Buffer.alloc(b.length * 2), n = 0;
    for (var i = 0; i < b.length; ++i) { if (b[i] < 128) { out[n++] = b[i]; } else { out[n++] = 0xC0 | (b[i] >> 6); out[n++] = 0x80 | (b[i] & 0x3F); } }
    return (out.slice(0, n));
}

function write(xinfo, uid, txt)
{
    var ret = newPromise();
    withConn(xinfo, uid, function (err, c)
    {
        if (err) { ret._rej(err); return; }
        if (c.writeDone) { c.writeDone('Replaced by a newer text'); }
        var data = Buffer.from(txt), o = c.owned = { text: txt, data: data, ascii: (data.length == txt.length), time: 0 };
        var done = c.writeDone = function (e)
        {
            try { clearTimeout(timer); } catch (ex) { }     // clearTimeout() throws when the firing timer itself ended the write
            if (c.writeDone === done) { c.writeDone = null; }
            if (e) { ret._rej(e); } else { ret._res(); }
        };
        // Only the X display answers a write, so one that stays silent is closed. That also ends this write
        var timer = setTimeout(function () { closeConn(c, 'The X display did not answer'); }, TIMEOUT_MS);
        request(c, 22, 0, words(c.win, c.atom['CLIPBOARD'], 0));
        request(c, 23, 0, words(c.atom['CLIPBOARD']), function (b)
        {
            if (c.writeDone !== done) { return; }
            if ((b != null) && (b.readUInt32LE(8) == c.win)) { done(); return; }
            if (c.owned === o) { c.owned = null; }
            done('The X display did not accept the text');
        });
    });
    return (ret);
}

function setProperty(c, win, prop, type, format, data) { request(c, 18, 0, Buffer.concat([words(win, prop, type, format, data.length / (format / 8)), data])); }

// Another program pastes
function serve(c, b)
{
    var time = b.readUInt32LE(4), win = b.readUInt32LE(12), sel = b.readUInt32LE(16), target = b.readUInt32LE(20), prop = b.readUInt32LE(24) || target;
    var o = c.owned, a = c.atom, utf8 = a['UTF8_STRING'], mime = a['text/plain;charset=utf-8'], ok = false;
    if ((o != null) && (sel == a['CLIPBOARD']))
    {
        ok = true;
        if (target == a['TARGETS'])
        {
            var list = [a['TARGETS'], a['TIMESTAMP'], utf8, mime];
            if (o.ascii) { list.push(XA_STRING); }      // UTF-8 and Latin-1 are the same bytes then
            setProperty(c, win, prop, XA_ATOM, 32, words.apply(null, list));
        }
        else if (target == a['TIMESTAMP']) { setProperty(c, win, prop, XA_INTEGER, 32, words(o.time)); }
        else if ((target == utf8) || (target == mime) || (o.ascii && (target == XA_STRING)))
        {
            if (o.data.length <= c.maxChunk) { setProperty(c, win, prop, target, 8, o.data); }
            else { ok = sendStart(c, win, prop, target, o.data); }
        }
        else { ok = false; }
    }
    request(c, 25, 0, Buffer.concat([words(win, 0), words(31, time, win, sel, target, ok ? prop : 0, 0, 0)]));
}

// A text larger than one request goes in parts, each one after the other program deleted the previous
function sendStart(c, win, prop, type, data)
{
    var key = win + ':' + prop;
    if ((c.sends[key] != null) || (Object.keys(c.sends).length >= MAX_SENDS)) { return (false); }
    var s = c.sends[key] = { key: key, win: win, prop: prop, type: type, data: data, at: 0, timer: null };
    s.timer = setTimeout(function () { sendEnd(c, s); }, TIMEOUT_MS);
    request(c, 2, 0, words(win, 0x800, 0x400000));
    setProperty(c, win, prop, c.atom['INCR'], 32, words(data.length));
    return (true);
}

function sendNext(c, s)
{
    var part = s.data.slice(s.at, s.at + c.maxChunk);
    s.at += part.length;
    setProperty(c, s.win, s.prop, s.type, 8, part);     // An empty part ends it
    try { clearTimeout(s.timer); } catch (e) { }
    if (part.length == 0) { sendEnd(c, s); } else { s.timer = setTimeout(function () { sendEnd(c, s); }, TIMEOUT_MS); }
}

function sendEnd(c, s) { delete c.sends[s.key]; if (!c.closed) { request(c, 2, 0, words(s.win, 0x800, 0)); } }

// w has ready(), change() and end(err)
function watch(xinfo, uid, w) { withConn(xinfo, uid, function (err, c) { if (w.stopped) { return; } if (err) { w.end(err); } else { c.watcher = w; w.ready(); } }); }
// Marked as stopped, so one that still waits for its connection is not attached when that gets ready
function unwatch(w) { w.stopped = true; if ((_conn != null) && (_conn.watcher === w)) { _conn.watcher = null; } }
// A login or logout. An owned text stays, any login on the device ends up here and the X server closes the connection itself when its session ends
function reset()
{
    if ((_conn != null) && (_conn.owned == null)) { closeConn(_conn, 'The session changed'); }
    _failed = null;
}

// The install of xclip or wl-clipboard with the device's package manager, for the install button of the clipboard dialog
var INSTALL_NOTICE_MS = 120000;     // After this long the page is told the install still runs. The package manager is never killed, that can break the device's package state
var INSTALL_OUTPUT_KEEP = 2048;
var INSTALL_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
var _install = null;                // { pkg, child } while a package manager runs, one install at a time
// Matched on ID and ID_LIKE of /etc/os-release, because a device can have a second package manager, like dnf on Debian
var PKG_MANAGERS = [
    { bin: 'apt-get', ids: ['debian', 'ubuntu'], argv: ['install', '-y', '-o', 'DPkg::Lock::Timeout=60'], refresh: ['update'] },
    { bin: 'dnf', ids: ['fedora', 'rhel', 'centos'], argv: ['install', '-y'] },
    { bin: 'yum', ids: ['fedora', 'rhel', 'centos'], argv: ['install', '-y'] },
    { bin: 'zypper', ids: ['suse', 'opensuse'], argv: ['--non-interactive', 'install'] },
    { bin: 'pacman', ids: ['arch'], argv: ['-S', '--needed', '--noconfirm'] },
    { bin: 'apk', ids: ['alpine'], argv: ['add'] }
];

// ID and ID_LIKE of /etc/os-release as lowercase names, empty when the file can't be read
function osReleaseIds()
{
    var ids = [];
    try
    {
        var lines = require('fs').readFileSync('/etc/os-release').toString().split('\n');
        for (var i = 0; i < lines.length; ++i)
        {
            var m = /^(ID|ID_LIKE)=["']?([^"'\r]*)/.exec(lines[i]);
            if (m != null) { ids = ids.concat(m[2].toLowerCase().split(' ')); }
        }
    }
    catch (e) { }
    return (ids);
}

// The first package manager that fits the distribution, otherwise the first one found, null without any
function pickPackageManager()
{
    var ids = osReleaseIds(), first = null, findBinary = require('lib-finderV2').findBinary;
    for (var i = 0; i < PKG_MANAGERS.length; ++i)
    {
        var path = findBinary(PKG_MANAGERS[i].bin);
        if (path == null) { continue; }
        var pm = { path: path, def: PKG_MANAGERS[i] };
        for (var n = 0; n < pm.def.ids.length; ++n) { if (ids.indexOf(pm.def.ids[n]) >= 0) { return (pm); } }
        if (first == null) { first = pm; }
    }
    return (first);
}

// The agent starts a child with its signals blocked, and an install script run by dash then never returns from wait.
// env --default-signal clears that (coreutils 8.31 or later). Otherwise dash clears it for a program it starts itself, exit $? keeps it from using exec.
var CLEAN_START = 'if env --default-signal true 2>/dev/null; then exec env --default-signal "$0" "$@"; fi; "$0" "$@"; exit $?';

// Started with its own environment, the agent's is not passed on.
// done(code, output) at the exit, output is the end of what the package manager printed.
function installRun(pm, args, done)
{
    var env = { PATH: INSTALL_PATH, LANG: 'C', DEBIAN_FRONTEND: 'noninteractive', NEEDRESTART_SUSPEND: '1' };
    var child = require('child_process').execFile('/bin/sh', ['sh', '-c', CLEAN_START, pm.path].concat(args), { env: env });
    child.out = '';
    var keep = function (c) { var s = c.toString(); if (s) { child.out = (child.out + s).slice(-INSTALL_OUTPUT_KEEP); } };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('exit', function (code) { done(code, this.out); });
    try { child.stdin.end(); } catch (e) { }    // A question from the package manager then fails at once
    return (child);
}

// clipboard.js checked the rights and the package name before. found() tells whether the tool is there, answer(err, output) goes to the page
function install(data, host, found, answer)
{
    var pkg = data.pkg;
    if (_install != null) { answer(_install.pkg + ' is being installed'); return; }
    var pm = pickPackageManager();
    if (pm == null) { answer('no supported package manager found on the device'); return; }

    host.log(178, [pkg, pm.def.bin], 'Installing clipboard package ' + pkg + ' with ' + pm.def.bin, data);
    _install = { pkg: pkg, child: null };
    var args = pm.def.argv.concat([pkg]), refreshed = (pm.def.refresh == null);
    var late = setTimeout(function () { late = null; answer('the install of ' + pkg + ' is still running, try the clipboard again later'); }, INSTALL_NOTICE_MS);
    var finish = function (code, out)
    {
        // apt-get fails on a package list that is empty or old, so it gets one update and a second try
        if (!refreshed && !found()) { refreshed = true; step(pm.def.refresh, function () { step(args, finish); }); return; }
        _install = null;
        if (late != null) { try { clearTimeout(late); } catch (e) { } }
        if (found()) { answer(); return; }
        host.log(179, [pkg, pm.def.bin], 'Failed to install clipboard package ' + pkg + ' with ' + pm.def.bin, data);
        answer(pm.def.bin + ' could not install ' + pkg + ' (exit code ' + code + ')', out);
    };
    // A package manager that cannot be started ends the install like one that failed
    var step = function (a, next) { try { _install.child = installRun(pm, a, next); } catch (ex) { refreshed = true; finish(null, String(ex)); } };
    step(args, finish);
}

module.exports = { read: read, write: write, watch: watch, unwatch: unwatch, reset: reset, install: install, ERR_TOO_LARGE: 'too large', ERR_NO_DISPLAY: 'The X display cannot be reached' };
