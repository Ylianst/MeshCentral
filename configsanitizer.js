/**
* @description MeshCentral config.json sanitizer and encrypted backup helper
* @license Apache-2.0
* @version v0.0.1
*
* The sanitizing rules are ported from MeshCentral-config-sanitizer by Melo-Professional
* (https://github.com/Melo-Professional/MeshCentral-config-sanitizer), Apache-2.0 licensed.
* The sanitized output is meant to be safe to paste into a GitHub issue or forum post.
*/

/*jslint node: true */
/*jshint node: true */
/*jshint strict:false */
/*jshint -W097 */
/*jshint esversion: 6 */
'use strict';

// Keys whose values are branding/free text and are always redacted
const redactKeys = [
    'Title', 'title', 'title2', 'subtitle', 'titlePicture', 'loginPicture',
    'welcomePicture', 'welcomeText', 'pwaLogo', 'meshMessengerTitle',
    'image', 'loginfooter', 'footer', 'filename'
].map(function (k) { return k.toLowerCase(); });

// Keys whose values are replaced with "REDACTED". Dotted entries match on the parent path.
const sensitiveKeys = new Set(redactKeys.concat([
    'key', 'password', 'secret', 'clientSecret', 'clientId',
    'authCookieEncryptionKey', 'agentAuthToken', 'bindPw', 'bindDn',
    'connectionString', 'sessionKey', 'orphanAgentUser', 'pass', 'ssid',
    'certfiles', 'user', 'names', 'clientid', 'clientsecret',
    'refreshToken', 'tenantid', 'keyfile', 'apikey', 'token', 'runas',
    'loginfooter', 'footer', 'agentKey', 'loginKey', 'zipPassword',
    'syslogauth', 'dbRecordsEncryptKey', 'dbRecordsDecryptKey',
    'dbEncryptKey', 'certificatePrivateKeyPassword', 'id',
    'newMebxPassword', 'username', 'from', 'agentCoreDumpUsers', 'kid',
    'hmackey', 'mongoDb', 'mongoDbName', 'webPush.email', 'ldapOptions.bindDN',
    'ldapOptions.bindCredentials', 'ldapOptions.searchBase', 'LDAPSiteAdminGroups',
    'ldapUserRequiredGroupMembership', 'client_secret', 'client_id', 'tenant_id'
]).map(function (k) { return k.toLowerCase(); }));

// Keys that hold "user/domain/name" style paths
const userGroupKeys = [
    'manageAllDeviceGroups', 'manageCrossDomain', 'adminAccounts',
    'InterUserMessaging', 'newAccountsUserGroups'
].map(function (k) { return k.toLowerCase(); });

// Sections where every value is redacted
const redactSectionsSet = new Set([
    'agentCustomization', 'agentFileInfo', 'assistantCustomization', 'androidCustomization'
].map(function (k) { return k.toLowerCase(); }));

// Base domains that are never redacted
const whitelistedDomains = new Set(['meshcentral.com', 'cloudflare.com', 'google.com']);

// Top-level domains that mark a string as a host name. The upstream tool downloads the IANA list
// in the browser; the server stays offline and uses this list instead.
const tlds = new Set([
    'com', 'net', 'org', 'info', 'biz', 'name', 'pro', 'io', 'ai', 'co', 'cc', 'tv', 'xyz', 'online', 'site',
    'dev', 'app', 'cloud', 'tech', 'systems', 'services', 'solutions', 'support', 'it', 'company', 'group',
    'network', 'host', 'link', 'live', 'world', 'digital', 'email', 'one', 'top', 'eu', 'asia', 'global',
    'edu', 'gov', 'mil', 'int', 'local', 'lan', 'internal', 'home', 'corp', 'intranet', 'localdomain', 'arpa',
    'be', 'de', 'fr', 'es', 'pt', 'nl', 'ch', 'se', 'no', 'fi', 'dk', 'ie', 'at', 'pl', 'cz', 'sk', 'hu',
    'ro', 'bg', 'gr', 'hr', 'si', 'rs', 'ua', 'ru', 'by', 'lt', 'lv', 'ee', 'is', 'lu', 'li', 'mt', 'cy', 'tr',
    'br', 'ar', 'cl', 'mx', 'pe', 'uy', 'py', 've', 'ec', 'bo', 'ca', 'us', 'uk', 'gg', 'je', 'im',
    'jp', 'cn', 'in', 'kr', 'sg', 'hk', 'tw', 'th', 'vn', 'my', 'id', 'ph', 'pk', 'bd', 'lk', 'np',
    'au', 'nz', 'za', 'ng', 'ke', 'eg', 'ma', 'il', 'ae', 'sa', 'qa', 'ir', 'me', 'to', 'ws', 'fm', 'gl', 'nu'
]);

