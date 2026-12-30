/**
* @description MeshCentral automatic device tags
* @license Apache-2.0
* @version v0.0.1
*/

/*jslint node: true */
/*jshint node: true */
/*jshint strict:false */
/*jshint -W097 */
/*jshint esversion: 6 */
"use strict";

// Generates device tags from rules in the domain's "autoTags" config section.
//
// A rule reads values from the device and turns them into tags with a template, for example "SN:{hardware.identifiers.bios_serial}".
// It can be limited with a condition ("if"), expanded over an array ("forEach") and given a color.
// Values come from the node document (a whitelist of fields), its group, the system information document the agent sends,
// and "collectors": probes the server asks the agent to run, such as reading a key from an INI file or a registry value.
//
// Config keys are lowercased when the config is loaded, so this file reads every config key in lowercase.
// Values (paths, patterns, templates) keep their case, and paths are matched case-insensitively.
//
// Tags this module adds are remembered in node.autotags, so they can be removed again when they stop applying
// without touching tags that someone set by hand.

const MAX_TAG_LENGTH = 63;          // meshuser.js only accepts tags shorter than 64 characters
const MAX_TAGS_PER_DEVICE = 100;    // cap on tags generated for one device, so a forEach over a big array can't flood the node
const MAX_FOREACH_ITEMS = 100;
const MAX_COLLECTORS = 32;
const MAX_COLLECTOR_PATHS = 10;
const MAX_COLLECTED_VALUE = 1024;
const COLLECTOR_TYPES = ['ini', 'regex', 'dir', 'fileinfo', 'fileversion', 'registry', 'env'];
const DEFAULT_COLLECT_INTERVAL = 60;  // minutes
const MAX_COLLECT_INTERVAL = 10080;   // one week, in minutes

// Node fields rules can read. A whitelist, so secrets kept on the node (Intel AMT passwords, push messaging tokens,
// saved SSH/RDP/VNC credentials) can never be copied into a tag that every viewer of the device can see.
const NODE_FIELDS = ['name', 'rname', 'desc', 'host', 'osdesc', 'ip', 'defaultRouteIp', 'defaultRouteIp6', 'icon', 'av', 'wsc', 'lsc', 'pr', 'defender', 'lastbootuptime', 'idletime', 'users', 'lusers', 'upnusers', 'winact', 'mtype'];
const AGENT_FIELDS = ['ver', 'id', 'caps', 'core', 'tag', 'root'];
const INTELAMT_FIELDS = ['ver', 'sku', 'state', 'flags', 'uuid', 'tag', 'realm'];

// Keys never read from the system information document. BitLocker recovery keys live under these.
const BLOCKED_KEYS = ['bitlocker', 'recoverypassword'];

// Named colors a config can use instead of a hex value.
const NAMED_COLORS = { red: '#d9534f', orange: '#f0ad4e', yellow: '#f7dc6f', green: '#5cb85c', teal: '#20c997', blue: '#428bca', purple: '#8e44ad', pink: '#e83e8c', gray: '#999999', grey: '#999999', black: '#333333', white: '#ffffff' };

const compiledCache = new WeakMap(); // domain object -> compiled config, or false when there is nothing to compile

// --- Paths ---------------------------------------------------------------

// "hardware.windows.memory[0].Capacity" -> ['hardware', 'windows', 'memory', '0', 'Capacity']
function parsePath(path) {
    if ((typeof path != 'string') || (path.trim().length == 0)) { throw new Error('empty field path'); }
    const segs = path.trim().replace(/\[(\d+)\]/g, '.$1').split('.');
    for (const s of segs) { if (s.length == 0) { throw new Error('invalid field path "' + path + '"'); } }
    return segs;
}

// Find a key in an object, exact match first, then ignoring case.
function findKey(o, key) {
    if (Object.prototype.hasOwnProperty.call(o, key)) return key;
    const lk = key.toLowerCase();
    for (const k of Object.keys(o)) { if (k.toLowerCase() == lk) return k; }
    return undefined;
}

function resolve(root, segs) {
    var o = root;
    for (const s of segs) {
        if ((o == null) || (typeof o != 'object')) return undefined;
        if (BLOCKED_KEYS.indexOf(s.toLowerCase()) >= 0) return undefined;
        const k = findKey(o, s);
        if (k === undefined) return undefined;
        o = o[k];
    }
    return o;
}

// Deep copy without the blocked keys.
function safeClone(v) {
    if ((v == null) || (typeof v != 'object')) return v;
    if (Array.isArray(v)) return v.map(safeClone);
    const r = {};
    for (const k of Object.keys(v)) { if (BLOCKED_KEYS.indexOf(k.toLowerCase()) == -1) { r[k] = safeClone(v[k]); } }
    return r;
}

// --- Values ----------------------------------------------------------------

function isEmpty(v) { return (v === undefined) || (v === null) || (v === '') || (Array.isArray(v) && (v.length == 0)); }

// Turn a value into tag text. Arrays are joined with spaces, objects can't be shown.
function toText(v) {
    if (isEmpty(v)) return null;
    if (Array.isArray(v)) { const a = v.map(toText).filter(function (x) { return x != null; }); return (a.length == 0) ? null : a.join(' '); }
    if (typeof v == 'object') return null;
    return String(v);
}

// Read a time as milliseconds: a number (ms, or seconds when it is too small to be ms), "YYYYMMDD", month-day-year with
// spaces, slashes, dashes or dots ("11 12 2026", "11/12/2026", US order),
// "YYYY-MM-DD", or anything else Date can parse.
function toTime(v) {
    if (typeof v == 'number') { return (v < 100000000000) ? (v * 1000) : v; }
    if (typeof v != 'string') return NaN;
    const s = v.trim();
    var m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (m) { return new Date(parseInt(m[1]), parseInt(m[2]) - 1, parseInt(m[3])).getTime(); }
    m = /^(\d{1,2})[\s\/\-.]+(\d{1,2})[\s\/\-.]+(\d{4})$/.exec(s);
    if (m) { return new Date(parseInt(m[3]), parseInt(m[1]) - 1, parseInt(m[2])).getTime(); }
    m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s); // Date.parse would read this as UTC midnight, which is the day before west of UTC
    if (m) { return new Date(parseInt(m[1]), parseInt(m[2]) - 1, parseInt(m[3])).getTime(); }
    if (/^\d+$/.test(s)) { return toTime(parseInt(s)); }
    return Date.parse(s);
}

function pad2(n) { return ((n < 10) ? '0' : '') + n; }

// A date without a time ("20261112", "11 12 2026", "2026-11-12") as local midnight, or null for anything else
function dateOnly(v) {
    if (typeof v != 'string') return null;
    const s = v.trim();
    var m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (m) return new Date(parseInt(m[1]), parseInt(m[2]) - 1, parseInt(m[3]));
    m = /^(\d{1,2})[\s\/\-.]+(\d{1,2})[\s\/\-.]+(\d{4})$/.exec(s);
    if (m) return new Date(parseInt(m[3]), parseInt(m[1]) - 1, parseInt(m[2]));
    m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
    if (m) return new Date(parseInt(m[1]), parseInt(m[2]) - 1, parseInt(m[3]));
    return null;
}

