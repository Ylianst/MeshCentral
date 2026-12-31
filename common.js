/**
* @description MeshCentral Common Library
* @author Ylian Saint-Hilaire
* @copyright Intel Corporation 2018-2022
* @license Apache-2.0
* @version v0.0.1
*/

/*xjslint node: true */
/*xjslint plusplus: true */
/*xjslint maxlen: 256 */
/*jshint node: true */
/*jshint strict: false */
/*jshint esversion: 6 */
'use strict';

const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { URL } = require('url');

// Binary encoding and decoding functions
module.exports.ReadShort = function (v, p) { return (v.charCodeAt(p) << 8) + v.charCodeAt(p + 1); };
module.exports.ReadShortX = function (v, p) { return (v.charCodeAt(p + 1) << 8) + v.charCodeAt(p); };
module.exports.ReadInt = function (v, p) { return (v.charCodeAt(p) * 0x1000000) + (v.charCodeAt(p + 1) << 16) + (v.charCodeAt(p + 2) << 8) + v.charCodeAt(p + 3); }; // We use "*0x1000000" instead of "<<24" because the shift converts the number to signed int32.
module.exports.ReadIntX = function (v, p) { return (v.charCodeAt(p + 3) * 0x1000000) + (v.charCodeAt(p + 2) << 16) + (v.charCodeAt(p + 1) << 8) + v.charCodeAt(p); };
module.exports.ShortToStr = function (v) { return String.fromCharCode((v >> 8) & 0xFF, v & 0xFF); };
module.exports.ShortToStrX = function (v) { return String.fromCharCode(v & 0xFF, (v >> 8) & 0xFF); };
module.exports.IntToStr = function (v) { return String.fromCharCode((v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF); };
module.exports.IntToStrX = function (v) { return String.fromCharCode(v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >> 24) & 0xFF); };
module.exports.MakeToArray = function (v) { if (!v || v == null || typeof v == 'object') return v; return [v]; };
module.exports.SplitArray = function (v) { return v.split(','); };
module.exports.Clone = function (v) { return JSON.parse(JSON.stringify(v)); };
module.exports.StringifyRedacted = function (v) { return JSON.stringify(v, function (k, x) { return ((x != null) && /secret|password|passwd|private|pvk|token$/i.test(k)) ? '****' : x; }); }; // For logs, keeps keys but masks credential values
module.exports.IsFilenameValid = (function () { var x1 = /^[^\\/:\*\?"<>\|]+$/, x2 = /^\./, x3 = /^(nul|prn|con|lpt[0-9]|com[0-9])(\.|$)/i; return function isFilenameValid(fname) { return module.exports.validateString(fname, 1, 4096) && x1.test(fname) && !x2.test(fname) && !x3.test(fname) && (fname[0] != '.'); }; })();
module.exports.makeFilename = function (v) { return v.split('\\').join('').split('/').join('').split(':').join('').split('*').join('').split('?').join('').split('"').join('').split('<').join('').split('>').join('').split('|').join('').split(' ').join('').split('\'').join(''); }
module.exports.joinPath = function (base, path_) { return path.isAbsolute(path_) ? path_ : path.join(base, path_); }

// Remove an optional port from an IPv4 or bracketed IPv6 address.
module.exports.removeIpPort = function (ip) {
    if (typeof ip != 'string') return ip;
    ip = ip.trim();
    if ((ip.length > 0) && (ip[0] == '[')) {
        const endIndex = ip.indexOf(']');
        if (endIndex > 0) {
            const remainder = ip.substring(endIndex + 1);
            if ((remainder.length == 0) || /^:\d+$/.test(remainder)) return ip.substring(1, endIndex);
        }
        return ip;
    }
    const ipSplit = ip.split(':');
    if ((ipSplit.length == 2) && /^\d+$/.test(ipSplit[1]) && (require('net').isIP(ipSplit[0]) == 4)) return ipSplit[0];
    return ip;
};

// express.static answers a path the file system refuses with a 500 that is logged and, unless NODE_ENV is production, shows the full
// path. Any client can send such paths to a Windows server (NTFS attribute names like folder::$DATA fail with EPERM): treat them as missing files.
module.exports.serveStatic = function (express, folder) {
    const serve = express.static(folder);
    return function (req, res, next) { serve(req, res, function (err) { next(((err != null) && (err.syscall != null) && !res.headersSent) ? null : err); }); };
};

// Move an element from one position in an array to a new position
module.exports.ArrayElementMove = function(arr, from, to) { arr.splice(to, 0, arr.splice(from, 1)[0]); };

// Format a string with arguments, "replaces {0} and {1}..."
module.exports.format = function (format) { var args = Array.prototype.slice.call(arguments, 1); return format.replace(/{(\d+)}/g, function (match, number) { return typeof args[number] != 'undefined' ? args[number] : match; }); };

// Print object for HTML
module.exports.ObjectToStringEx = function (x, c) {
    var r = '', i;
    if (x != 0 && (!x || x == null)) return "(Null)";
    if (x instanceof Array) { for (i in x) { r += '<br />' + gap(c) + "Item #" + i + ": " + module.exports.ObjectToStringEx(x[i], c + 1); } }
    else if (x instanceof Object) { for (i in x) { r += '<br />' + gap(c) + i + " = " + module.exports.ObjectToStringEx(x[i], c + 1); } }
    else { r += x; }
    return r;
};

// Print object for console
module.exports.ObjectToStringEx2 = function (x, c) {
    var r = '', i;
    if (x != 0 && (!x || x == null)) return "(Null)";
    if (x instanceof Array) { for (i in x) { r += '\r\n' + gap2(c) + "Item #" + i + ": " + module.exports.ObjectToStringEx2(x[i], c + 1); } }
    else if (x instanceof Object) { for (i in x) { r += '\r\n' + gap2(c) + i + " = " + module.exports.ObjectToStringEx2(x[i], c + 1); } }
    else { r += x; }
    return r;
};

// Create an ident gap
module.exports.gap = function (c) { var x = ''; for (var i = 0; i < (c * 4); i++) { x += '&nbsp;'; } return x; };
module.exports.gap2 = function (c) { var x = ''; for (var i = 0; i < (c * 4); i++) { x += ' '; } return x; };

// Print an object in html
module.exports.ObjectToString = function (x) { return module.exports.ObjectToStringEx(x, 0); };
module.exports.ObjectToString2 = function (x) { return module.exports.ObjectToStringEx2(x, 0); };

// Convert a hex string to a raw string
module.exports.hex2rstr = function (d) {
    var r = '', m = ('' + d).match(/../g), t;
    while (t = m.shift()) { r += String.fromCharCode('0x' + t); }
    return r;
};

// Convert decimal to hex
module.exports.char2hex = function (i) { return (i + 0x100).toString(16).substr(-2).toUpperCase(); };

// Convert a raw string to a hex string
module.exports.rstr2hex = function (input) {
    var r = '', i;
    for (i = 0; i < input.length; i++) { r += module.exports.char2hex(input.charCodeAt(i)); }
    return r;
};

// UTF-8 encoding & decoding functions
module.exports.encode_utf8 = function (s) { return unescape(encodeURIComponent(s)); };
module.exports.decode_utf8 = function (s) { return decodeURIComponent(escape(s)); };

// Convert a string into a blob
module.exports.data2blob = function (data) {
    var bytes = new Array(data.length);
    for (var i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i);
    var blob = new Blob([new Uint8Array(bytes)]);
    return blob;
};

// Generate random numbers between 0 and max without bias.
module.exports.random = function (max) {
    const crypto = require('crypto');
    var maxmask = 1, r;
    while (maxmask < max) { maxmask = (maxmask << 1) + 1; }
    do { r = (crypto.randomBytes(4).readUInt32BE(0) & maxmask); } while (r > max);
    return r;
};

// Split a comma separated string, ignoring commas in quotes.
module.exports.quoteSplit = function (str) {
    var tmp = '', quote = 0, result = [];
    for (var i in str) { if (str[i] == '"') { quote = (quote + 1) % 2; } if ((str[i] == ',') && (quote == 0)) { tmp = tmp.trim(); result.push(tmp); tmp = ''; } else { tmp += str[i]; } }
    if (tmp.length > 0) result.push(tmp.trim());
    return result;
};

// Convert list of "name = value" into object
module.exports.parseNameValueList = function (list) {
    var result = [];
    for (var i in list) {
        var j = list[i].indexOf('=');
        if (j > 0) {
            var v = list[i].substring(j + 1).trim();
            if ((v[0] == '"') && (v[v.length - 1] == '"')) { v = v.substring(1, v.length - 1); }
            result[list[i].substring(0, j).trim()] = v;
        }
    }
    return result;
};

// Compute the MD5 digest hash for a set of values
module.exports.ComputeDigesthash = function (username, password, realm, method, path, qop, nonce, nc, cnonce) {
    var ha1 = crypto.createHash('md5').update(username + ":" + realm + ":" + password).digest('hex');
    var ha2 = crypto.createHash('md5').update(method + ":" + path).digest('hex');
    return crypto.createHash('md5').update(ha1 + ":" + nonce + ":" + nc + ":" + cnonce + ":" + qop + ":" + ha2).digest("hex");
};

module.exports.toNumber = function (str) { var x = parseInt(str); if (x == str) return x; return str; };
module.exports.escapeHtml = function (string) { return String(string).replace(/[&<>"'`=\/]/g, function (s) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '/': '&#x2F;', '`': '&#x60;', '=': '&#x3D;' }[s]; }); };
module.exports.escapeHtmlBreaks = function (string) { return String(string).replace(/[&<>"'`=\/]/g, function (s) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '/': '&#x2F;', '`': '&#x60;', '=': '&#x3D;', '\r': '<br />', '\n': '' }[s]; }); };
module.exports.zeroPad = function(num, c) { if (c == null) { c = 2; } var s = '000000' + num; return s.substr(s.length - c); }

// Lowercase all the names in a object recursively
// Allow for exception keys, child of exceptions will not get lower-cased.
// Exceptions is an array of "keyname" or "parent\keyname"
module.exports.objKeysToLower = function (obj, exceptions, parent) {
    for (var i in obj) {
        if ((typeof obj[i] == 'object') &&
            ((exceptions == null) || (exceptions.indexOf(i.toLowerCase()) == -1) && ((parent == null) || (exceptions.indexOf(parent.toLowerCase() + '/' + i.toLowerCase()) == -1)))
        ) {
            module.exports.objKeysToLower(obj[i], exceptions, i); // LowerCase all key names in the child object
        }
        if (i.toLowerCase() !== i) { obj[i.toLowerCase()] = obj[i]; delete obj[i]; } // LowerCase all key names
    }
    return obj;
};

// Escape and unescape field names so there are no invalid characters for MongoDB/NeDB ("$", ",", ".", see https://github.com/seald/nedb/tree/master?tab=readme-ov-file#inserting-documents)
module.exports.escapeFieldName = function (name) { if ((name.indexOf(',') == -1) && (name.indexOf('%') == -1) && (name.indexOf('.') == -1) && (name.indexOf('$') == -1)) return name; return name.split('%').join('%25').split('.').join('%2E').split('$').join('%24').split(',').join('%2C'); };
module.exports.unEscapeFieldName = function (name) { if (name.indexOf('%') == -1) return name; return name.split('%2C').join(',').split('%2E').join('.').split('%24').join('$').split('%25').join('%'); };

// Escape all links, SSH and RDP usernames
// This is required for databases like NeDB that don't accept "." or "," as part of a field name.
module.exports.escapeLinksFieldNameEx = function (docx) { if ((docx.links == null) && (docx.ssh == null) && (docx.rdp == null)) { return docx; } return module.exports.escapeLinksFieldName(docx); };
module.exports.escapeLinksFieldName = function (docx) {
    var doc = Object.assign({}, docx);
    if (doc.links != null) { doc.links = Object.assign({}, doc.links); for (var i in doc.links) { var ue = module.exports.escapeFieldName(i); if (ue !== i) { doc.links[ue] = doc.links[i]; delete doc.links[i]; } } }
    if (doc.ssh != null) { doc.ssh = Object.assign({}, doc.ssh); for (var i in doc.ssh) { var ue = module.exports.escapeFieldName(i); if (ue !== i) { doc.ssh[ue] = doc.ssh[i]; delete doc.ssh[i]; } } }
    if (doc.rdp != null) { doc.rdp = Object.assign({}, doc.rdp); for (var i in doc.rdp) { var ue = module.exports.escapeFieldName(i); if (ue !== i) { doc.rdp[ue] = doc.rdp[i]; delete doc.rdp[i]; } } }
    return doc;
};
module.exports.unEscapeLinksFieldName = function (doc) {
    if (doc.links != null) { for (var j in doc.links) { var ue = module.exports.unEscapeFieldName(j); if (ue !== j) { doc.links[ue] = doc.links[j]; delete doc.links[j]; } } }
    if (doc.ssh != null) { for (var j in doc.ssh) { var ue = module.exports.unEscapeFieldName(j); if (ue !== j) { doc.ssh[ue] = doc.ssh[j]; delete doc.ssh[j]; } } }
    if (doc.rdp != null) { for (var j in doc.rdp) { var ue = module.exports.unEscapeFieldName(j); if (ue !== j) { doc.rdp[ue] = doc.rdp[j]; delete doc.rdp[j]; } } }
    return doc;
};
//module.exports.escapeAllLinksFieldName = function (docs) { for (var i in docs) { module.exports.escapeLinksFieldName(docs[i]); } return docs; };
module.exports.unEscapeAllLinksFieldName = function (docs) { for (var i in docs) { docs[i] = module.exports.unEscapeLinksFieldName(docs[i]); } return docs; };

// Escape field names for aceBase
var aceEscFields = ['links', 'ssh', 'rdp', 'notify'];
module.exports.aceEscapeFieldNames = function (docx) { var doc = Object.assign({}, docx); for (var k in aceEscFields) { if (typeof doc[aceEscFields[k]] == 'object') { doc[aceEscFields[k]] = Object.assign({}, doc[aceEscFields[k]]); for (var i in doc[aceEscFields[k]]) { var ue = encodeURIComponent(i); if (ue !== i) { doc[aceEscFields[k]][ue] = doc[aceEscFields[k]][i]; delete doc[aceEscFields[k]][i]; } } } } return doc; };
module.exports.aceUnEscapeFieldNames = function (doc) { for (var k in aceEscFields) { if (typeof doc[aceEscFields[k]] == 'object') { for (var j in doc[aceEscFields[k]]) { var ue = decodeURIComponent(j); if (ue !== j) { doc[aceEscFields[k]][ue] = doc[aceEscFields[k]][j]; delete doc[aceEscFields[k]][j]; } } } } return doc; };
module.exports.aceUnEscapeAllFieldNames = function (docs) { for (var i in docs) { docs[i] = module.exports.aceUnEscapeFieldNames(docs[i]); } return docs; };

// Escape keys at any depth for aceBase, events carry objects keyed by user, group and device ids in many places
module.exports.aceEscapeKeys = function (x) {
    if ((x == null) || (typeof x != 'object') || (x instanceof Date) || Buffer.isBuffer(x)) return x;
    if (Array.isArray(x)) return x.map(module.exports.aceEscapeKeys);
    var r = {}; for (var i in x) { r[encodeURIComponent(i)] = module.exports.aceEscapeKeys(x[i]); } return r;
};
module.exports.aceUnEscapeKeys = function (x) {
    if ((x == null) || (typeof x != 'object') || (x instanceof Date) || Buffer.isBuffer(x)) return x;
    if (Array.isArray(x)) return x.map(module.exports.aceUnEscapeKeys);
    var r = {}; for (var i in x) { var k = i; try { k = decodeURIComponent(i); } catch (ex) { } r[k] = module.exports.aceUnEscapeKeys(x[i]); } return r;
};

// Validation methods
module.exports.validateString = function (str, minlen, maxlen) { return ((str != null) && (typeof str == 'string') && ((minlen == null) || (str.length >= minlen)) && ((maxlen == null) || (str.length <= maxlen))); };
// Check MSI properties given to an MSI install: public NAME=value or NAME="value with spaces" pairs separated by white space, REBOOT can't be set.
// Single pass, no regular expression, so the time taken is linear in the length of the string.
module.exports.validateMsiProperties = function (v) {
    if ((typeof v != 'string') || (v.length > 1024)) return false;
    var i = 0, n = v.length, isSpace = function (c) { return (c == ' ') || (c == '\t') || (c == '\r') || (c == '\n'); };
    while (i < n) {
        while ((i < n) && isSpace(v[i])) { i++; }
        if (i >= n) break;
        var start = i, c = v[i];
        if (!(((c >= 'A') && (c <= 'Z')) || (c == '_'))) return false; // Public properties are upper case
        i++;
        while ((i < n) && (((v[i] >= 'A') && (v[i] <= 'Z')) || ((v[i] >= '0') && (v[i] <= '9')) || (v[i] == '_') || (v[i] == '.'))) { i++; }
        if (v.substring(start, i) == 'REBOOT') return false; // Always forced to ReallySuppress by the agent
        if (v[i] != '=') return false;
        i++;
        if (v[i] == '"') { var e = v.indexOf('"', i + 1); if (e < 0) return false; i = e + 1; }
        else { while ((i < n) && !isSpace(v[i]) && (v[i] != '"')) { i++; } }
        if ((i < n) && !isSpace(v[i])) return false; // Pairs are separated by white space
    }
    return true;
};
module.exports.validateInt = function (int, minval, maxval) { return ((int != null) && (typeof int == 'number') && ((minval == null) || (int >= minval)) && ((maxval == null) || (int <= maxval))); };
module.exports.validateArray = function (array, minlen, maxlen) { return ((array != null) && Array.isArray(array) && ((minlen == null) || (array.length >= minlen)) && ((maxlen == null) || (array.length <= maxlen))); };
module.exports.validateStrArray = function (array, minlen, maxlen) { if (((array != null) && Array.isArray(array)) == false) return false; for (var i in array) { if ( (typeof array[i] != 'string') || ((minlen != null) && (array[i].length < minlen)) || ((maxlen != null) && (array[i].length > maxlen))) return false; } return true; };
module.exports.validateObject = function (obj) { return ((obj != null) && (typeof obj == 'object')); };
module.exports.validateEmail = function (email, minlen, maxlen) { if (module.exports.validateString(email, minlen, maxlen) == false) return false; var emailReg = /^(([^<>()\[\]\\.,;:\s@"]+(\.[^<>()\[\]\\.,;:\s@"]+)*)|(".+"))@((\[[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}])|(([a-zA-Z\-0-9]+\.)+[a-zA-Z]{2,}))$/; return emailReg.test(email); };
// Check the last part of a 'user/domain/name' or 'mesh/domain/id' identifier before it is used as a folder name (as 'user-name').
// SSO identifiers like '~oidc:xxx' must stay valid, so this is not IsFilenameValid(): it only rejects empty, '.', '..', path separators and NUL.
module.exports.validateObjectIdSegment = function (x) { return ((typeof x == 'string') && (x.length > 0) && (x != '.') && (x != '..') && (x.indexOf('/') == -1) && (x.indexOf('\\') == -1) && (x.indexOf('\0') == -1)); };
module.exports.validateUsername = function (username, minlen, maxlen) { return (module.exports.validateString(username, minlen, maxlen) && (username.indexOf(' ') == -1) && (username.indexOf('"') == -1) && (username.indexOf(',') == -1) && (username.indexOf('/') == -1) && (username.indexOf('\\') == -1)); };
// Notification text is shown as is by the agent, so keep it on one line and use typographic look-alikes for quotes, backquotes, dollar signs and backslashes.
module.exports.plainNotificationText = function (str, maxlen) {
    const wide = function (c) { return String.fromCharCode(c.charCodeAt(0) + 0xFEE0); }; // Full width version of an ASCII character
    str = str.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ').trim();
    str = str.replace(/'/g, '\u2019').replace(/"/g, '\u201D').replace(/`/g, '\u2018').replace(/[$\\]/g, wide).replace(/^[;&|<>()]/, wide);
    const chars = Array.from(str); // Split by code point so that an emoji is never cut in half
    return (chars.length > maxlen) ? (chars.slice(0, maxlen - 1).join('') + '\u2026') : str;
};
// Takes a JSON command about to be sent to an agent. If the agent will show a notification because of it, return the command with plain notification text.
// Tunnel commands are included since the agent builds the "user started a remote session" notifications from the names and texts they carry.
module.exports.plainNotificationCommand = function (data) {
    if ((data.startsWith('{') == false) || ((data.indexOf('"toast"') == -1) && (data.indexOf('"tunnel"') == -1))) return data;
    var command = null;
    try { command = JSON.parse(data); } catch (ex) { return data; }
    const clean = function (obj, key, maxlen) { if (obj[key] != null) { obj[key] = module.exports.plainNotificationText(String(obj[key]), maxlen); } };
    if (command.action == 'toast') {
        clean(command, 'title', 256);
        clean(command, 'msg', 1024);
    } else if ((command.action == 'msg') && (command.type == 'tunnel')) {
        for (const key of ['username', 'realname', 'guestname']) { clean(command, key, 256); }
        if ((command.soptions != null) && (typeof command.soptions == 'object')) {
            for (const key in command.soptions) { if (/^(consent|notify)(Title|Msg)/.test(key)) { clean(command.soptions, key, 1024); } }
        }
    } else { return data; }
    return JSON.stringify(command);
};
module.exports.isAlphaNumeric = function (str) { return (str.match(/^[A-Za-z0-9]+$/) != null); };
module.exports.validateAlphaNumericArray = function (array, minlen, maxlen) { if (((array != null) && Array.isArray(array)) == false) return false; for (var i in array) { if ((typeof array[i] != 'string') || (module.exports.isAlphaNumeric(array[i]) == false) || ((minlen != null) && (array[i].length < minlen)) || ((maxlen != null) && (array[i].length > maxlen)) ) return false; } return true; };
module.exports.getEmailDomain = function(email) {
    if (!module.exports.validateEmail(email, 1, 1024)) {
        return '';
    }
    const i = email.indexOf('@');
    return email.substring(i + 1).toLowerCase();
}

module.exports.validateEmailDomain = function(email, allowedDomains) {
    // Check if this request is for an allows email domain
    if ((allowedDomains != null) && Array.isArray(allowedDomains)) {
        const emaildomain = module.exports.getEmailDomain(email);
        if (emaildomain === '') {
            return false;
        }
        var emailok = false;
        for (var i in allowedDomains) { if (emaildomain == allowedDomains[i].toLowerCase()) { emailok = true; } }
        return emailok;
    }

    return true;
}

// Validate that a string is a parseable http or https URL with a hostname
module.exports.validateUrl = function (url) {
    if (!module.exports.validateString(url, 1, 4096)) return false;
    try {
        const u = new URL(url);
        const scheme = (u.protocol || '').replace(/:$/, '').toLowerCase();
        if (scheme !== 'http' && scheme !== 'https') return false;
        if (!u.hostname || u.hostname.length === 0) return false;
        return true;
    } catch (ex) {
        return false;
    }
}

// Validate a remote image URL by checking headers and magic bytes (PNG/JPEG/GIF/WEBP/ICO)
// Returns a Promise<boolean> that always resolves to true (valid image) or false (invalid/error) and never rejects.
module.exports.validateRemoteImage = function (url, options) {
    options = options || {};
    const timeoutMs = (typeof options.timeoutMs === 'number') ? options.timeoutMs : 5000;
    const maxHeadBytes = (typeof options.maxHeadBytes === 'number') ? options.maxHeadBytes : 16384; // 16 KB
    const maxContentLength = (typeof options.maxContentLength === 'number') ? options.maxContentLength : (5 * 1024 * 1024); // 5 MB
    const allowedMimes = options.allowedMimes || ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/svg+xml'];
    const agent = options.agent || undefined;
    // This function MUST always resolve to boolean true/false and never reject.
    return new Promise((resolve) => {
        try {
            if (!module.exports.validateUrl(url)) return resolve(false);

            const http = require('http');
            const https = require('https');

            function doRequest(method, reqUrl, headers, redirectsLeft, cb) {
                try {
                    const u = new URL(reqUrl);
                    const lib = (u.protocol === 'https:') ? https : http;
                    const reqOpts = { method: method, headers: headers || {}, timeout: timeoutMs };
                    if (agent) { reqOpts.agent = agent; }
                    const req = lib.request(u, reqOpts, (res) => {
                        // Follow redirects (3xx)
                        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectsLeft > 0) {
                            res.resume();
                            const redirectUrl = new URL(res.headers.location, u).toString();
                            // Re-validate each redirect target
                            if (!module.exports.validateUrl(redirectUrl)) {
                                return cb(new Error('Invalid redirect URL'));
                            }
                            return doRequest(method, redirectUrl, headers, redirectsLeft - 1, cb);
                        }
                        cb(null, res, u.toString());
                    });
                    req.on('error', (e) => cb(e));
                    req.on('timeout', () => { req.destroy(new Error('timeout')); });
                    req.end();
                } catch (ex) { cb(ex); }
            }

            // Centralized magic-byte detector
            function detectBuffer(b) {
                if (!b || b.length < 4) return null;
                // PNG
                if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47 && b[4] === 0x0D && b[5] === 0x0A && b[6] === 0x1A && b[7] === 0x0A) return { mime: 'image/png', ext: 'png' };
                // JPEG
                if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return { mime: 'image/jpeg', ext: 'jpg' };
                // GIF
                if (b.length >= 6 && b.slice(0, 3).toString('ascii') === 'GIF') return { mime: 'image/gif', ext: 'gif' };
                // WEBP (RIFF....WEBP)
                if (b.length >= 12 && b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP') return { mime: 'image/webp', ext: 'webp' };
                // ICO (00 00 01 00)
                if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return { mime: 'image/x-icon', ext: 'ico' };
                // SVG (text-based XML; look for '<svg' or '<?xml' after optional whitespace/BOM)
                try {
                    var svgHead = b.slice(0, Math.min(b.length, 256)).toString('utf8').trimStart();
                    if (svgHead.charCodeAt(0) === 0xFEFF) { svgHead = svgHead.slice(1); } // strip BOM
                    if (svgHead.startsWith('<svg') || svgHead.startsWith('<?xml')) return { mime: 'image/svg+xml', ext: 'svg' };
                } catch (e) {}
                return null;
            }

            // Inspect an incoming GET response stream for image magic bytes.
            function inspectStreamForImage(getRes) {
                return new Promise((resolveInspect) => {
                    try {
                        const chunks = [];
                        let length = 0;
                        let timedOut = false;
                        let finished = false;
                        const to = setTimeout(() => { timedOut = true; try { getRes.destroy(new Error('timeout')); } catch (e) {} }, timeoutMs + 1000);

                        function finalize(result) {
                            if (finished) return;
                            finished = true;
                            clearTimeout(to);
                            try { getRes.removeAllListeners('data'); getRes.removeAllListeners('end'); getRes.removeAllListeners('close'); getRes.removeAllListeners('error'); } catch (e) {}
                            try { return resolveInspect(result); } catch (e) { return; }
                        }

                        getRes.on('data', (chunk) => {
                            if (timedOut || finished) return;
                            if (length < maxHeadBytes) {
                                const remaining = maxHeadBytes - length;
                                if (chunk.length <= remaining) {
                                    chunks.push(chunk);
                                    length += chunk.length;
                                } else {
                                    chunks.push(chunk.slice(0, remaining));
                                    length += remaining;
                                }
                            }
                            if (length >= maxHeadBytes) {
                                try {
                                    const buf = Buffer.concat(chunks, Math.min(length, maxHeadBytes));
                                    const det = detectBuffer(buf);
                                    if (!det) finalize(false);
                                    else if (allowedMimes.indexOf(det.mime) === -1) finalize(false);
                                    else finalize(true);
                                } catch (ex) { finalize(false); }
                                try { getRes.destroy(); } catch (e) {}
                            }
                        });

                        getRes.on('end', () => {
                            if (finished) return;
                            try {
                                const buf = Buffer.concat(chunks, Math.min(length, maxHeadBytes));
                                const det = detectBuffer(buf);
                                if (!det) finalize(false);
                                else if (allowedMimes.indexOf(det.mime) === -1) finalize(false);
                                else finalize(true);
                            } catch (ex) { finalize(false); }
                        });

                        getRes.on('close', () => { if (!finished) finalize(false); });
                        getRes.on('error', (e) => { if (!finished) finalize(false); });
                    } catch (ex) { try { return resolveInspect(false); } catch (e) {} }
                });
            }

            // First do a HEAD to validate content-type/length. Some hosts/CDNs don't
            // support HEAD (returning 405/403/501) even though GET would work. In
            // that case, fall back to a small ranged GET to validate magic bytes.
            doRequest('HEAD', url, { 'User-Agent': 'MeshCentral/validateRemoteImage' }, 5, (err, headRes, finalUrl) => {
                // If doRequest failed to produce a finalUrl (network error),
                // fall back to the original requested URL to allow GET to be
                // attempted when HEAD fails with network/DNS issues.
                const effectiveUrl = finalUrl || url;
                try {
                    // If HEAD errored or returned a client/server error
                    if (err || (headRes && headRes.statusCode >= 400)) {
                        // If the status suggests HEAD is not allowed/implemented or forbidden,
                        // attempt a ranged GET fallback. For other 4xx/5xx responses, fail fast.
                        const status = headRes && headRes.statusCode ? headRes.statusCode : 0;
                        if (err || status === 405 || status === 501 || status === 403) {
                            try { if (headRes && headRes.resume) headRes.resume(); } catch (e) {}
                            const headers = { 'Range': 'bytes=0-' + (maxHeadBytes - 1), 'User-Agent': 'MeshCentral/validateRemoteImage' };
                            // Ranged GET fallback: reuse the same GET inspection logic.
                            // Use the effectiveUrl (finalUrl or original url) in case
                            // the HEAD redirect wasn't available.
                            doRequest('GET', effectiveUrl, headers, 5, (err2, getRes) => {
                                try {
                                    if (err2) return resolve(false);
                                    if (getRes.statusCode !== 200 && getRes.statusCode !== 206) { getRes.resume(); return resolve(false); }
                                    inspectStreamForImage(getRes).then((r) => resolve(r)).catch(() => resolve(false));
                                } catch (ex) { return resolve(false); }
                            });
                            return;
                        }
                        // Other HTTP errors from HEAD should fail fast
                        try { if (headRes && headRes.resume) headRes.resume(); } catch (e) {}
                        return resolve(false);
                    }
                    const ct = (headRes.headers['content-type'] || '').toLowerCase();
                    const clen = parseInt(headRes.headers['content-length'] || '0', 10) || 0;
                    if (clen > 0 && clen > maxContentLength) { headRes.resume(); return resolve(false); }
                    if (ct && (allowedMimes.indexOf(ct.split(';')[0].trim()) === -1)) { headRes.resume(); return resolve(false); }
                    // Now fetch a partial range to inspect magic bytes
                    const headers = { 'Range': 'bytes=0-' + (maxHeadBytes - 1), 'User-Agent': 'MeshCentral/validateRemoteImage' };
                    // Drain any potential body from the HEAD response so the
                    // socket can be reused and not held open when issuing the GET.
                    try { if (headRes && headRes.resume) headRes.resume(); } catch (e) {}
                    doRequest('GET', effectiveUrl, headers, 5, (err2, getRes) => {
                        try {
                            if (err2) return resolve(false);
                            if (getRes.statusCode !== 200 && getRes.statusCode !== 206) { getRes.resume(); return resolve(false); }
                            inspectStreamForImage(getRes).then((r) => resolve(r)).catch(() => resolve(false));
                        } catch (ex) { return resolve(false); }
                    });
                } catch (ex) { return resolve(false); }
            });
        } catch (ex) {
            return resolve(false);
        }
    });
}

// Check password requirements
module.exports.checkPasswordRequirements = function(password, requirements) {
    if ((requirements == null) || (requirements == '') || (typeof requirements != 'object')) return true;
    if (requirements.min) { if (password.length < requirements.min) return false; }
    if (requirements.max) { if (password.length > requirements.max) return false; }
    var numeric = 0, lower = 0, upper = 0, nonalpha = 0;
    for (var i = 0; i < password.length; i++) {
        if (/\d/.test(password[i])) { numeric++; }
        if (/[a-z]/.test(password[i])) { lower++; }
        if (/[A-Z]/.test(password[i])) { upper++; }
        if (/\W/.test(password[i])) { nonalpha++; }
    }
    if (requirements.numeric && (numeric < requirements.numeric)) return false;
    if (requirements.lower && (lower < requirements.lower)) return false;
    if (requirements.upper && (upper < requirements.upper)) return false;
    if (requirements.nonalpha && (nonalpha < requirements.nonalpha)) return false;
    return true;
}


// Limits the number of tasks running to a fixed limit placing the rest in a pending queue.
// This is useful to limit the number of agents upgrading at the same time, to not swamp 
// the network with traffic.
module.exports.createTaskLimiterQueue = function (maxTasks, maxTaskTime, cleaningInterval) {
    var obj = { maxTasks: maxTasks, maxTaskTime: (maxTaskTime * 1000), nextTaskId: 0, currentCount: 0, current: {}, pending: [[], [], []], timer: null };

    // Add a task to the super queue
    // Priority: 0 = High, 1 = Medium, 2 = Low
    obj.launch = function (func, arg, pri) {
        if (typeof pri != 'number') { pri = 2; }
        if (obj.currentCount < obj.maxTasks) {
            // Run this task now
            const id = obj.nextTaskId++;
            obj.current[id] = Date.now() + obj.maxTaskTime;
            obj.currentCount++;
            //console.log('ImmidiateLaunch ' + id);
            func(arg, id, obj); // Start the task
            if (obj.timer == null) { obj.timer = setInterval(obj.clean, cleaningInterval * 1000); }
        } else {
            // Hold this task
            //console.log('Holding');
            obj.pending[pri].push({ func: func, arg: arg });
        }
    }

    // Called when a task is completed
    obj.completed = function (taskid) {
        //console.log('Completed ' + taskid);
        if (obj.current[taskid]) { delete obj.current[taskid]; obj.currentCount--; } else { return; }
        while ((obj.currentCount < obj.maxTasks) && ((obj.pending[0].length > 0) || (obj.pending[1].length > 0) || (obj.pending[2].length > 0))) {
            // Run this task now
            var t = null;
            if (obj.pending[0].length > 0) { t = obj.pending[0].shift(); }
            else if (obj.pending[1].length > 0) { t = obj.pending[1].shift(); }
            else if (obj.pending[2].length > 0) { t = obj.pending[2].shift(); }
            const id = obj.nextTaskId++;
            obj.current[id] = Date.now() + obj.maxTaskTime;
            obj.currentCount++;
            //console.log('PendingLaunch ' + id);
            t.func(t.arg, id, obj); // Start the task
        }
        if ((obj.currentCount == 0) && (obj.pending[0].length == 0) && (obj.pending[1].length == 0) && (obj.pending[2].length == 0) && (obj.timer != null)) {
            // All done, clear the timer
            clearInterval(obj.timer); obj.timer = null;
        }
    }

    // Look for long standing tasks and clean them up
    obj.clean = function () {
        const t = Date.now();
        for (var i in obj.current) { if (obj.current[i] < t) { obj.completed(parseInt(i)); } }
    }

    return obj;
}

// Convert string translations to a standardized JSON we can use in GitHub
// Strings are sorder by english source and object keys are sorted
module.exports.translationsToJson = function(t) {
    var arr2 = [], arr = t.strings;
    for (var i in arr) {
        var names = [], el = arr[i], el2 = {};
        for (var j in el) { names.push(j); }
        names.sort(function (a, b) { if (a == b) { return 0; } if (a == 'xloc') { return 1; } if (b == 'xloc') { return -1; } return a - b });
        for (var j in names) { el2[names[j]] = el[names[j]]; }
        if (el2.xloc != null) { el2.xloc.sort(); }
        arr2.push(el2);
    }
    arr2.sort(function (a, b) { if (a.en > b.en) return 1; if (a.en < b.en) return -1; return 0; });
    return JSON.stringify({ strings: arr2 }, null, '  ');
}

module.exports.copyFile = function(source, target, cb) {
    var cbCalled = false, rd = fs.createReadStream(source);
    rd.on('error', function (err) { done(err); });
    var wr = fs.createWriteStream(target);
    wr.on('error', function (err) { done(err); });
    wr.on('close', function (ex) { done(); });
    rd.pipe(wr);
    function done(err) { if (!cbCalled) { cb(err); cbCalled = true; } }
}

module.exports.meshServerRightsArrayToNumber = function (val) {
    if (val == null) return null;
    if (typeof val == 'number') return val;
    if (Array.isArray(val)) {
        var newAccRights = 0;
        for (var j in val) {
            var r = val[j].toLowerCase();
            if (r == 'fulladmin') { newAccRights = 4294967295; } // 0xFFFFFFFF
            if (r == 'serverbackup') { newAccRights |= 1; }
            if (r == 'manageusers') { newAccRights |= 2; }
            if (r == 'serverrestore') { newAccRights |= 4; }
            if (r == 'fileaccess') { newAccRights |= 8; }
            if (r == 'serverupdate') { newAccRights |= 16; }
            if (r == 'locked') { newAccRights |= 32; }
            if (r == 'nonewgroups') { newAccRights |= 64; }
            if (r == 'notools') { newAccRights |= 128; }
            if (r == 'usergroups') { newAccRights |= 256; }
            if (r == 'recordings') { newAccRights |= 512; }
            if (r == 'locksettings') { newAccRights |= 1024; }
            if (r == 'allevents') { newAccRights |= 2048; }
            if (r == 'nonewdevices') { newAccRights |= 4096; }
        }
        return newAccRights;
    }
    return null;
}

// Sort an object by key
module.exports.sortObj = function (obj) { return Object.keys(obj).sort().reduce(function (result, key) { result[key] = obj[key]; return result; }, {}); }

// Validate an object to make sure it can be stored in MongoDB
module.exports.validateObjectForMongo = function (obj, maxStrLen) {
    return validateObjectForMongoRec(obj, maxStrLen);
}

function validateObjectForMongoRec(obj, maxStrLen) {
    if (typeof obj != 'object') return false;
    for (var i in obj) {
        // Check the key name is not too long
        if (i.length > 100) return false;
        // Check if all chars are alpha-numeric or underscore.
        for (var j in i) { const c = i.charCodeAt(j); if ((c < 48) || ((c > 57) && (c < 65)) || ((c > 90) && (c < 97) && (c != 95)) || (c > 122)) return false; }
        // If the value is a string, check it's not too long
        if ((typeof obj[i] == 'string') && (obj[i].length > maxStrLen)) return false;
        // If the value is an object, check it.
        if ((typeof obj[i] == 'object') && (Array.isArray(obj[i]) == false) && (validateObjectForMongoRec(obj[i], maxStrLen) == false)) return false;
    }
    return true;
}

// Parse a version string of the type n.n.n.n
module.exports.parseVersion = function (verstr) {
    if (typeof verstr != 'string') return null;
    const r = [], verstrsplit = verstr.split('.');
    if (verstrsplit.length != 4) return null;
    for (var i in verstrsplit) {
        var n = parseInt(verstrsplit[i]);
        if (isNaN(n) || (n < 0) || (n > 65535)) return null;
        r.push(n);
    }
    return r;
}

// Move old files. If we are about to overwrite a file, we can move if first just in case the change needs to be reverted
module.exports.moveOldFiles = function (filelist) {
    // Fine an old extension that works for all files in the file list
    var oldFileExt, oldFileExtCount = 0, extOk;
    do {
        extOk = true;
        if (++oldFileExtCount == 1) { oldFileExt = '-old'; } else { oldFileExt = '-old' + oldFileExtCount; }
        for (var i in filelist) { if (fs.existsSync(filelist[i] + oldFileExt) == true) { extOk = false; } }
    } while (extOk == false);
    for (var i in filelist) { try { fs.renameSync(filelist[i], filelist[i] + oldFileExt); } catch (ex) { } }
}

// Convert strArray to Array, returns array if strArray or null if any other type
module.exports.convertStrArray = function (object, split) {
    if (split && typeof object === 'string') {
        return object.split(split)
    } else if (typeof object === 'string') {
        return Array(object);
    } else if (Array.isArray(object)) {
        return object
    } else {
        return []
    }
}

module.exports.uniqueArray = function (a) {
    var seen = {};
    var out = [];
    var len = a.length;
    var j = 0;
    for(var i = 0; i < len; i++) {
         var item = a[i];
         if(seen[item] !== 1) {
               seen[item] = 1;
               out[j++] = item;
         }
    }
    return out;
}

// Replace placeholders in a string with values from an object or a function 
module.exports.replacePlaceholders = function (template, values) {
  return template.replace(/\{(\w+)\}/g, (match, key) => {
    if (typeof values === 'function') {
      return values(key);
    }
    else if (values && typeof values === 'object') {
      return values[key] !== undefined ? values[key] : match;
    }
    else {
      return values !== undefined ? values : match;
    }
  });
}

// Check number is at least above
module.exports.versionAtLeast = function (cur, min) {
    const a = cur.split('.').map(Number), b = min.split('.').map(Number);
    for (let i = 0; i < 3; i++) { const x = a[i] || 0, y = b[i] || 0; if (x !== y) return x > y; }
    return true;
}

// Check if a Node.js version (e.g. "22.21.1") satisfies an npm "engines.node" requirement
// (e.g. ">=22.12.0"). Self-contained, no external semver dependency. Handles operators
// (>=, >, <=, <, =, ~, ^), exact versions, space/comma-separated ranges (AND) and "||" alternatives (OR).
module.exports.nodeVersionSatisfies = function (cur, engineReq) {
    if (typeof engineReq != 'string') return true; // No requirement / can't parse -> don't block.
    engineReq = engineReq.trim();
    if (!engineReq) return true;
    function parseVersion(v) {
        var parts = String(v).trim().split('.');
        var out = [0, 0, 0];
        for (var i = 0; i < 3; i++) { var n = parseInt(parts[i], 10); out[i] = isNaN(n) ? 0 : n; }
        return out;
    }
    function compare(a, b) {
        var pa = parseVersion(a), pb = parseVersion(b);
        for (var i = 0; i < 3; i++) { if (pa[i] < pb[i]) return -1; if (pa[i] > pb[i]) return 1; }
        return 0;
    }
    function satisfiesBranch(branch) {
        var tokens = branch.trim().replace(/,/g, ' ').split(/\s+/);
        for (var k = 0; k < tokens.length; k++) {
            var token = tokens[k];
            if (!token) continue;
            var op = '=';
            var req = token;
            if (/^>=[^<]/.test(token)) { op = '>='; req = token.slice(2); }
            else if (/^<=[^>]/.test(token)) { op = '<='; req = token.slice(2); }
            else if (token.charAt(0) == '>') { op = '>'; req = token.slice(1); }
            else if (token.charAt(0) == '<') { op = '<'; req = token.slice(1); }
            else if (token.charAt(0) == '=') { op = '='; req = token.slice(1); }
            else if (token.charAt(0) == '~' || token.charAt(0) == '^') { op = '~'; req = token.slice(1); }
            else { op = '='; req = token; }
            req = req.trim().replace(/^v/, '').trim();
            if (!/[0-9]/.test(req)) return true; // Can't parse this requirement -> don't block the update.
            var c = compare(cur, req);
            if (op == '>=' && !(c >= 0)) return false;
            else if (op == '>' && !(c > 0)) return false;
            else if (op == '<=' && !(c <= 0)) return false;
            else if (op == '<' && !(c < 0)) return false;
            else if (op == '=' && c != 0) return false;
            else if (op == '~' && !(c >= 0)) return false; // Approximate prerelease/range as >=
        }
        return true;
    }
    var branches = engineReq.split('||');
    for (var j = 0; j < branches.length; j++) { if (satisfiesBranch(branches[j])) return true; }
    return false;
}