const domainRegex = /\b(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}\b/g;
const ipRegex = /\b(?:(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(?:25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\b/g;

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function isInternalIP(ip) {
    const p = ip.split('.').map(Number);
    if ((p.length !== 4) || p.some(function (x) { return (x < 0) || (x > 255); })) return false;
    return (p[0] === 127) || (p[0] === 10) || ((p[0] === 172) && (p[1] >= 16) && (p[1] <= 31)) || ((p[0] === 192) && (p[1] === 168));
}

// Base domain is the last two labels, or three for country second-level domains such as example.co.uk
const secondLevels = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac', 'or', 'ne', 'go', 'gob', 'mil']);
function getBaseDomain(full) {
    const parts = full.split('.');
    if (parts.length < 2) return full;
    if ((parts.length > 2) && (parts[parts.length - 1].length == 2) && secondLevels.has(parts[parts.length - 2].toLowerCase())) return parts.slice(-3).join('.');
    return parts.slice(-2).join('.');
}

// Apply a function to every string value (keys are left alone)
function mapStrings(obj, func) {
    if (typeof obj === 'string') return func(obj);
    if (Array.isArray(obj)) return obj.map(function (v) { return mapStrings(v, func); });
    if ((obj !== null) && (typeof obj === 'object')) { const r = {}; for (const k of Object.keys(obj)) { r[k] = mapStrings(obj[k], func); } return r; }
    return obj;
}

function forEachString(obj, func, skipKey) {
    if (typeof obj === 'string') { func(obj); }
    else if (Array.isArray(obj)) { obj.forEach(function (v) { forEachString(v, func, skipKey); }); }
    else if ((obj !== null) && (typeof obj === 'object')) { for (const k of Object.keys(obj)) { if (k !== skipKey) { forEachString(obj[k], func, skipKey); } } }
}

function collectIPs(obj) {
    const ips = new Set();
    forEachString(obj, function (s) { const m = s.match(ipRegex); if (m) { m.forEach(function (ip) { if (!isInternalIP(ip)) { ips.add(ip); } }); } });
    return ips;
}

function collectBaseDomains(obj) {
    const bases = new Set();
    forEachString(obj, function (s) {
        const m = s.match(domainRegex);
        if (m == null) return;
        m.forEach(function (full) {
            const base = getBaseDomain(full).toLowerCase();
            if (!tlds.has(base.split('.').pop())) return;
            if (!whitelistedDomains.has(base)) { bases.add(base); }
        });
    }, '$schema');
    return bases;
}

// Split "user/group/name" or "user/name" (name may include @email.domain)
function parseUserPath(path) {
    const parts = path.substring(5).split('/');
    let user = parts[parts.length - 1], group = (parts.length > 1) ? parts[0] : null, emailDomain = '';
    const at = user.indexOf('@');
    if (at >= 0) { emailDomain = user.substring(at); user = user.substring(0, at); }
    return { group: group, user: user, emailDomain: emailDomain };
}

function collectUsersAndGroups(obj) {
    const userMap = new Map(), groupMap = new Map();
    function recurse(cur) {
        if (Array.isArray(cur)) { cur.forEach(recurse); return; }
        if ((cur === null) || (typeof cur !== 'object')) return;
        for (const key of Object.keys(cur)) {
            const value = cur[key];
            if (userGroupKeys.includes(key.toLowerCase()) && Array.isArray(value)) {
                value.forEach(function (path) {
                    if ((typeof path !== 'string') || !path.startsWith('user/')) return;
                    const u = parseUserPath(path);
                    if (u.user && !userMap.has(u.user)) { userMap.set(u.user, 'user-' + (userMap.size + 1)); }
                    if (u.group && !groupMap.has(u.group)) { groupMap.set(u.group, 'domain-' + (groupMap.size + 1)); }
                });
            } else if ((key.toLowerCase() === 'orphanagentuser') && (typeof value === 'string')) {
                if (!userMap.has(value)) { userMap.set(value, 'user-' + (userMap.size + 1)); }
            } else {
                recurse(value);
            }
        }
    }
    recurse(obj);
    return { userMap: userMap, groupMap: groupMap };
}

function sanitizeUserGroups(obj, userMap, groupMap) {
    return mapStrings(obj, function (s) {
        if (!s.startsWith('user/')) return s;
        const u = parseUserPath(s);
        const user = userMap.get(u.user) || u.user;
        return 'user/' + ((u.group !== null) ? ((groupMap.get(u.group) || u.group) + '/') : '') + user + u.emailDomain;
    });
}

function redactSections(obj, inSection) {
    if ((obj === null) || (typeof obj !== 'object')) return inSection ? 'REDACTED' : obj;
    if (Array.isArray(obj)) return obj.map(function (v) { return redactSections(v, inSection); });
    const r = {};
    for (const k of Object.keys(obj)) { r[k] = redactSections(obj[k], inSection || redactSectionsSet.has(k.toLowerCase())); }
    return r;
}

function replaceSensitive(obj, userMap, path) {
    if ((obj === null) || (typeof obj !== 'object')) return obj;
    if (Array.isArray(obj)) return obj.map(function (v) { return replaceSensitive(v, userMap, path); });
    const r = {};
    for (const key of Object.keys(obj)) {
        const keyLower = key.toLowerCase();
        let match = sensitiveKeys.has(keyLower);
        for (let i = path.length - 1, suffix = keyLower; (match == false) && (i >= 0); i--) {
            suffix = path[i].toLowerCase() + '.' + suffix;
            match = sensitiveKeys.has(suffix);
        }
        if (!match) { r[key] = replaceSensitive(obj[key], userMap, path.concat([key])); }
        else if ((keyLower === 'orphanagentuser') && (typeof obj[key] === 'string') && userMap.has(obj[key])) { r[key] = userMap.get(obj[key]); }
        else { r[key] = 'REDACTED'; }
    }
    return r;
}

// Build one regex that replaces every key of the map. Longest keys go first so "1.2.3.45" is
// never partly rewritten by "1.2.3.4"; the lookarounds keep matches on whole IPs / labels.
function buildReplacer(map, boundary) {
    const keys = Object.keys(map).sort(function (a, b) { return b.length - a.length; });
    if (keys.length == 0) return function (s) { return s; };
    const re = new RegExp('(?<!' + boundary + ')(?:' + keys.map(escapeRegExp).join('|') + ')(?!' + boundary + ')', 'gi');
    return function (s) { return s.replace(re, function (m) { return map[m.toLowerCase()]; }); };
}

/**
 * Sanitize a MeshCentral config.json.
 * @param {string|object} config The config file text or parsed object
 * @returns {string} Pretty-printed sanitized JSON
 */
function sanitizeConfig(config) {
    let obj = config;
    if (typeof config === 'string') { obj = JSON.parse(config.replace(/^﻿/, '')); }

    const ug = collectUsersAndGroups(obj);

    // External IP addresses become REDACTED_IP-n
    const ipMap = {};
    Array.from(collectIPs(obj)).sort().forEach(function (ip, i) { ipMap[ip] = 'REDACTED_IP-' + (i + 1); });
    let sanitized = mapStrings(obj, buildReplacer(ipMap, '[0-9.]'));

    // Base domains become domain-n.com, sub-domains are kept
    const domainMap = {};
    Array.from(collectBaseDomains(sanitized)).forEach(function (base, i) { domainMap[base] = 'domain-' + (i + 1) + '.com'; });
    sanitized = mapStrings(sanitized, buildReplacer(domainMap, '[a-zA-Z0-9-]'));

    sanitized = sanitizeUserGroups(sanitized, ug.userMap, ug.groupMap);
    sanitized = redactSections(sanitized, false);
    sanitized = replaceSensitive(sanitized, ug.userMap, []);
    return JSON.stringify(sanitized, null, 2);
}

/**
 * Pack the config into an AES-256 encrypted ZIP (WinZip AES, opens with 7-Zip, WinRAR, Keka, etc.)
 * @param {string} data The config file text
 * @param {string} password The password chosen by the user
 * @param {string} name The file name inside the ZIP
 * @returns {Promise<Buffer>}
 */
function encryptConfig(data, password, name) {
    const zip = require('@zip.js/zip.js');
    const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { password: password, encryptionStrength: 3, zipCrypto: false, level: 9 });
    return writer.add(name || 'config.json', new zip.Uint8ArrayReader(Buffer.from(data, 'utf8')))
        .then(function () { return writer.close(); })
        .then(function (out) { return Buffer.from(out); });
}

module.exports = { sanitizeConfig: sanitizeConfig, encryptConfig: encryptConfig };