// How many days ago a value was. A plain date counts calendar days (today 0, yesterday 1), so "olderThanDays": 1 means
// "not today or yesterday" whatever the time of day; a timestamp counts elapsed time.
function ageInDays(v) {
    const d = dateOnly(v);
    if (d != null) { const today = new Date(); today.setHours(0, 0, 0, 0); return Math.round((today.getTime() - d.getTime()) / 86400000); }
    const t = toTime(v);
    return isNaN(t) ? NaN : ((Date.now() - t) / 86400000);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// Format a date with YYYY, YY, MMM (Nov), MM, M, DD, D and ddd (Thu). Anything else is copied as is.
function formatDate(t, fmt) {
    const d = new Date(t);
    const tokens = { YYYY: String(d.getFullYear()), YY: String(d.getFullYear()).substring(2), MMM: MONTHS[d.getMonth()], MM: pad2(d.getMonth() + 1), M: String(d.getMonth() + 1), DD: pad2(d.getDate()), D: String(d.getDate()), ddd: WEEKDAYS[d.getDay()] };
    return fmt.replace(/YYYY|YY|MMM|MM|M|DD|D|ddd/g, function (x) { return tokens[x]; });
}

// Equality that ignores case for text and lets "1" match 1 and "true" match true, since config values and agent values
// don't always agree on types.
function looseEquals(a, b) {
    if ((a == null) || (b == null)) return (a == null) && (b == null);
    if ((typeof a == 'string') || (typeof b == 'string')) { return String(a).toLowerCase() === String(b).toLowerCase(); }
    return a === b;
}

// "19.1.120.0", "v19.1 build 120" -> [19, 1, 120, 0] / [19, 1, 120]: the numbers in a version, or null when there are none.
function parseVersion(v) {
    const t = toText(v);
    if (t == null) return null;
    const m = t.match(/\d+/g);
    return (m == null) ? null : m.map(function (x) { return parseInt(x, 10); });
}

// Compare versions part by part, missing parts counting as 0, so "19.10" > "19.9" and "19.1" == "19.1.0.0".
function compareVersions(a, b) {
    for (var i = 0; i < Math.max(a.length, b.length); i++) {
        const x = (i < a.length) ? a[i] : 0, y = (i < b.length) ? b[i] : 0;
        if (x != y) return (x < y) ? -1 : 1;
    }
    return 0;
}

// --- Templates -----------------------------------------------------------

// Filters run left to right on a placeholder's value: {path|filter|filter:arg}.
const FILTERS = {
    upper: function (v) { const t = toText(v); return (t == null) ? null : t.toUpperCase(); },
    lower: function (v) { const t = toText(v); return (t == null) ? null : t.toLowerCase(); },
    trim: function (v) { const t = toText(v); return (t == null) ? null : t.trim(); },
    default: function (v, arg) { return isEmpty(v) ? arg : v; },
    truncate: function (v, arg) { const t = toText(v), n = parseInt(arg); return ((t == null) || isNaN(n)) ? t : t.substring(0, n); },
    replace: function (v, arg) {
        const t = toText(v); if (t == null) return null;
        const i = arg.indexOf(':'); const find = (i >= 0) ? arg.substring(0, i) : arg; const repl = (i >= 0) ? arg.substring(i + 1) : '';
        return (find.length == 0) ? t : t.split(find).join(repl);
    },
    split: function (v, arg) {
        const t = toText(v); if (t == null) return null;
        const i = arg.lastIndexOf(':'); if (i < 0) return t;
        const parts = t.split(arg.substring(0, i)); var n = parseInt(arg.substring(i + 1)); if (isNaN(n)) return null;
        if (n < 0) { n = parts.length + n; }
        return parts[n];
    },
    regex: function (v, arg, f) {
        const t = toText(v); if (t == null) return null;
        const m = f.re.exec(t); if (m == null) return null;
        return (m.length > 1) ? m[1] : m[0];
    },
    first: function (v) { return Array.isArray(v) ? v[0] : v; },
    last: function (v) { return Array.isArray(v) ? v[v.length - 1] : v; },
    count: function (v) { return Array.isArray(v) ? v.length : ((v && (typeof v == 'object')) ? Object.keys(v).length : (isEmpty(v) ? 0 : 1)); },
    join: function (v, arg) { return Array.isArray(v) ? v.map(toText).filter(function (x) { return x != null; }).join(arg || ' ') : v; },
    date: function (v, arg) { const t = toTime(v); return isNaN(t) ? null : formatDate(t, arg || 'YYYY-MM-DD'); },
    days: function (v) { const a = ageInDays(v); return isNaN(a) ? null : Math.floor(a); },
    version: function (v, arg) { const p = parseVersion(v), n = parseInt(arg); if (p == null) return null; return (isNaN(n) || (n < 1)) ? p.join('.') : p.slice(0, n).join('.'); } // version:2 -> "19.1"
};

function compileFilter(text) {
    const i = text.indexOf(':');
    const name = ((i >= 0) ? text.substring(0, i) : text).trim().toLowerCase();
    const arg = (i >= 0) ? text.substring(i + 1) : '';
    if (FILTERS[name] == null) { throw new Error('unknown filter "' + name + '"'); }
    const f = { name: name, arg: arg, fn: FILTERS[name] };
    if (name == 'regex') { f.re = new RegExp(arg, 'i'); }
    return f;
}

// "SN:{hardware.identifiers.bios_serial|upper}" -> list of literal strings and placeholders. "{{" and "}}" are literal braces.
function compileTemplate(text, paths) {
    if (typeof text != 'string') { throw new Error('tag must be a string'); }
    const parts = [];
    var lit = '', i = 0;
    while (i < text.length) {
        const c = text[i];
        if ((c == '{') && (text[i + 1] == '{')) { lit += '{'; i += 2; continue; }
        if ((c == '}') && (text[i + 1] == '}')) { lit += '}'; i += 2; continue; }
        if (c == '{') {
            const end = text.indexOf('}', i);
            if (end < 0) { throw new Error('unclosed "{" in "' + text + '"'); }
            const pieces = text.substring(i + 1, end).split('|');
            const segs = parsePath(pieces[0]);
            paths.push(segs);
            if (lit.length > 0) { parts.push(lit); lit = ''; }
            parts.push({ segs: segs, filters: pieces.slice(1).map(compileFilter) });
            i = end + 1;
            continue;
        }
        lit += c; i++;
    }
    if (lit.length > 0) { parts.push(lit); }
    return parts;
}

// Returns the tag text, or null when a placeholder has no value (so "SN:" is not created on a device with no serial number).
function renderTemplate(parts, ctx) {
    var out = '';
    for (const p of parts) {
        if (typeof p == 'string') { out += p; continue; }
        var v = resolve(ctx, p.segs);
        for (const f of p.filters) { v = f.fn(v, f.arg, f); }
        const t = toText(v);
        if (t == null) return null;
        out += t;
    }
    return out;
}

// --- Conditions ----------------------------------------------------------

const CONDITION_OPS = ['equals', 'notequals', 'in', 'notin', 'contains', 'matches', 'exists', 'gt', 'gte', 'lt', 'lte', 'olderthandays', 'newerthandays', 'olderthanhours', 'newerthanhours', 'versionlt', 'versionlte', 'versiongt', 'versiongte', 'versioneq'];

function compileCondition(c, paths) {
    if (c == null) return null;
    if (Array.isArray(c)) { return { all: c.map(function (x) { return compileCondition(x, paths); }) }; }
    if (typeof c != 'object') { throw new Error('condition must be an object'); }
    if (c.all != null) { if (!Array.isArray(c.all)) { throw new Error('"all" must be an array'); } return { all: c.all.map(function (x) { return compileCondition(x, paths); }) }; }
    if (c.any != null) { if (!Array.isArray(c.any)) { throw new Error('"any" must be an array'); } return { any: c.any.map(function (x) { return compileCondition(x, paths); }) }; }
    if (c.not != null) { return { not: compileCondition(c.not, paths) }; }
    checkKeys(c, ['field', 'comment'].concat(CONDITION_OPS), 'condition');
    const segs = parsePath(c.field);
    paths.push(segs);
    const ops = [];
    for (const op of CONDITION_OPS) {
        if (c[op] === undefined) continue;
        const o = { op: op, value: c[op] };
        if (op == 'matches') { o.re = new RegExp(String(c[op]), 'i'); }
        if (((op == 'in') || (op == 'notin')) && !Array.isArray(c[op])) { throw new Error('"' + op + '" needs an array'); }
        if (op.startsWith('version')) { o.version = parseVersion(c[op]); if (o.version == null) { throw new Error('"' + op + '" needs a version, such as "19.1"'); } }
        ops.push(o);
    }
    if (ops.length == 0) { throw new Error('condition on "' + c.field + '" has no test (' + CONDITION_OPS.join(', ') + ')'); }
    return { segs: segs, ops: ops };
}

// An array value passes a test when any of its elements does, so "users contains bob" and "av matches defender" work.
function anyOf(v, test) { return Array.isArray(v) ? v.some(test) : test(v); }

function testOp(o, v) {
    switch (o.op) {
        case 'exists': return (!isEmpty(v)) === (o.value !== false);
        case 'equals': return anyOf(v, function (x) { return looseEquals(x, o.value); });
        case 'notequals': return !anyOf(v, function (x) { return looseEquals(x, o.value); });
        case 'in': return anyOf(v, function (x) { return o.value.some(function (y) { return looseEquals(x, y); }); });
        case 'notin': return !anyOf(v, function (x) { return o.value.some(function (y) { return looseEquals(x, y); }); });
        case 'contains': {
            if (Array.isArray(v)) { return v.some(function (x) { return looseEquals(x, o.value); }); }
            const t = toText(v); return (t != null) && (t.toLowerCase().indexOf(String(o.value).toLowerCase()) >= 0);
        }
        case 'matches': return anyOf(v, function (x) { const t = toText(x); return (t != null) && o.re.test(t); });
        case 'gt': case 'gte': case 'lt': case 'lte': {
            const a = Number(v), b = Number(o.value);
            if (isEmpty(v) || isNaN(a) || isNaN(b)) return false;
            return (o.op == 'gt') ? (a > b) : (o.op == 'gte') ? (a >= b) : (o.op == 'lt') ? (a < b) : (a <= b);
        }
        case 'versionlt': case 'versionlte': case 'versiongt': case 'versiongte': case 'versioneq': {
            const p = parseVersion(v);
            if (p == null) return false;
            const d = compareVersions(p, o.version);
            return (o.op == 'versionlt') ? (d < 0) : (o.op == 'versionlte') ? (d <= 0) : (o.op == 'versiongt') ? (d > 0) : (o.op == 'versiongte') ? (d >= 0) : (d == 0);
        }
        case 'olderthanhours': case 'newerthanhours': {
            // Elapsed hours; a plain date counts from its local midnight
            const d = dateOnly(v), t = (d != null) ? d.getTime() : toTime(v), hours = Number(o.value);
            if (isNaN(t) || isNaN(hours)) return false;
            const age = (Date.now() - t) / 3600000;
            return (o.op == 'olderthanhours') ? (age > hours) : (age < hours);
        }
        case 'olderthandays': case 'newerthandays': {
            const age = ageInDays(v), days = Number(o.value);
            if (isNaN(age) || isNaN(days)) return false;
            return (o.op == 'olderthandays') ? (age > days) : (age < days);
        }
    }
    return false;
}

function testCondition(c, ctx) {
    if (c == null) return true;
    if (c.all) return c.all.every(function (x) { return testCondition(x, ctx); });
    if (c.any) return c.any.some(function (x) { return testCondition(x, ctx); });
    if (c.not) return !testCondition(c.not, ctx);
    const v = resolve(ctx, c.segs);
    return c.ops.every(function (o) { return testOp(o, v); });
}

// --- Colors --------------------------------------------------------------

// Returns "#rrggbb", or null. Only hex or a known name gets through, so a color can't inject CSS into the page.
function normalizeColor(c) {
    if (typeof c != 'string') return null;
    c = c.trim().toLowerCase();
    if (NAMED_COLORS[c]) return NAMED_COLORS[c];
    if (/^#[0-9a-f]{6}$/.test(c)) return c;
    if (/^#[0-9a-f]{3}$/.test(c)) return '#' + c[1] + c[1] + c[2] + c[2] + c[3] + c[3];
    return null;
}

// --- Collectors ----------------------------------------------------------

function compileCollector(name, c) {
    if (!/^[a-z0-9_\-]{1,32}$/.test(name)) { throw new Error('collector name must be 1 to 32 letters, digits, "_" or "-"'); }
    if ((c == null) || (typeof c != 'object') || Array.isArray(c)) { throw new Error('collector must be an object'); }
    checkKeys(c, ['type', 'path', 'section', 'key', 'pattern', 'match', 'pick', 'property', 'name', 'interval', 'comment'], 'collector');
    const type = String(c.type || '').toLowerCase();
    if (COLLECTOR_TYPES.indexOf(type) == -1) { throw new Error('collector type must be one of ' + COLLECTOR_TYPES.join(', ')); }
    const r = { type: type };
    const str = function (k, max, required) {
        if (c[k] == null) { if (required) { throw new Error('collector of type "' + type + '" needs "' + k + '"'); } return; }
        if ((typeof c[k] != 'string') || (c[k].length > max)) { throw new Error('"' + k + '" must be a string of at most ' + max + ' characters'); }
        r[k] = c[k];
    };
    if (type == 'env') { str('name', 256, true); }
    else if (Array.isArray(c.path)) {
        // Several places the file can be (BoH or FoH installs, older or newer versions): tried in order, the first value found wins.
        if ((c.path.length == 0) || (c.path.length > MAX_COLLECTOR_PATHS)) { throw new Error('"path" list must have 1 to ' + MAX_COLLECTOR_PATHS + ' entries'); }
        for (const x of c.path) { if ((typeof x != 'string') || (x.length == 0) || (x.length > 1024)) { throw new Error('each "path" must be a string of at most 1024 characters'); } }
        r.path = c.path.slice();
    } else { str('path', 1024, true); }
    if (type == 'ini') { str('section', 256, false); str('key', 256, true); }
    if (type == 'regex') { str('pattern', 1024, true); new RegExp(r.pattern); }
    if (type == 'dir') {
        str('match', 1024, false); if (r.match != null) { new RegExp(r.match); }
        str('pick', 16, false); r.pick = (r.pick || 'last').toLowerCase();
        if (['first', 'last', 'newest', 'oldest', 'count'].indexOf(r.pick) == -1) { throw new Error('"pick" must be first, last, newest, oldest or count'); }
    }
    if (type == 'fileinfo') { str('property', 16, false); r.property = (r.property || 'exists').toLowerCase(); if (['exists', 'size', 'mtime'].indexOf(r.property) == -1) { throw new Error('"property" must be exists, size or mtime'); } }
    if (type == 'fileversion') { str('property', 16, false); r.property = (r.property || 'file').toLowerCase(); if (['file', 'product'].indexOf(r.property) == -1) { throw new Error('"property" must be file or product'); } }
    if (type == 'registry') { str('key', 256, false); }
    var interval = (c.interval == null) ? DEFAULT_COLLECT_INTERVAL : Number(c.interval);
    if (isNaN(interval) || (interval < 1)) { throw new Error('"interval" must be at least 1 (minutes)'); }
    r.interval = Math.min(Math.floor(interval), MAX_COLLECT_INTERVAL);
    return r;
}

// --- Compile -------------------------------------------------------------

// Copy with every key in lowercase, the way config.json keys arrive. Settings made in the web UI keep the case they were
// typed in ("forEach", "olderThanDays"), so everything is compiled from a lowercased copy.
function lowerKeys(v) {
    if ((v == null) || (typeof v != 'object')) return v;
    if (Array.isArray(v)) return v.map(lowerKeys);
    const r = {};
    for (const k of Object.keys(v)) { r[k.toLowerCase()] = lowerKeys(v[k]); }
    return r;
}

function checkKeys(o, known, what) {
    for (const k of Object.keys(o)) { if (known.indexOf(k) == -1) { throw new Error('unknown setting "' + k + '" in ' + what); } }
}

const TOP_KEYS = ['enabled', 'rules', 'colors', 'desktoptags', 'collect', 'uicollectors', 'sort', 'manualtags', 'comment'];
const RULE_KEYS = ['tag', 'tags', 'if', 'foreach', 'color', 'colorwhen', 'desktop', 'order', 'enabled', 'name', 'comment'];
const DEFAULT_ORDER = 100; // "order" of a rule that doesn't set one

function compile(cfg, log) {
    if (Array.isArray(cfg)) { cfg = { rules: cfg }; }
    if ((cfg == null) || (typeof cfg != 'object')) return null;
    cfg = lowerKeys(cfg);
    if (cfg.enabled === false) return null;
    const paths = [], rules = [], colors = [], collectors = {};
    const warn = function (what, ex) { if (log) { log('AutoTags: ' + what + ' ignored: ' + ((ex && ex.message) ? ex.message : ex)); } };
    for (const k of Object.keys(cfg)) { if (TOP_KEYS.indexOf(k) == -1) { warn('setting "' + k + '"', 'unknown setting (expected ' + TOP_KEYS.join(', ') + ')'); } }

    if ((cfg.collect != null) && (typeof cfg.collect == 'object')) {
        const names = Object.keys(cfg.collect);
        if (names.length > MAX_COLLECTORS) { warn('collectors beyond the first ' + MAX_COLLECTORS, 'too many collectors'); }
        for (const name of names.slice(0, MAX_COLLECTORS)) {
            try { collectors[name] = compileCollector(name, cfg.collect[name]); } catch (ex) { warn('collector "' + name + '"', ex); }
        }
    }

    const ruleList = Array.isArray(cfg.rules) ? cfg.rules : [];
    for (var i = 0; i < ruleList.length; i++) {
        const r = ruleList[i];
        try {
            if ((r == null) || (typeof r != 'object') || Array.isArray(r)) { throw new Error('rule must be an object'); }
            checkKeys(r, RULE_KEYS, 'rule');
            if (r.enabled === false) continue;
            var texts = (r.tags != null) ? r.tags : r.tag;
            if (typeof texts == 'string') { texts = [texts]; }
            if (!Array.isArray(texts) || (texts.length == 0)) { throw new Error('rule needs "tag" or "tags"'); }
            const rulePaths = [];
            const rule = { texts: texts.slice(), templates: texts.map(function (t) { return compileTemplate(t, rulePaths); }), cond: compileCondition(r['if'], rulePaths), color: null, foreach: null, desktop: (r.desktop === true) };
            if (r.color != null) { rule.color = normalizeColor(r.color); if (rule.color == null) { throw new Error('color must be #rgb, #rrggbb or one of ' + Object.keys(NAMED_COLORS).join(', ')); } }
            if (r.foreach != null) { rule.foreach = parsePath(r.foreach); rulePaths.push(rule.foreach); }
            // "colorWhen": [ { "if": {...}, "color": "red" }, ..., { "color": "green" } ]: the first entry whose condition holds
            // (an entry without "if" always holds) colors the tag; with none, "color" does.
            rule.colorWhen = null;
            if (r.colorwhen != null) {
                if (!Array.isArray(r.colorwhen)) { throw new Error('"colorWhen" must be a list of { "if": ..., "color": ... }'); }
                rule.colorWhen = r.colorwhen.map(function (e, k) {
                    if ((e == null) || (typeof e != 'object') || Array.isArray(e)) { throw new Error('colorWhen entry ' + (k + 1) + ' must be an object'); }
                    checkKeys(e, ['if', 'color', 'comment'], 'colorWhen entry');
                    const color = normalizeColor(e.color);
                    if (color == null) { throw new Error('colorWhen entry ' + (k + 1) + ': color must be #rgb, #rrggbb or one of ' + Object.keys(NAMED_COLORS).join(', ')); }
                    return { cond: compileCondition(e['if'], rulePaths), color: color };
                });
            }
            rule.order = DEFAULT_ORDER;
            if (r.order != null) { rule.order = Number(r.order); if ((typeof r.order == 'boolean') || !isFinite(rule.order) || (Math.abs(rule.order) > 1000000)) { throw new Error('"order" must be a number'); } }
            rules.push(rule);
            paths.push(...rulePaths);
        } catch (ex) { warn('rule ' + (i + 1), ex); }
    }

    const colorList = Array.isArray(cfg.colors) ? cfg.colors : [];
    for (var j = 0; j < colorList.length; j++) {
        const c = colorList[j];
        try {
            if ((c == null) || (typeof c != 'object')) { throw new Error('must be an object'); }
            checkKeys(c, ['tag', 'match', 'color', 'comment'], 'color');
            const color = normalizeColor(c.color);
            if (color == null) { throw new Error('color must be #rgb, #rrggbb or one of ' + Object.keys(NAMED_COLORS).join(', ')); }
            if (typeof c.tag == 'string') { colors.push({ tag: c.tag.toLowerCase(), color: color }); }
            else if (typeof c.match == 'string') { colors.push({ re: new RegExp(c.match, 'i'), color: color }); }
            else { throw new Error('needs "tag" or "match"'); }
        } catch (ex) { warn('color ' + (j + 1), ex); }
    }

    // Tags shown in the remote desktop toolbar: true for all of them, or a list of tag names and "/regex/" patterns.
    // Rules can also add their own tags with "desktop": true.
    var desktopAll = false;
    const desktop = [];
    if (cfg.desktoptags === true) { desktopAll = true; }
    else if (Array.isArray(cfg.desktoptags)) {
        for (const d of cfg.desktoptags) {
            try {
                if (typeof d != 'string') { throw new Error('must be a string'); }
                if ((d.length > 2) && (d[0] == '/') && (d[d.length - 1] == '/')) { desktop.push({ re: new RegExp(d.substring(1, d.length - 1), 'i') }); }
                else { desktop.push({ tag: d.toLowerCase() }); }
            } catch (ex) { warn('desktopTags entry "' + d + '"', ex); }
        }
    }

    // Order of the tags on a device: generated tags by their rule's "order" (100 when not set), then in the order the rules
    // are listed ("sort": "rules", the default) or alphabetically ("sort": "alpha"); tags set by hand before them
    // ("manualTags": "first", the default) or after ("last").
    var sortAlpha = false, manualLast = false;
    if (cfg.sort != null) { const v = String(cfg.sort).toLowerCase(); if (v == 'alpha') { sortAlpha = true; } else if (v != 'rules') { warn('"sort"', 'must be "rules" or "alpha"'); } }
    if (cfg.manualtags != null) { const v = String(cfg.manualtags).toLowerCase(); if (v == 'last') { manualLast = true; } else if (v != 'first') { warn('"manualTags"', 'must be "first" or "last"'); } }

    if ((rules.length == 0) && (colors.length == 0) && !desktopAll && (desktop.length == 0)) return null;

    // Paths into the system information document, so only those parts are kept in memory per agent.
    const siPaths = [];
    for (const segs of paths) {
        const root = segs[0].toLowerCase();
        if (root == 'hardware') { siPaths.push(segs); }
        else if ((root == 'sysinfo') && (segs.length > 1)) { siPaths.push(segs.slice(1)); }
        else if (root == 'sysinfo') { siPaths.push(['hardware']); siPaths.push(['pendingReboot']); }
    }
    const usesCollected = paths.some(function (segs) { return segs[0].toLowerCase() == 'collected'; });

    return { rules: rules, colors: colors, desktopAll: desktopAll, desktop: desktop, sortAlpha: sortAlpha, manualLast: manualLast, collectors: collectors, hasCollectors: Object.keys(collectors).length > 0, siPaths: siPaths, usesSysInfo: (siPaths.length > 0), usesCollected: usesCollected };
}

// Compiled rules for a domain, or null when auto tags are off. Compiled once per domain object.
function getRules(domain, log) {
    if ((domain == null) || (typeof domain != 'object')) return null;
    var c = compiledCache.get(domain);
    if (c === undefined) {
        try { c = compile(domain.autotags, log) || false; } catch (ex) { if (log) { log('AutoTags: config ignored: ' + ex); } c = false; }
        compiledCache.set(domain, c);
    }
    return c || null;
}

// --- Settings from the web UI ----------------------------------------------
//
// Besides config.json, auto tags can be set in the web UI on a device group (mesh.autotagcfg) and on a device
// (node.autotagcfg), in the same format. A device can also have tag templates (node.tagtemplates): tags such as
// "LAN:{defaultRouteIp}" typed in the device's tag editor, which work like a rule with only a "tag".
// For a device, the rules are config.json's, then its group's, then its own. Collectors with the same name are replaced
// by the later layer, so a device can override a group's collector.

const MAX_UI_CONFIG_SIZE = 32768;   // JSON length of the settings saved on one device or group
const MAX_TEMPLATES = 32;
const MAX_TEMPLATE_LENGTH = 256;
const layeredCache = new Map();     // JSON of the layers -> compiled rules, or false
const MAX_LAYERED_CACHE = 1000;

// Device fields that hold auto tag settings, or null when it has none.
function nodeLayer(node) {
    if ((node == null) || ((node.autotagcfg == null) && (node.tagtemplates == null))) return null;
    return { cfg: node.autotagcfg, templates: node.tagtemplates };
}

// Merge config layers (already lowercased) into one config.
function mergeLayers(layers) {
    const r = { rules: [], colors: [], collect: {}, desktoptags: [] };
    var desktopAll = false, any = false;
    for (const l of layers) {
        if ((l == null) || (l.enabled === false)) continue;
        any = true;
        if (Array.isArray(l.rules)) { r.rules.push(...l.rules); }
        if (Array.isArray(l.colors)) { r.colors.push(...l.colors); }
        if ((l.collect != null) && (typeof l.collect == 'object') && !Array.isArray(l.collect)) { Object.assign(r.collect, l.collect); }
        if (l.desktoptags === true) { desktopAll = true; } else if (Array.isArray(l.desktoptags)) { r.desktoptags.push(...l.desktoptags); }
        if (l.sort !== undefined) { r.sort = l.sort; }               // the most specific layer that sets these wins
        if (l.manualtags !== undefined) { r.manualtags = l.manualtags; }
    }
    if (!any) return null;
    if (desktopAll) { r.desktoptags = true; }
    return r;
}

function templatesToRules(templates) {
    if (!Array.isArray(templates)) return [];
    return templates.filter(function (t) { return typeof t == 'string'; }).map(function (t) { return { tag: t }; });
}

// Compiled rules for one device: config.json, then its group, then its own settings. Null when none apply.
function getRulesFor(domain, mesh, layer, log) {
    if ((domain == null) || (typeof domain != 'object')) return null;
    const meshCfg = (mesh != null) ? mesh.autotagcfg : null;
    const nodeCfg = (layer != null) ? layer.cfg : null;
    const templates = (layer != null) ? layer.templates : null;
    if ((meshCfg == null) && (nodeCfg == null) && !Array.isArray(templates)) return getRules(domain, log);

    const domainCfg = (domain.autotags != null) ? lowerKeys(Array.isArray(domain.autotags) ? { rules: domain.autotags } : domain.autotags) : null;
    const uiCollectors = !((domainCfg != null) && (domainCfg.uicollectors === false));
    const ui = function (c) {
        if ((c == null) || (typeof c != 'object')) return null;
        c = lowerKeys(Array.isArray(c) ? { rules: c } : c);
        if (!uiCollectors) { c = Object.assign({}, c); delete c.collect; } // collectors from the web UI are turned off in config.json
        return c;
    };
    const key = (domain.id || '') + '\n' + JSON.stringify([meshCfg, nodeCfg, templates, uiCollectors]);
    var c = layeredCache.get(key);
    if (c === undefined) {
        try {
            const merged = mergeLayers([domainCfg, ui(meshCfg), ui(nodeCfg), { rules: templatesToRules(templates) }]);
            c = compile(merged, log) || false;
        } catch (ex) { if (log) { log('AutoTags: settings ignored: ' + ex); } c = false; }
        if (layeredCache.size >= MAX_LAYERED_CACHE) { layeredCache.delete(layeredCache.keys().next().value); }
        layeredCache.set(key, c);
    }
    return c || null;
}

// Check settings typed in the web UI before they are saved. Stricter than config.json: anything that would be ignored is an error.
// Returns { errors: [...], hasCollectors, collectorTypes }.
function validateUiConfig(cfg) {
    const errors = [];
    if (cfg == null) return { errors: errors, hasCollectors: false, collectorTypes: [] };
    if ((typeof cfg != 'object')) { errors.push('Settings must be a JSON object or a list of rules.'); return { errors: errors, hasCollectors: false, collectorTypes: [] }; }
    var size = 0;
    try { size = JSON.stringify(cfg).length; } catch (ex) { errors.push('Settings can not be read.'); }
    if (size > MAX_UI_CONFIG_SIZE) { errors.push('Settings are ' + size + ' characters, the limit is ' + MAX_UI_CONFIG_SIZE + '.'); }
    const lc = lowerKeys(Array.isArray(cfg) ? { rules: cfg } : cfg);
    if (lc.uicollectors !== undefined) { errors.push('"uiCollectors" can only be set in config.json.'); }
    var compiled = null;
    try { compiled = compile(lc, function (msg) { errors.push(msg.replace(/^AutoTags: /, '')); }); } catch (ex) { errors.push(String(ex.message || ex)); }
    const types = [];
    if ((lc.collect != null) && (typeof lc.collect == 'object')) { for (const n of Object.keys(lc.collect)) { const t = lc.collect[n] && String(lc.collect[n].type || '').toLowerCase(); if (types.indexOf(t) == -1) { types.push(t); } } }
    return { errors: errors, hasCollectors: (lc.collect != null) && (Object.keys(lc.collect).length > 0), collectorTypes: types, compiled: compiled };
}

// Check tag templates typed in the device tag editor. Returns a list of errors.
function validateTemplates(templates) {
    const errors = [];
    if (templates == null) return errors;
    if (!Array.isArray(templates)) { errors.push('Templates must be a list.'); return errors; }
    if (templates.length > MAX_TEMPLATES) { errors.push('At most ' + MAX_TEMPLATES + ' tag templates.'); }
    for (const t of templates) {
        if ((typeof t != 'string') || (t.length == 0) || (t.length > MAX_TEMPLATE_LENGTH)) { errors.push('Each template must be text of at most ' + MAX_TEMPLATE_LENGTH + ' characters.'); continue; }
        if (t.indexOf(',') >= 0) { errors.push('"' + t + '": a tag can not contain a comma.'); continue; }
        try { compileTemplate(t, []); } catch (ex) { errors.push('"' + t + '": ' + ex.message); }
    }
    return errors;
}

// A tag typed in the device tag editor is a template when it has a {placeholder}.
function isTemplate(tag) { return (typeof tag == 'string') && /\{[^{}]+\}/.test(tag.split('{{').join('').split('}}').join('')); }

// Collectors read files, the registry and environment variables as SYSTEM/root, so setting them from the web UI
// takes the rights to read those through MeshCentral already: file access, and registry access for registry collectors.
function collectorRightsOk(rights, collectorTypes) {
    if (rights == 0xFFFFFFFF) return true;
    if ((rights & 8) == 0) return false;                 // MESHRIGHT_REMOTECONTROL
    if ((rights & (256 | 1024)) != 0) return false;      // MESHRIGHT_REMOTEVIEWONLY, MESHRIGHT_NOFILES
    if ((collectorTypes.indexOf('registry') >= 0) && ((rights & 0x00400000) != 0)) return false; // MESHRIGHT_NOREGISTRY
    return true;
}

// --- Context -------------------------------------------------------------

function platformOf(si, node) {
    const hw = (si && si.hardware) ? si.hardware : null;
    if (hw) { if (hw.windows) return 'windows'; if (hw.darwin) return 'macos'; if (hw.linux) return 'linux'; }
    const d = ((node && (typeof node.osdesc == 'string')) ? node.osdesc : '').toLowerCase();
    if (d.indexOf('windows') >= 0) return 'windows';
    if ((d.indexOf('mac') >= 0) || (d.indexOf('os x') >= 0) || (d.indexOf('darwin') >= 0)) return 'macos';
    if (d.indexOf('freebsd') >= 0) return 'freebsd';
    if (d.indexOf('android') >= 0) return 'android';
    return (d.length > 0) ? 'linux' : '';
}

// Keep only the parts of a system information document the rules read, so each connected agent holds a few values
// instead of the whole document. Also records the platform, which needs the full document.
function pruneSysInfo(compiled, si) {
    if ((compiled == null) || (si == null) || (typeof si != 'object')) return null;
    const out = { _platform: platformOf(si, null) };
    for (const segs of compiled.siPaths) {
        var src = si, dst = out, ok = true;
        const keys = [];
        for (const s of segs) {
            if ((src == null) || (typeof src != 'object') || (BLOCKED_KEYS.indexOf(s.toLowerCase()) >= 0)) { ok = false; break; }
            const k = findKey(src, s);
            if (k === undefined) { ok = false; break; }
            keys.push(k); src = src[k];
        }
        if (!ok) continue;
        for (var i = 0; i < keys.length - 1; i++) {
            if ((dst[keys[i]] == null) || (typeof dst[keys[i]] != 'object')) { dst[keys[i]] = {}; }
            dst = dst[keys[i]];
        }
        dst[keys[keys.length - 1]] = safeClone(src);
    }
    return out;
}

// Check what an agent sent back for its collectors: only configured names, only text, capped in size.
function cleanCollected(compiled, data) {
    if ((compiled == null) || (data == null) || (typeof data != 'object') || Array.isArray(data)) return null;
    const out = {};
    for (const name of Object.keys(compiled.collectors)) {
        const v = data[name];
        if ((typeof v == 'string') && (v.length > 0)) { out[name] = v.substring(0, MAX_COLLECTED_VALUE); }
        else if ((typeof v == 'number') || (typeof v == 'boolean')) { out[name] = String(v); }
    }
    return out;
}

// Check the errors an agent sent for its collectors ({ name: message }): configured names only, short text.
function cleanCollectorErrors(compiled, errors) {
    if ((compiled == null) || (errors == null) || (typeof errors != 'object') || Array.isArray(errors)) return null;
    const out = {};
    for (const name of Object.keys(compiled.collectors)) { if ((typeof errors[name] == 'string') && (errors[name].length > 0)) { out[name] = errors[name].substring(0, 256); } }
    return out;
}

function buildContext(node, si, mesh, collected) {
    const ctx = {};
    if (node) {
        for (const f of NODE_FIELDS) { if (node[f] !== undefined) { ctx[f] = node[f]; } }
        if (node.agent) { ctx.agent = {}; for (const f of AGENT_FIELDS) { if (node.agent[f] !== undefined) { ctx.agent[f] = node.agent[f]; } } }
        if (node.intelamt) { ctx.intelamt = {}; for (const f of INTELAMT_FIELDS) { if (node.intelamt[f] !== undefined) { ctx.intelamt[f] = node.intelamt[f]; } } }
        ctx.nodeid = node._id;
    }
    ctx.mesh = mesh ? { id: mesh._id, name: mesh.name, desc: mesh.desc } : {};
    ctx.group = ctx.mesh;
    ctx.sysinfo = si || {};
    ctx.hardware = (si && si.hardware) ? si.hardware : {};
    ctx.platform = (si && si._platform) ? si._platform : platformOf(null, node);
    ctx.collected = collected || {};
    return ctx;
}

// --- Evaluate ------------------------------------------------------------

function cleanTag(t) {
    if (t == null) return null;
    t = String(t).replace(/[,\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
    if (t.length > MAX_TAG_LENGTH) { t = t.substring(0, MAX_TAG_LENGTH).trim(); }
    return (t.length == 0) ? null : t;
}

// Run the rules for one device. Returns { tags: [...], colors: { tag: '#rrggbb' }, desktop: { tag: true } }.
function computeTags(compiled, node, si, mesh, collected) {
    const tags = [], colors = {}, desktop = {}, place = {};
    if (compiled == null) return { tags: tags, colors: colors, desktop: desktop };
    const ctx = buildContext(node, si, mesh, collected);
    const add = function (rule, scope) {
        if (!testCondition(rule.cond, scope)) return;
        for (const t of rule.templates) {
            const tag = cleanTag(renderTemplate(t, scope));
            if ((tag == null) || (tags.length >= MAX_TAGS_PER_DEVICE)) continue;
            if (tags.indexOf(tag) == -1) { tags.push(tag); place[tag] = { order: rule.order, seq: tags.length }; }
            if (colors[tag] == null) {
                var color = rule.color;
                if (rule.colorWhen != null) { for (const cw of rule.colorWhen) { if (testCondition(cw.cond, scope)) { color = cw.color; break; } } }
                if (color) { colors[tag] = color; }
            }
            if (rule.desktop) { desktop[tag] = true; }
        }
    };
    for (const rule of compiled.rules) {
        if (rule.foreach == null) { add(rule, ctx); continue; }
        var items = resolve(ctx, rule.foreach);
        if (items == null) continue;
        if (!Array.isArray(items)) { items = (typeof items == 'object') ? Object.keys(items).map(function (k) { return items[k]; }) : [items]; }
        for (var i = 0; (i < items.length) && (i < MAX_FOREACH_ITEMS); i++) {
            const scope = Object.assign({}, ctx, { item: items[i], index: i });
            add(rule, scope);
        }
    }
    tags.sort(function (a, b) {
        const d = place[a].order - place[b].order;
        if (d != 0) return d;
        if (compiled.sortAlpha) { return (a < b) ? -1 : ((a > b) ? 1 : 0); }
        return place[a].seq - place[b].seq;
    });
    return { tags: tags, colors: colors, desktop: desktop };
}

// Fields only newer agent cores report, so a missing value usually means the device's core needs an update.
const CORE_FIELDS = { winact: 'Windows activation', defaultrouteip: 'the LAN address', defaultrouteip6: 'the LAN address' };

function describeValue(v) {
    if (isEmpty(v)) return '(no value)';
    const t = (typeof v == 'object') ? JSON.stringify(v) : String(v);
    return (t.length > 60) ? (t.substring(0, 57) + '...') : t;
}

// Why a path has no value, for the explanation of a rule that made no tag.
function missingReason(segs, ctx, hints) {
    const path = segs.join('.'), root = segs[0].toLowerCase();
    var reason = '"' + path + '" has no value';
    if ((root == 'collected') && (segs.length > 1)) {
        const name = segs[1].toLowerCase();
        if (hints.collectorNames.indexOf(name) == -1) { reason += ': there is no collector named "' + segs[1] + '"'; }
        else if ((hints.errors != null) && (hints.errors[name] != null)) { reason += ': the collector failed on the device: ' + hints.errors[name]; }
        else if (hints.collected == null) { reason += ': no collector values from this device yet. If its agent is connected, its core may be older than this feature (type "info" in the device\'s Console tab and look for autotag-collect under Modules)'; }
        else { reason += ': the collector found nothing, or has not run since it was added (check the path, key or pattern; "autotags run" in the device\'s Console tab runs it now)'; }
    } else if (CORE_FIELDS[root] != null) {
        reason += ': the agent has not reported ' + CORE_FIELDS[root] + ' (newer agent cores do)';
    } else if (((root == 'hardware') || (root == 'sysinfo')) && (hints.si == null)) {
        reason += ': no system information from this device yet';
    }
    return reason;
}

// The leaf tests of a condition with the value each one saw, to explain a condition that was not met.
function conditionDetails(c, ctx, out) {
    if (c == null) return out;
    if (c.all) { c.all.forEach(function (x) { conditionDetails(x, ctx, out); }); return out; }
    if (c.any) { c.any.forEach(function (x) { conditionDetails(x, ctx, out); }); return out; }
    if (c.not) { conditionDetails(c.not, ctx, out); return out; }
    const v = resolve(ctx, c.segs);
    const dated = c.ops.some(function (o) { return /^(older|newer)than(days|hours)$/.test(o.op); });
    const a = dated ? ageInDays(v) : NaN;
    out.push(c.segs.join('.') + ' = ' + (isNaN(a) ? describeValue(v) : ((dateOnly(v) != null) ? (describeValue(v) + ', ' + ((a == 0) ? 'today' : ((a == 1) ? 'yesterday' : (a + ' days ago')))) : (Math.floor(a) + ' day(s) ago'))));
    return out;
}

// For each rule: the tags it made, or why it made none. collected/errors are the agent's collector values and errors
// (null when the device has not sent any). Used by the server console dry run and the Auto Tags Test button.
function explainRules(compiled, node, si, mesh, collected, errors) {
    const out = [];
    if (compiled == null) return out;
    const ctx = buildContext(node, si, mesh, collected);
    const hints = { collectorNames: Object.keys(compiled.collectors), errors: errors, collected: collected, si: si };
    for (const rule of compiled.rules) {
        const entry = { rule: rule.texts.join(', '), tags: [], reason: null };
        const scopes = [];
        if (rule.foreach == null) { scopes.push(ctx); }
        else {
            var items = resolve(ctx, rule.foreach);
            if (items != null) {
                if (!Array.isArray(items)) { items = (typeof items == 'object') ? Object.keys(items).map(function (k) { return items[k]; }) : [items]; }
                for (var i = 0; (i < items.length) && (i < MAX_FOREACH_ITEMS); i++) { scopes.push(Object.assign({}, ctx, { item: items[i], index: i })); }
            }
            if (scopes.length == 0) { entry.reason = missingReason(rule.foreach, ctx, hints).replace('has no value', 'has no items'); out.push(entry); continue; }
        }
        var condFailed = 0, firstMissing = null;
        for (const scope of scopes) {
            if (!testCondition(rule.cond, scope)) { condFailed++; continue; }
            for (const t of rule.templates) {
                const tag = cleanTag(renderTemplate(t, scope));
                if (tag != null) { if (entry.tags.indexOf(tag) == -1) { entry.tags.push(tag); } continue; }
                if (firstMissing == null) {
                    for (const part of t) {
                        if (typeof part == 'string') continue;
                        var v = resolve(scope, part.segs);
                        for (const f of part.filters) { v = f.fn(v, f.arg, f); }
                        if (toText(v) == null) { firstMissing = (part.filters.length > 0) && !isEmpty(resolve(scope, part.segs)) ? ('"' + part.segs.join('.') + '" is ' + describeValue(resolve(scope, part.segs)) + ', which the filters turn into no value') : missingReason(part.segs, scope, hints); break; }
                    }
                }
            }
        }
        if (entry.tags.length == 0) {
            if (condFailed == scopes.length) { entry.reason = 'condition not met: ' + conditionDetails(rule.cond, ctx, []).join(', '); }
            else { entry.reason = firstMissing || 'no value'; }
        }
        out.push(entry);
    }
    return out;
}

// A tag's color on a node. node.tagcolors is a list of [tag, color] pairs: tags can contain dots ("IP:10.0.0.5"), which
// databases such as NeDB refuse in field names, so tags are never used as keys. Older nodes may have an object instead.
function tagColorOf(node, tag) {
    const c = node.tagcolors;
    if (Array.isArray(c)) { for (const p of c) { if (Array.isArray(p) && (p[0] === tag)) return p[1]; } return null; }
    return ((c != null) && (typeof c == 'object') && Object.prototype.hasOwnProperty.call(c, tag)) ? c[tag] : null;
}

// Merge generated tags into node.tags. Tags someone added by hand stay; tags added earlier by this module that no longer
// apply are removed. Also sets node.tagcolors for every tag on the node with a color, and node.desktoptags for the tags the
// remote desktop toolbar shows (true for all of them). Returns true when the node changed.
function applyTags(compiled, node, result) {
    const prevAuto = Array.isArray(node.autotags) ? node.autotags : [];
    const current = Array.isArray(node.tags) ? node.tags : [];
    const manual = [];
    for (const t of current) { if ((prevAuto.indexOf(t) == -1) && (manual.indexOf(t) == -1)) { manual.push(t); } }
    const newAuto = result.tags.filter(function (t) { return manual.indexOf(t) == -1; });
    const tags = (compiled && compiled.manualLast) ? newAuto.concat(manual) : manual.concat(newAuto); // generated tags keep the order computeTags gave them

    const colors = {};
    for (const t of tags) {
        var c = result.colors[t];
        if ((c == null) && compiled) {
            const lt = t.toLowerCase();
            for (const rc of compiled.colors) { if ((rc.tag != null) ? (rc.tag == lt) : rc.re.test(t)) { c = rc.color; break; } }
        }
        if (c != null) { colors[t] = c; }
    }

    var desktopTags = null;
    if (compiled && compiled.desktopAll) { desktopTags = true; }
    else {
        const list = tags.filter(function (t) {
            if (result.desktop && result.desktop[t]) return true;
            if (compiled == null) return false;
            const lt = t.toLowerCase();
            return compiled.desktop.some(function (d) { return (d.tag != null) ? (d.tag == lt) : d.re.test(t); });
        });
        if (list.length > 0) { desktopTags = list; }
    }

    var changed = false;
    const set = function (field, value, empty) {
        if (JSON.stringify(node[field] || null) == JSON.stringify(empty ? null : value)) return;
        if (empty) { delete node[field]; } else { node[field] = value; }
        changed = true;
    };
    set('tags', tags, tags.length == 0);
    set('autotags', newAuto, newAuto.length == 0);
    const colorPairs = tags.filter(function (t) { return colors[t] != null; }).map(function (t) { return [t, colors[t]]; }); // see tagColorOf
    set('tagcolors', colorPairs, colorPairs.length == 0);
    set('desktoptags', desktopTags, desktopTags == null);
    return changed;
}

// Update a node's tags in place. With no rules, removes tags and colors this module added before. Returns true when the node changed.
function update(compiled, node, si, mesh, collected) {
    if ((compiled == null) && (node.autotags == null) && (node.tagcolors == null) && (node.desktoptags == null)) return false;
    return applyTags(compiled, node, computeTags(compiled, node, si, mesh, collected));
}

// After someone edits a device's tags by hand: recompute tag colors and remote desktop toolbar tags for the new list right
// away, keeping the generated tags that are still there with the colors and toolbar choice their rules gave them. Generated
// tags someone removed stay removed until the rules run again on the agent's next report. Returns true when the node changed.
function refreshTagStyles(compiled, node) {
    if ((compiled == null) && (node.autotags == null) && (node.tagcolors == null) && (node.desktoptags == null)) return false;
    const tags = Array.isArray(node.tags) ? node.tags : [];
    const auto = (Array.isArray(node.autotags) ? node.autotags : []).filter(function (t) { return tags.indexOf(t) >= 0; }); // in their rule order
    const result = { tags: auto, colors: {}, desktop: {} };
    for (const t of auto) {
        const tc = tagColorOf(node, t); if (tc != null) { result.colors[t] = tc; }
        if ((node.desktoptags === true) || (Array.isArray(node.desktoptags) && (node.desktoptags.indexOf(t) >= 0))) { result.desktop[t] = true; }
    }
    return applyTags(compiled, node, result); // generated tags stay in the order node.autotags has them in
}

// Collector settings to send to the agent, or null when there are none.
function agentCollectors(compiled) { return ((compiled == null) || !compiled.hasCollectors) ? null : compiled.collectors; }

module.exports = {
    getRules: getRules,
    getRulesFor: getRulesFor,
    nodeLayer: nodeLayer,
    validateUiConfig: validateUiConfig,
    validateTemplates: validateTemplates,
    isTemplate: isTemplate,
    collectorRightsOk: collectorRightsOk,
    compile: compile,
    pruneSysInfo: pruneSysInfo,
    cleanCollected: cleanCollected,
    cleanCollectorErrors: cleanCollectorErrors,
    explainRules: explainRules,
    computeTags: computeTags,
    applyTags: applyTags,
    update: update,
    refreshTagStyles: refreshTagStyles,
    tagColorOf: tagColorOf,
    agentCollectors: agentCollectors,
    normalizeColor: normalizeColor
};
