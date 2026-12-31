/**
* @description MeshCentral web configuration editor, reads and writes config.json for the "Edit server configuration" dialog
* @license Apache-2.0
* @version v0.0.1
*/

/*jslint node: true */
/*jshint node: true */
/*jshint strict:false */
/*jshint -W097 */
/*jshint esversion: 6 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_CONFIG_SIZE = 4 * 1024 * 1024; // config.json files larger than this are refused
const MAX_BACKUPS = 20; // Number of config.json backups kept in meshcentral-data/config-backups

// The editor is off unless "webConfigEditor": true is set in the settings section of config.json (or --webconfigeditor on the command line)
function isEnabled(parent) {
    return ((parent != null) && (parent.config != null) && (parent.config.settings != null) && (parent.config.settings.webconfigeditor === true));
}

// Returns null when config.json can be edited from the web site, or the reason it can't
function getReadOnlyReason(parent) {
    if ((parent.configurationFiles != null) || (parent.args.loadconfigfromdb != null) || (parent.args.vault != null)) {
        return "This server reads config.json from the database or Vault, edit it there and push it again.";
    }
    return null;
}

function getConfigFilePath(parent) {
    return require('./common.js').joinPath(parent.datapath, (typeof parent.args.configfile == 'string') ? parent.args.configfile : 'config.json');
}

function hashText(text) { return crypto.createHash('sha256').update(text, 'utf8').digest('hex'); }

function stripBom(text) { return ((typeof text == 'string') && (text.charCodeAt(0) == 0xFEFF)) ? text.substring(1) : text; }

// Read config.json and the schema. Calls back with { file, text, hash, schema, readonly, err }
function load(parent, callback) {
    const filePath = getConfigFilePath(parent);
    const result = { file: path.basename(filePath), readonly: getReadOnlyReason(parent) };
    fs.readFile(path.join(__dirname, 'meshcentral-config-schema.json'), 'utf8', function (err, schemaText) {
        if (err != null) { result.err = "Unable to read meshcentral-config-schema.json."; callback(result); return; }
        result.schema = schemaText;
        fs.readFile(filePath, 'utf8', function (err, text) {
            if (err != null) {
                if (err.code == 'ENOENT') { result.text = ''; result.hash = ''; } else { result.err = "Unable to read " + result.file + ": " + err.code; }
            } else {
                result.text = stripBom(text);
                result.hash = hashText(text);
                // Changes to config.json are only used once the server restarts. Tell the editor when the file is newer than this server process.
                try { result.restartNeeded = (fs.statSync(filePath).mtimeMs > (Date.now() - (process.uptime() * 1000))); } catch (ex) { }
            }
            callback(result);
        });
    });
}

// Check a new config.json before it's written. Returns a list of error strings, empty when the file is fine.
function validate(text) {
    const errors = [];
    if (typeof text != 'string') { return ["No configuration was sent."]; }
    if (Buffer.byteLength(text, 'utf8') > MAX_CONFIG_SIZE) { return ["The configuration is too large."]; }
    var config;
    try { config = JSON.parse(stripBom(text)); } catch (ex) { return ["The configuration is not valid JSON: " + ex.message]; }
    if ((config == null) || (typeof config != 'object') || Array.isArray(config)) { return ["The configuration must be a JSON object."]; }
    const keys = {};
    for (var i in config) { keys[i.toLowerCase()] = config[i]; }
    if ((keys.settings != null) && ((typeof keys.settings != 'object') || Array.isArray(keys.settings))) { errors.push("\"settings\" must be an object."); }
    if (keys.domains != null) {
        if ((typeof keys.domains != 'object') || Array.isArray(keys.domains)) {
            errors.push("\"domains\" must be an object.");
        } else {
            for (var j in keys.domains) {
                // Same rule as getConfig() in meshcentral.js, the server won't start otherwise
                if ((j.indexOf('/') >= 0) || (j.indexOf(' ') >= 0)) { errors.push("Domain \"" + j + "\": domain names can't have spaces or /."); }
                if ((keys.domains[j] == null) || (typeof keys.domains[j] != 'object') || Array.isArray(keys.domains[j])) { errors.push("Domain \"" + j + "\" must be an object."); }
            }
        }
    }
    return errors;
}

// Copy the current config.json into meshcentral-data/config-backups and drop the oldest backups
function backup(parent, filePath, text) {
    const backupPath = path.join(parent.datapath, 'config-backups');
    try { fs.mkdirSync(backupPath); } catch (ex) { }
    const now = new Date(), pad = function (n) { return ('0' + n).slice(-2); };
    const stamp = now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds());
    const name = path.basename(filePath, '.json') + '-' + stamp + '.json';
    fs.writeFileSync(path.join(backupPath, name), text, 'utf8');
    try {
        const prefix = path.basename(filePath, '.json') + '-';
        const files = fs.readdirSync(backupPath).filter(function (f) { return f.startsWith(prefix) && f.endsWith('.json'); }).sort();
        while (files.length > MAX_BACKUPS) { fs.unlinkSync(path.join(backupPath, files.shift())); }
    } catch (ex) { }
    return 'config-backups/' + name;
}

// Write a new config.json. "expectedHash" is the hash given by load(), the save is refused if the file changed since.
// Calls back with { hash, backup } or { err, errors }
function save(parent, text, expectedHash, callback) {
    const readonly = getReadOnlyReason(parent);
    if (readonly != null) { callback({ err: readonly }); return; }
    const errors = validate(text);
    if (errors.length > 0) { callback({ err: "The configuration was not saved.", errors: errors }); return; }

    const filePath = getConfigFilePath(parent);
    var current = null, mode;
    try { current = fs.readFileSync(filePath, 'utf8'); mode = fs.statSync(filePath).mode; } catch (ex) { if (ex.code != 'ENOENT') { callback({ err: "Unable to read " + path.basename(filePath) + ": " + ex.code }); return; } }
    const currentHash = (current == null) ? '' : hashText(current);
    if ((typeof expectedHash != 'string') || (expectedHash !== currentHash)) {
        callback({ err: path.basename(filePath) + " was changed by someone else since it was loaded. Reload it and make your changes again.", changed: true });
        return;
    }

    var backupName = null;
    try {
        if (current != null) { backupName = backup(parent, filePath, current); }
        // Write to a temporary file first so a failed write can't leave a half written config.json
        const tempPath = filePath + '.tmp';
        fs.writeFileSync(tempPath, text, (mode != null) ? { encoding: 'utf8', mode: mode & 0o777 } : 'utf8');
        fs.renameSync(tempPath, filePath);
    } catch (ex) {
        callback({ err: "Unable to write " + path.basename(filePath) + ": " + (ex.code || ex.message) });
        return;
    }
    callback({ hash: hashText(text), backup: backupName });
}

// Restart the server the same way as the "resetserver" console command: the watchdog process starts it again.
function restart() {
    setTimeout(function () { console.log("Server restart..."); process.exit(0); }, 1000);
}

module.exports = { isEnabled: isEnabled, getReadOnlyReason: getReadOnlyReason, load: load, validate: validate, save: save, restart: restart, hashText: hashText };
