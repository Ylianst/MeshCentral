/**
* @description MeshCentral mass deployment engine. Pushes files to, and runs Windows Command Prompt,
*              Windows PowerShell and Linux/BSD/macOS shell scripts on, many devices at once and tracks
*              the result of every device.
* @license Apache-2.0
* @version v0.0.1
*/

/*jslint node: true */
/*jshint node: true */
/*jshint strict:false */
/*jshint -W097 */
/*jshint esversion: 6 */
'use strict';

// This engine only uses agent commands that every agent already supports:
//   - 'runcommands' with reply:true, the agent runs cmd.exe, powershell.exe or /bin/sh with hidden stdio pipes
//     (no console window, nothing written to disk), feeds the script on stdin and returns the output when it exits.
//   - 'wget', the agent fetches a file from the server over HTTPS and writes it to disk.
// No change to the agent or to the agent core is required.
//
// To stay friendly with anti-virus software, scripts are never written to a temporary file, never base64 encoded
// and never passed through -EncodedCommand. PowerShell scripts are rebuilt from plain single-quoted string literals
// so AMSI sees the script as-is, CMD scripts are typed into cmd.exe line by line and shell scripts are passed to
// the shell through a quoted here-document.

module.exports.CreateMeshDeploy = function (parent) {
    const obj = {};
    const fs = require('fs');
    const path = require('path');
    const crypto = require('crypto');
    const common = require('./common.js');
    const server = parent.parent; // The main MeshCentral object

    // Device rights
    const MESHRIGHT_REMOTECONTROL = 0x00000008;
    const MESHRIGHT_NOFILES = 0x00000400;
    const MESHRIGHT_REMOTECOMMAND = 0x00020000;
    const MESHRIGHT_ADMIN = 0xFFFFFFFF;

    // Limits
    const MAX_NODES = 10000;            // Maximum devices in one job
    const MAX_FILES = 25;               // Maximum files in one job
    const MAX_SCRIPT = 256 * 1024;      // Maximum size of one script
    const MAX_OUTPUT = 128 * 1024;      // Output kept per device, the tail is kept
    const MAX_JOBS_PER_USER = 25;       // Jobs kept in the history of each user
    const JOB_KEEP_MS = 24 * 60 * 60 * 1000;     // Finished jobs are kept for 24 hours
    const STAGE_KEEP_MS = 2 * 60 * 60 * 1000;    // Uploaded files not used by a job are removed after 2 hours
    var HELPER_TIMEOUT_MS = 2 * 60 * 1000;     // Timeout of the folder preparation and file check steps
    var FETCH_START_MS = 4 * 60 * 1000;        // The agent must start the download within this time (cookie lasts 5 min)
    var STALL_MS = 3 * 60 * 1000;              // A download that does not grow for this long is started again
    var POLL_MS = 10 * 1000;                   // How often the file sizes are checked on the device during a download
    const MAX_FILE_ATTEMPTS = 3;                 // Attempts to download each file
    var RESUME_MS = 15 * 60 * 1000;            // How long to wait for a device that disconnected during a transfer
    const MAX_DISCONNECTS = 5;
    var TICK_MS = 15 * 1000;

    // Windows agent types, same list as isWindowsNode() in the web UI
    const WINDOWS_AGENTS = [1, 2, 3, 4, 21, 22, 34, 42, 43];

    // Command types, same values as the existing 'runcommands' command
    const TYPE_CMD = 1, TYPE_POWERSHELL = 2, TYPE_SHELL = 3;

    // Terminal target states
    const DONE_STATES = ['success', 'warning', 'failed', 'offline', 'skipped', 'cancelled', 'timeout'];

    const jobs = {};                    // jobid -> job
    const staged = {};                  // fileid -> staged file
    const busyNodes = {};               // nodeid -> target currently using this node
    var notifyTimer = null;
    var tickTimer = null;

    obj.stagePath = path.resolve(path.join(server.filespath, 'tmp'));

    //
    // Helpers
    //

    function randomId(len) { return crypto.randomBytes(len).toString('hex'); }
    function isWindowsAgent(node) { return (node != null) && (node.agent != null) && (WINDOWS_AGENTS.indexOf(node.agent.id) >= 0); }
    function isDone(target) { return DONE_STATES.indexOf(target.state) >= 0; }
    function debug(msg) { try { server.debug('meshdeploy', msg); } catch (ex) { } }

    // Remove the old part of a long output and keep the end
    function trimOutput(s) {
        if (typeof s != 'string') return '';
        if (s.length > MAX_OUTPUT) { s = '[... ' + (s.length - MAX_OUTPUT) + ' characters removed ...]\n' + s.substring(s.length - MAX_OUTPUT); }
        return s;
    }

    // Check a destination folder. Windows: absolute drive path. Others: absolute path.
    function checkWinFolder(p) {
        if (typeof p != 'string') return null;
        p = p.trim().split('/').join('\\');
        if ((p.length < 3) || (p.length > 240) || !/^[a-zA-Z]:\\/.test(p)) return null;
        if (/["%*?<>|\x00-\x1f]/.test(p.substring(2))) return null; // Characters cmd.exe can't safely quote
        while ((p.length > 3) && p.endsWith('\\')) { p = p.substring(0, p.length - 1); }
        return p;
    }
    function checkPosixFolder(p) {
        if (typeof p != 'string') return null;
        p = p.trim();
        if ((p.length < 1) || (p.length > 1024) || (p[0] != '/') || /[\x00-\x1f]/.test(p)) return null;
        while ((p.length > 1) && p.endsWith('/')) { p = p.substring(0, p.length - 1); }
        return p;
    }
    function winJoin(dir, name) { return dir.endsWith('\\') ? (dir + name) : (dir + '\\' + name); }
    function posixJoin(dir, name) { return dir.endsWith('/') ? (dir + name) : (dir + '/' + name); }

    // Quote for POSIX shell: 'abc' with ' written as '\''
    function shQuote(s) { return "'" + String(s).split("'").join("'\\''") + "'"; }

    // Quote for a PowerShell single quoted string. PowerShell also treats the typographic single quotes as quotes.
    function psQuote(s) { return "'" + String(s).replace(/['‘’‚‛]/g, function (c) { return c + c; }) + "'"; }

    //
    // Script builders, these produce the text the agent writes to the stdin of the shell
    //

    // Markers are written so that the marker never appears in the text of the command itself, only in its output.
    // This matters when running as a user on Linux where a terminal echoes the input.
    const MARK_BEGIN = '__MDBEGIN__', MARK_EXIT = '__MDEXIT__', MARK_STAT = '__MDSTAT__', MARK_DIR = '__MDDIR__';

    // Windows Command Prompt. Lines are typed into an interactive cmd.exe, with echo off.
    function buildCmd(script, env) {
        var lines = ['@echo off'];
        for (var i in env) { lines.push('set "' + i + '=' + env[i] + '"'); }
        lines.push('echo __MD^BEGIN__');
        // In a .bat file %% is a single %, but cmd.exe reading from stdin works like a console where % is used.
        lines.push(script.replace(/\r\n|\r/g, '\n').split('%%').join('%').split('\n').join('\r\n'));
        lines.push('echo.');
        lines.push('echo __MD^EXIT__:%ERRORLEVEL%:0');
        return lines.join('\r\n');
    }

    // Windows PowerShell. The script is rebuilt from plain single-quoted lines into a script block. This avoids the
    // line by line limits of "powershell -command -" with multi-line statements, without base64 or temporary files.
    function buildPowerShell(script, env) {
        var pre = [];
        for (var i in env) { pre.push('$env:' + i + '=' + psQuote(env[i]) + ';'); }
        var lines = script.replace(/\r\n|\r/g, '\n').split('\n');
        var quoted = [];
        for (var i = 0; i < lines.length; i++) { quoted.push(psQuote(lines[i])); }
        return 'try{[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch{};$ProgressPreference=\'SilentlyContinue\';' + pre.join('') +
            'Write-Output (\'__MD\'+\'BEGIN__\');$global:LASTEXITCODE=0;$Error.Clear();$__mdx=0;' +
            'try{& ([ScriptBlock]::Create(@(' + quoted.join(',') + ') -join "`n")) | Out-String -Stream -Width 4096}' +
            'catch{$__mdx=1;Write-Output (\'ERROR: \'+$_.Exception.Message)};' +
            'if(($LASTEXITCODE -ne $null) -and ($LASTEXITCODE -ne 0)){$__mdx=$LASTEXITCODE};' +
            'Write-Output (\'\'+\'__MD\'+\'EXIT__:\'+$__mdx+\':\'+$Error.Count)';
    }

    // Find the interpreter to use from a #! line, only simple interpreter paths are accepted.
    function getInterpreter(script) {
        var m = /^#!\s*([^\r\n]*)/.exec(script);
        if (m == null) return '/bin/sh -s';
        var parts = m[1].trim().split(/\s+/);
        if ((parts.length == 0) || (parts.length > 3)) return '/bin/sh -s';
        for (var i in parts) { if (!/^[A-Za-z0-9_.\/+=-]+$/.test(parts[i])) return '/bin/sh -s'; }
        var name = parts[parts.length - 1].split('/').pop();
        if (['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh', 'ash', 'busybox'].indexOf(name) >= 0) return parts.join(' ') + ' -s';
        return parts.join(' ') + ' -';
    }

    // Linux, BSD, macOS. The script is given to the shell using a quoted here-document, so nothing is expanded or written to disk.
    function buildShell(script, env) {
        script = script.replace(/\r\n|\r/g, '\n');
        if (!script.endsWith('\n')) { script += '\n'; }
        var eof = '__MD_EOF_' + randomId(8) + '__';
        var lines = [];
        for (var i in env) { lines.push(i + '=' + shQuote(env[i]) + '; export ' + i); }
        lines.push('echo "__MD""BEGIN__"');
        lines.push(getInterpreter(script) + " 2>&1 <<'" + eof + "'");
        return lines.join('\n') + '\n' + script + eof + '\necho "__MD""EXIT__:$?:0"';
    }

    // Build a command that optionally creates the destination folder and gets the size of each file (-1 if missing)
    function buildStat(target, job, createFolder) {
        var files = job.spec.files;
        if (target.os == 'win') {
            // PowerShell reads the live size of a file that is still being written. cmd.exe %~zF reads the directory
            // entry, which NTFS does not keep up to date while another process has the file open.
            var dir = target.folder, lines = [];
            if (createFolder) { lines.push('if (-not (Test-Path -LiteralPath ' + psQuote(dir) + ' -PathType Container)) { $null = New-Item -ItemType Directory -Force -Path ' + psQuote(dir) + ' -ErrorAction SilentlyContinue }'); }
            lines.push("if (Test-Path -LiteralPath " + psQuote(dir) + " -PathType Container) { '__MD'+'DIR__:1' } else { '__MD'+'DIR__:0' }");
            for (var i = 0; i < files.length; i++) {
                lines.push('$f = Get-Item -LiteralPath ' + psQuote(winJoin(dir, files[i].name)) + " -Force -ErrorAction SilentlyContinue; if ($f -and -not $f.PSIsContainer) { '__MD'+'STAT__:" + i + ":' + $f.Length } else { '__MD'+'STAT__:" + i + ":-1' }");
            }
            return { type: TYPE_POWERSHELL, cmds: buildPowerShell(lines.join('\n'), {}) };
        } else {
            var dir = target.folder, lines = ['echo "__MD""BEGIN__"'];
            if (createFolder) { lines.push('mkdir -p ' + shQuote(dir) + ' >/dev/null 2>&1'); }
            lines.push('if [ -d ' + shQuote(dir) + ' ]; then echo "__MD""DIR__:1"; else echo "__MD""DIR__:0"; fi');
            for (var i = 0; i < files.length; i++) {
                var f = shQuote(posixJoin(dir, files[i].name));
                lines.push('if [ -f ' + f + ' ]; then echo "__MD""STAT__:' + i + ':$(wc -c < ' + f + ' | tr -d \' \')"; else echo "__MD""STAT__:' + i + ':-1"; fi');
            }
            lines.push('echo "__MD""EXIT__:0:0"');
            return { type: TYPE_SHELL, cmds: lines.join('\n') };
        }
    }

    // Parse the output of a command: keep what is between the begin and exit markers.
    function parseResult(raw) {
        var s = (typeof raw == 'string') ? raw : '';
        s = s.split('\r\n').join('\n');
        var r = { output: '', exitCode: null, errors: 0, stats: {}, dir: null, complete: false };
        var b = s.indexOf(MARK_BEGIN + '\n');
        if (b >= 0) { s = s.substring(b + MARK_BEGIN.length + 1); }
        var re = new RegExp(MARK_EXIT + ':(-?\\d+):(\\d+)'), m = re.exec(s);
        if (m != null) {
            r.exitCode = parseInt(m[1]);
            r.errors = parseInt(m[2]);
            r.complete = true;
            s = s.substring(0, m.index);
        }
        // Read the stat and folder markers, and remove them from the output
        var out = [], lines = s.split('\n');
        for (var i = 0; i < lines.length; i++) {
            var ms = new RegExp('^\\s*' + MARK_STAT + ':(\\d+):(-?\\d*)').exec(lines[i]);
            if (ms != null) { r.stats[parseInt(ms[1])] = (ms[2] === '') ? 0 : parseInt(ms[2]); continue; }
            var md = new RegExp('^\\s*' + MARK_DIR + ':(\\d)').exec(lines[i]);
            if (md != null) { r.dir = (md[1] == '1'); continue; }
            out.push(lines[i]);
        }
        r.output = out.join('\n').replace(/^\n+/, '').replace(/\s+$/, '');
        return r;
    }

    //
    // Staged files, uploaded by the browser to the server before the job is created
    //

    // Called by the web server with files received in a multipart post, each { name, size, tempPath }.
    // The files are moved into the server temporary folder. Calls func(err, [{ id, name, size }]).
    obj.stageFiles = function (user, domain, files, func) {
        try { fs.mkdirSync(server.filespath); } catch (ex) { }
        try { fs.mkdirSync(obj.stagePath); } catch (ex) { }
        var r = [], pending = files.length, failed = false;
        if (pending == 0) { func(null, r); return; }
        for (var i in files) {
            const f = files[i], id = randomId(16), tmpname = 'md-' + id, dest = path.join(obj.stagePath, tmpname);
            const done = function (err) {
                if (err) { failed = true; fs.unlink(f.tempPath, function () { }); }
                else { staged[id] = { id: id, userid: user._id, domainid: domain.id, name: f.name, size: f.size, tmpname: tmpname, time: Date.now(), refs: 0 }; r.push({ id: id, name: f.name, size: f.size }); }
                if (--pending > 0) return;
                startTick();
                if (failed) { for (var j in r) { staged[r[j].id].refs = 1; releaseFile(r[j].id); } func('Unable to store the uploaded file'); return; }
                func(null, r);
            }
            fs.rename(f.tempPath, dest, function (err) {
                if (err && (err.code === 'EXDEV')) {
                    // Different file system, copy and remove the original
                    common.copyFile(f.tempPath, dest, function (err2) { fs.unlink(f.tempPath, function () { }); done(err2); });
                } else { done(err); }
            });
        }
    }

    // Stage copies of files that are elsewhere on the server (Shared Files), for a retry. Calls func(err, [fileid]).
    function stageCopies(user, domain, list, func) {
        try { fs.mkdirSync(obj.stagePath, { recursive: true }); } catch (ex) { }
        var ids = [], pending = list.length, failed = false;
        list.forEach(function (x, i) {
            const id = randomId(16), tmpname = 'md-' + id;
            fs.copyFile(x.src, path.join(obj.stagePath, tmpname), function (err) {
                if (err) { failed = true; } else { staged[id] = { id: id, userid: user._id, domainid: domain.id, name: x.name, size: x.size, tmpname: tmpname, time: Date.now(), refs: 0 }; ids[i] = id; }
                if (--pending > 0) return;
                startTick();
                if (failed) { for (var j in ids) { if (ids[j]) { staged[ids[j]].refs = 1; releaseFile(ids[j]); } } func('Unable to copy the files from Shared Files'); return; }
                func(null, ids);
            });
        });
    }

    function releaseFile(id) {
        const f = staged[id];
        if (f == null) return;
        if (--f.refs > 0) return;
        delete staged[id];
        const p = path.join(obj.stagePath, f.tmpname);
        fs.unlink(p, function (err) { if (err && (err.code != 'ENOENT')) { setTimeout(function () { fs.unlink(p, function () { }); }, 60000); } });
    }

    // Release the server copy of the files of a job, once
    function releaseJobFiles(job) {
        if (job.filesReleased) return;
        job.filesReleased = true;
        job.filesReleasedAt = Date.now();
        for (var i in job.spec.files) { if (job.spec.files[i].id != null) { releaseFile(job.spec.files[i].id); } }
    }

    // By default the server copy is deleted as soon as every device of the job has the files. If a device did not
    // get them (failed, offline, cancelled), the copy stays until the job leaves the history, so Retry can send it.
    // With keepDays, it is always kept until the job leaves the history.
    function checkReleaseFiles(job) {
        if (job.filesReleased || (job.spec.files.length == 0) || (job.spec.keepDays > 0)) return;
        for (var i in job.targets) { var t = job.targets[i]; if ((t.folder != null) && (t.filesDone !== true)) return; }
        releaseJobFiles(job);
        debug('Job ' + job.id + ': files delivered, server copy deleted');
        notify(job, null);
    }

    //
    // Shared Files. When the server has the shared files of the domain (getSharedFileRights), a copy of the
    // pushed files can be saved there. Folder: files/domain[-id]/shared-all, same as the web server uses.
    //

    function sharedInfo(user, domain) {
        if ((typeof parent.getSharedFileRights != 'function') || (typeof parent.getSharedFilesId != 'function')) return null;
        const id = parent.getSharedFilesId(domain), rights = parent.getSharedFileRights(user, id, domain);
        if (!(rights > 0)) return null;
        return { id: id, write: (rights >= 2), name: ((typeof domain.sharedfilesname == 'string') && (domain.sharedfilesname != '')) ? domain.sharedfilesname : 'Shared Files' };
    }
    obj.getCaps = function (user, domain) { const sh = sharedInfo(user, domain); return { shared: (sh != null && sh.write) ? { name: sh.name } : null }; };

    function sharedRoot(domain) { return path.join(server.filespath, ((domain.id == '') ? 'domain' : ('domain-' + domain.id)), 'shared-all'); }

    function folderSize(p) {
        var total = 0;
        try { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const x = path.join(p, e.name); if (e.isDirectory()) { total += folderSize(x); } else if (e.isFile()) { try { total += fs.statSync(x).size; } catch (ex) { } } } } catch (ex) { }
        return total;
    }

    // A file name not used yet in this folder: "name (2).ext", "name (3).ext"...
    function freeName(dir, name) {
        if (!fs.existsSync(path.join(dir, name))) return name;
        var dot = name.lastIndexOf('.'), base = (dot > 0) ? name.substring(0, dot) : name, ext = (dot > 0) ? name.substring(dot) : '';
        for (var i = 2; i < 1000; i++) { var n = base + ' (' + i + ')' + ext; if (!fs.existsSync(path.join(dir, n))) return n; }
        return null;
    }

    // Copy the staged files of a job to the shared files. The staged files are held until the copy is done.
    function saveToShared(job, user, domain) {
        const sh = sharedInfo(user, domain);
        const result = job.shared = { folder: job.spec.sharedFolder, files: [], error: null, done: false };
        if ((sh == null) || !sh.write) { result.error = 'No rights to add files to Shared Files'; result.done = true; return; }
        const dir = path.join(sharedRoot(domain), job.spec.sharedFolder);
        var need = 0; for (var i in job.spec.files) { need += job.spec.files[i].size; }
        const quota = (typeof parent.getQuota == 'function') ? parent.getQuota(sh.id, domain) : null;
        if ((typeof quota == 'number') && (quota > 0) && ((folderSize(sharedRoot(domain)) + need) > quota)) { result.error = 'Not enough space in ' + sh.name; result.done = true; return; }
        try { fs.mkdirSync(dir, { recursive: true }); } catch (ex) { result.error = 'Unable to create the folder in ' + sh.name; result.done = true; return; }
        var pending = job.spec.files.length;
        job.spec.files.forEach(function (f) {
            const st = staged[f.id]; if (st != null) { st.refs++; }
            const name = freeName(dir, f.name);
            const done = function (err) {
                if (err) { result.error = 'Unable to copy ' + f.name + ' to ' + sh.name; }
                else { result.files.push({ name: name, size: f.size, path: path.join(dir, name), src: f.id }); }
                releaseFile(f.id);
                if (--pending > 0) return;
                result.done = true;
                // Tell the users who see the shared files to refresh their file list
                try { server.DispatchEvent((typeof parent.getFileChangeTargets == 'function') ? parent.getFileChangeTargets(user, sh.id) : [user._id], obj, 'updatefiles'); } catch (ex) { }
                notify(job, null);
            };
            if (name == null) { done(new Error('name')); return; }
            fs.copyFile(path.join(obj.stagePath, f.tmpname), path.join(dir, name), fs.constants.COPYFILE_EXCL, done);
        });
    }

    //
    // Job creation
    //

    // Create a job. args: user, domain, sessionid, req (for the audit), command (from the browser), func(err, job)
    obj.createJob = function (user, domain, req, command, func, internal) {
        if ((command == null) || (typeof command != 'object')) { func('Invalid request'); return; }
        if (common.validateStrArray(command.nodeids, 1, 256) == false) { func('Invalid device list'); return; }
        if (command.nodeids.length > MAX_NODES) { func('Too many devices'); return; }

        // Files
        var files = [];
        if (command.files != null) {
            if (common.validateStrArray(command.files, 1, 64) == false) { func('Invalid file list'); return; }
            if (command.files.length > MAX_FILES) { func('Too many files'); return; }
            for (var i in command.files) {
                const f = staged[command.files[i]];
                if ((f == null) || (f.userid != user._id) || (f.domainid != domain.id)) { func('Uploaded file expired, upload it again'); return; }
                for (var j in files) { if (files[j].name.toLowerCase() == f.name.toLowerCase()) { func('Two files have the same name: ' + f.name); return; } }
                files.push(f);
            }
        }

        // Retry of devices that already have the files: the files are known but no longer on the server (tmpname null)
        if ((internal != null) && Array.isArray(internal.reuseFiles) && (files.length == 0)) {
            for (var i in internal.reuseFiles) { const f = internal.reuseFiles[i]; files.push({ id: null, name: f.name, size: f.size, tmpname: null, refs: 0, gone: true }); }
        }

        // Destination folders
        var winPath = null, linuxPath = null;
        if (files.length > 0) {
            if ((command.winPath != null) && (command.winPath !== '')) { winPath = checkWinFolder(command.winPath); if (winPath == null) { func('Invalid Windows folder'); return; } }
            if ((command.linuxPath != null) && (command.linuxPath !== '')) { linuxPath = checkPosixFolder(command.linuxPath); if (linuxPath == null) { func('Invalid Linux/macOS folder'); return; } }
            for (var i in files) {
                if ((winPath != null) && /[%"]/.test(files[i].name)) { func('File name not supported on Windows: ' + files[i].name); return; }
            }
        }

        // Scripts
        var winScript = null, linuxScript = null, winType = TYPE_POWERSHELL;
        if (typeof command.winScript == 'string' && command.winScript.trim() != '') { winScript = command.winScript; }
        if (typeof command.linuxScript == 'string' && command.linuxScript.trim() != '') { linuxScript = command.linuxScript; }
        if ((winScript != null) && (winScript.length > MAX_SCRIPT)) { func('Windows script is too large'); return; }
        if ((linuxScript != null) && (linuxScript.length > MAX_SCRIPT)) { func('Linux/macOS script is too large'); return; }
        if (command.winType === TYPE_CMD) { winType = TYPE_CMD; }
        if ((files.length == 0) && (winScript == null) && (linuxScript == null)) { func('Nothing to deploy, add files or a command'); return; }

        // Options
        var runAsUser = ([0, 1, 2].indexOf(command.runAsUser) >= 0) ? command.runAsUser : 0;
        var timeout = (typeof command.timeout == 'number') ? Math.min(Math.max(Math.floor(command.timeout), 1), 240) : 15; // Minutes
        var concurrency = (typeof command.concurrency == 'number') ? Math.min(Math.max(Math.floor(command.concurrency), 1), 500) : 50;
        var waitOffline = (typeof command.waitOffline == 'number') ? Math.min(Math.max(command.waitOffline, 0), 24) : 0; // Hours
        var keepDays = ([0, 1, 3, 7].indexOf(command.keepDays) >= 0) ? command.keepDays : 0; // Keep the server copy for retries
        var saveShared = (command.saveShared === true) && (files.length > 0), sharedFolder = '';
        if (saveShared && (files.length > 0) && files[0].gone) { saveShared = false; }
        if (saveShared) {
            const sh = sharedInfo(user, domain);
            if ((sh == null) || !sh.write) { func('No rights to add files to Shared Files'); return; }
            var parts = ((typeof command.sharedFolder == 'string') ? command.sharedFolder : '').split(/[\\\/]/).map(function (x) { return x.trim(); }).filter(function (x) { return x != ''; });
            if (parts.length > 4) { func('Shared Files folder is too deep'); return; }
            for (var i in parts) { if ((parts[i].length > 64) || (common.IsFilenameValid(parts[i]) == false)) { func('Invalid Shared Files folder name: ' + parts[i]); return; } }
            sharedFolder = parts.join('/');
        }
        var transfers = (typeof command.transfers == 'number') ? Math.min(Math.max(Math.floor(command.transfers), 1), 100) : 5; // Devices downloading at the same time
        var name = (typeof command.name == 'string') ? command.name.substring(0, 128).trim() : '';

        const job = {
            id: randomId(8),
            userid: user._id,
            username: user.name,
            domainid: domain.id,
            created: Date.now(),
            finished: null,
            state: 'running',
            name: name,
            clientip: (req != null) ? req.clientIp : null,
            tokenName: ((req != null) && (req.session != null) && (user._id === req.session.userid)) ? req.session.tokenName : null,
            tokenUser: ((req != null) && (req.session != null) && (user._id === req.session.userid)) ? req.session.tokenUser : null,
            spec: {
                files: files.map(function (f) { return { id: f.id, name: f.name, size: f.size, tmpname: f.tmpname }; }),
                winPath: winPath, linuxPath: linuxPath,
                overwrite: (command.overwrite === true), createFolder: (command.createFolder !== false),
                winScript: winScript, winType: winType, linuxScript: linuxScript,
                runAsUser: runAsUser, timeout: timeout, concurrency: concurrency, waitOffline: waitOffline, transfers: transfers,
                replacePartial: (command.replacePartial === true), keepDays: keepDays, saveShared: saveShared, sharedFolder: sharedFolder,
                waitUntil: (waitOffline > 0) ? (Date.now() + (waitOffline * 3600000)) : 0
            },
            targets: [],
            seq: 0
        };
        for (var i in files) { if (!files[i].gone) { files[i].refs++; } }
        if (job.name == '') { job.name = defaultJobName(job); }

        // Resolve all devices and rights
        var pending = command.nodeids.length, seen = {};
        const onNode = function (nodeid, node, rights, visible) {
            if ((node != null) && (visible === true) && (seen[node._id] == null)) {
                seen[node._id] = 1;
                var t = { idx: job.targets.length, nodeid: node._id, meshid: node.meshid, name: node.name, os: isWindowsAgent(node) ? 'win' : 'posix', rights: rights, state: 'queued', detail: '', step: null, exitCode: null, errors: 0, output: null, started: null, ended: null, files: null };
                if (node.agent == null) { t.state = 'skipped'; t.detail = 'No agent on this device'; }
                else { checkTarget(job, t); }
                job.targets.push(t);
            }
            if (--pending > 0) return;
            if (job.targets.length == 0) { for (var i in files) { if (!files[i].gone) { releaseFile(files[i].id); } } func('No devices found'); return; }
            jobs[job.id] = job;
            trimUserJobs(job.userid);
            debug('Job ' + job.id + ' created by ' + user._id + ' for ' + job.targets.length + ' device(s)');
            func(null, job);
            if (job.spec.saveShared) { saveToShared(job, user, domain); }
            pump(job);
            notify(job, null);
            startTick();
        }
        for (var i in command.nodeids) {
            var nodeid = command.nodeids[i];
            if (nodeid.indexOf('/') == -1) { nodeid = 'node/' + domain.id + '/' + nodeid; }
            (function (nodeid) { parent.GetNodeWithRights(domain, user, nodeid, function (node, rights, visible) { onNode(nodeid, node, rights, visible); }); })(nodeid);
        }
    }

    // Check that the user has the rights and that there is something to do on this device
    function checkTarget(job, t) {
        const spec = job.spec;
        var script = (t.os == 'win') ? spec.winScript : spec.linuxScript;
        var folder = (t.os == 'win') ? spec.winPath : spec.linuxPath;
        var doFiles = (spec.files.length > 0) && (folder != null);
        if ((doFiles == false) && (script == null)) { t.state = 'skipped'; t.detail = (t.os == 'win') ? 'Nothing to do on Windows devices' : 'Nothing to do on Linux/macOS devices'; return; }
        if ((script != null) && ((t.rights & MESHRIGHT_REMOTECOMMAND) == 0)) { t.state = 'skipped'; t.detail = 'No rights to run commands'; return; }
        if (doFiles && (((t.rights & MESHRIGHT_REMOTECONTROL) == 0) || ((t.rights != MESHRIGHT_ADMIN) && ((t.rights & MESHRIGHT_NOFILES) != 0)))) { t.state = 'skipped'; t.detail = 'No rights to push files'; return; }
        // Checking files on the device and creating the folder runs a command, this needs the run commands right.
        if (doFiles && ((t.rights & MESHRIGHT_REMOTECOMMAND) == 0)) { t.state = 'skipped'; t.detail = 'Pushing files needs the run commands right'; return; }
        t.folder = doFiles ? folder : null;
        t.script = script;
    }

    function defaultJobName(job) {
        var s = job.spec, parts = [];
        if (s.files.length == 1) { parts.push(s.files[0].name); } else if (s.files.length > 1) { parts.push(s.files.length + ' files'); }
        if ((s.winScript != null) || (s.linuxScript != null)) {
            var first = ((s.winScript != null) ? s.winScript : s.linuxScript).split('\n').map(function (x) { return x.trim(); }).filter(function (x) { return (x != '') && !x.startsWith('#') && !x.startsWith('::') && !x.toLowerCase().startsWith('rem ') && !x.startsWith('@echo'); })[0];
            parts.push((first != null) ? first.substring(0, 60) : 'Script');
        }
        return parts.join(' + ');
    }

    // Keep the history of each user under the limit
    function trimUserJobs(userid) {
        var list = [];
        for (var i in jobs) { if (jobs[i].userid == userid) { list.push(jobs[i]); } }
        if (list.length <= MAX_JOBS_PER_USER) return;
        list.sort(function (a, b) { return a.created - b.created; });
        for (var i = 0; (i < list.length) && (list.length - i > MAX_JOBS_PER_USER); i++) { if (list[i].state != 'running') { removeJob(list[i]); } }
    }

    function removeJob(job) {
        delete jobs[job.id];
        releaseJobFiles(job);
    }

    //
    // Job execution
    //

    // How is this device reachable: 'local', 'peer' or null if offline
    function getRoute(nodeid) {
        const agent = parent.wsagents[nodeid];
        if ((agent != null) && (agent.authenticated == 2)) return 'local';
        if ((server.multiServer != null) && (server.GetRoutingServerIdNotSelf(nodeid, 1) != null)) return 'peer';
        return null;
    }

    // Start as many targets as allowed by the job concurrency
    function pump(job) {
        if (job.state != 'running') return;
        var active = 0, transfers = 0, now = Date.now();
        for (var i in job.targets) {
            var t = job.targets[i];
            if ((t.state != 'queued') && (t.state != 'waiting') && !isDone(t)) { active++; if ((t.state == 'preparing') || (t.state == 'uploading')) { transfers++; } }
        }
        for (var i in job.targets) {
            if (active >= job.spec.concurrency) break;
            var t = job.targets[i];
            if ((t.state != 'queued') && (t.state != 'waiting')) continue;
            if ((t.folder != null) && (transfers >= job.spec.transfers)) continue; // Limit how many devices download at the same time
            if (busyNodes[t.nodeid] != null) continue; // Another job is using this device, try again later
            var route = getRoute(t.nodeid);
            if (route == null) {
                if ((now < job.spec.waitUntil) || ((t.resumeUntil != null) && (now < t.resumeUntil))) {
                    if (t.state != 'waiting') { t.state = 'waiting'; t.detail = 'Waiting for the device to come online'; notify(job, t); }
                } else {
                    finish(job, t, 'offline', (t.prevFiles != null) ? 'Device disconnected during the transfer and did not come back' : 'Device is offline');
                }
                continue;
            }
            if ((route == 'peer') && (t.folder != null)) { finish(job, t, 'failed', 'Device is connected to a peer server, files can only be pushed from that server'); continue; }
            active++;
            if (t.folder != null) { transfers++; }
            startTarget(job, t);
        }
        checkJobDone(job);
    }

    function startTarget(job, t) {
        busyNodes[t.nodeid] = t;
        t.started = Date.now();
        t.detail = '';
        if (t.folder != null) { prepareFiles(job, t); } else { runScript(job, t); }
    }

    // Send a command to the agent and wait for the reply
    function sendCommand(job, t, type, cmds, runAsUser, timeoutMs, func) {
        const rid = 'meshdeploy:' + job.id + ':' + t.idx + ':' + (++job.seq);
        const msg = { action: 'runcommands', type: type, cmds: cmds, runAsUser: runAsUser, reply: true, responseid: rid, sessionid: 'meshdeploy' };
        t.pending = { rid: rid, func: func, timer: setTimeout(function () { if ((t.pending != null) && (t.pending.rid == rid)) { t.pending = null; func(null); } }, timeoutMs) };
        var route = getRoute(t.nodeid);
        if (route == 'local') {
            try { parent.wsagents[t.nodeid].send(JSON.stringify(msg)); } catch (ex) { }
        } else if (route == 'peer') {
            server.multiServer.DispatchMessage({ action: 'agentCommand', nodeid: t.nodeid, command: msg });
        } else {
            clearTimeout(t.pending.timer); t.pending = null; func(null, 'offline');
        }
    }

    // Called by the web server when an agent replies to a 'runcommands' with a responseid from this engine. Returns true if this server owns the job.
    obj.handleAgentReply = function (nodeid, command) {
        if ((command == null) || (typeof command.responseid != 'string')) return false;
        const split = command.responseid.split(':');
        if ((split.length != 4) || (split[0] != 'meshdeploy')) return false;
        const job = jobs[split[1]];
        if (job == null) return false;
        const t = job.targets[parseInt(split[2])];
        if ((t == null) || (t.nodeid != nodeid)) return true; // Not the device this command was sent to, ignore it
        if ((t.pending == null) || (t.pending.rid != command.responseid)) return true; // Late or unknown reply
        const p = t.pending;
        t.pending = null;
        clearTimeout(p.timer);
        p.func((typeof command.result == 'string') ? command.result : '');
        return true;
    }

    // Is this a reply for the mass deploy engine
    obj.isDeployReply = function (command) { return (command != null) && (command.type == 'runcommands') && (typeof command.responseid == 'string') && command.responseid.startsWith('meshdeploy:'); }

    // File transfer. The device is the source of truth: a file is only done when its size on the device matches.
    // The server finishing to send a file means nothing on its own, a reverse proxy in front of the server
    // (nginx, Cloudflare, IIS ARR...) can read the whole file in seconds and then take minutes to send it.
    // Per device file states: pending, sent (wget sent, waiting for the agent to request it), downloading, done, error.

    // Step 1: create the folder and look at what files are already on the device
    function prepareFiles(job, t) {
        t.state = 'preparing'; t.step = 'Preparing folder'; notify(job, t);
        var c = buildStat(t, job, job.spec.createFolder);
        sendCommand(job, t, c.type, c.cmds, 0, HELPER_TIMEOUT_MS, function (result, err) {
            if ((job.state != 'running') || isDone(t)) return;
            if (result == null) { if (err == 'offline') { suspend(job, t); } else { finish(job, t, 'timeout', 'No reply from the device while preparing the folder'); } return; }
            var r = parseResult(result);
            if (r.dir !== true) { finish(job, t, 'failed', job.spec.createFolder ? 'Unable to create the destination folder ' + t.folder : 'Destination folder ' + t.folder + ' does not exist', r.output); return; }
            var conflicts = [], now = Date.now();
            t.files = [];
            for (var i = 0; i < job.spec.files.length; i++) {
                var size = r.stats[i], expected = job.spec.files[i].size, old = (t.prevFiles != null) ? t.prevFiles[i] : null;
                var f = { state: 'pending', size: (typeof size == 'number') ? size : -1, changed: now, attempts: (old != null) ? old.attempts : 0, pushed: (old != null) && old.pushed };
                if (f.size == expected) {
                    // Same size already on the device: keep it, unless overwrite is asked and this job did not write it
                    if ((job.spec.overwrite == false) || job.spec.replacePartial || f.pushed || (old != null && old.state == 'done')) { f.state = 'done'; f.present = !f.pushed; }
                } else if (f.size >= 0) {
                    if (old != null && (old.state == 'downloading' || old.state == 'sent')) { f.state = 'downloading'; } // Resuming, the device may still be writing it
                    else if (f.pushed || job.spec.overwrite || job.spec.replacePartial) { f.state = 'pending'; } // Partial file from an earlier attempt, or overwrite asked
                    else { conflicts.push(job.spec.files[i].name + ' (' + fmtBytes(f.size) + ' on the device, ' + fmtBytes(expected) + ' to push)'); }
                }
                t.files.push(f);
            }
            delete t.prevFiles;
            if (conflicts.length > 0) { finish(job, t, 'failed', 'A different file with the same name is on the device: ' + conflicts.join(', ') + '. Turn on "Overwrite existing files" to replace it.'); return; }
            driveFiles(job, t);
        });
    }

    function fmtBytes(n) { if (n < 1048576) return Math.round(n / 1024) + ' KB'; if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'; return (n / 1073741824).toFixed(2) + ' GB'; }

    function getTlsHash(job) {
        if ((server.args.ignoreagenthashcheck != null) && (server.args.ignoreagenthashcheck !== false)) return null;
        var h = parent.webCertificateFullHashs[job.domainid];
        return (h != null) ? Buffer.from(h, 'binary').toString('hex') : null;
    }

    // Step 2: push the files one at a time, then watch the size on the device until it is complete
    function driveFiles(job, t) {
        if ((job.state != 'running') || isDone(t) || (t.files == null)) return;
        var active = null, next = null, done = 0;
        for (var i = 0; i < t.files.length; i++) {
            var f = t.files[i];
            if (f.state == 'error') { finish(job, t, 'failed', 'Push of ' + job.spec.files[i].name + ' failed: ' + f.error); return; }
            if (f.state == 'done') { done++; }
            else if ((f.state == 'sent') || (f.state == 'downloading')) { if (active == null) { active = i; } }
            else if ((f.state == 'pending') && (next == null)) { next = i; }
        }
        if (done == t.files.length) { filesComplete(job, t); return; }
        t.state = 'uploading';

        // Nothing in progress, ask the agent to download the next file. One file at a time keeps the
        // download cookie fresh and leaves bandwidth for the agent control connection.
        if ((active == null) && (next != null)) {
            const i = next, file = job.spec.files[i], f = t.files[i], user = parent.users[job.userid], agent = parent.wsagents[t.nodeid];
            if ((agent == null) || (agent.authenticated != 2) || (user == null)) { suspend(job, t); return; }
            if (file.tmpname == null) { f.state = 'error'; f.error = 'the file is no longer on the server and is missing on this device'; driveFiles(job, t); return; }
            f.attempts++;
            if (f.attempts > MAX_FILE_ATTEMPTS) { f.state = 'error'; f.error = f.lastError || 'too many attempts'; driveFiles(job, t); return; }
            const cookie = server.encodeCookie({ a: 'tmpdl', d: job.domainid, nid: t.nodeid, f: file.tmpname, mdj: job.id, mdt: t.idx, mdf: i, mda: f.attempts }, server.loginCookieEncryptionKey);
            const dest = (t.os == 'win') ? winJoin(t.folder, file.name) : posixJoin(t.folder, file.name);
            // Overwrite is always set, the policy was applied in the prepare step, and the folder was created there.
            const acmd = { action: 'wget', userid: user._id, username: user.name, realname: user.realname, remoteaddr: job.clientip, rights: t.rights, overwrite: true, createFolder: false, urlpath: '/agentdownload.ashx?c=' + cookie, path: dest, folder: t.folder, servertlshash: getTlsHash(job) };
            f.state = 'sent'; f.pushed = true; f.changed = Date.now(); f.size = -1;
            try { agent.send(JSON.stringify(acmd)); } catch (ex) { }
            active = i;
        }
        updateFileStep(job, t);
        schedulePoll(job, t);
    }

    function updateFileStep(job, t) {
        var done = 0, cur = null;
        for (var i = 0; i < t.files.length; i++) { if (t.files[i].state == 'done') { done++; } else if ((cur == null) && ((t.files[i].state == 'sent') || (t.files[i].state == 'downloading'))) { cur = i; } }
        var s = 'Pushing files (' + done + '/' + t.files.length + ')';
        if (cur != null) {
            var f = t.files[cur], total = job.spec.files[cur].size;
            if ((f.state == 'downloading') && (f.size > 0) && (total > 0)) { s = 'Downloading ' + job.spec.files[cur].name + ': ' + fmtBytes(f.size) + ' of ' + fmtBytes(total) + ' (' + Math.floor(f.size * 100 / total) + '%)'; }
            else { s = 'Waiting for the device to download ' + job.spec.files[cur].name; }
            if (f.attempts > 1) { s += ', attempt ' + f.attempts; }
        }
        t.step = s;
        notify(job, t);
    }

    // Look at the file sizes on the device every POLL_MS while a file is downloading
    function schedulePoll(job, t) {
        if (t.pollTimer != null) return;
        t.pollTimer = setTimeout(function () { t.pollTimer = null; pollFiles(job, t); }, POLL_MS);
    }

    function pollFiles(job, t) {
        if ((job.state != 'running') || isDone(t) || (t.files == null) || (t.state != 'uploading')) return;
        if (t.pending != null) { schedulePoll(job, t); return; }
        var c = buildStat(t, job, false);
        sendCommand(job, t, c.type, c.cmds, 0, HELPER_TIMEOUT_MS, function (result, err) {
            if ((job.state != 'running') || isDone(t) || (t.files == null)) return;
            if (result == null) {
                if (err == 'offline') { suspend(job, t); return; }
                // The agent runs one command at a time and may be busy, give it a few chances
                t.pollMisses = (t.pollMisses || 0) + 1;
                if (t.pollMisses >= 3) { finish(job, t, 'timeout', 'The device stopped answering while downloading the files'); return; }
                schedulePoll(job, t);
                return;
            }
            t.pollMisses = 0;
            var r = parseResult(result), now = Date.now(), before = currentBytes(job, t);
            for (var i = 0; i < t.files.length; i++) {
                var f = t.files[i], expected = job.spec.files[i].size, size = r.stats[i];
                if ((f.state != 'sent') && (f.state != 'downloading')) continue;
                if (typeof size != 'number') continue;
                if (size == expected) { f.state = 'done'; f.size = size; continue; }
                if (size > f.size) { f.size = size; f.changed = now; if (size >= 0) { f.state = 'downloading'; } }
                if (size > expected) { f.state = 'error'; f.error = 'the file on the device is larger than the file pushed'; continue; }
                // Stalled: nothing written for a while, start this file again
                var limit = (f.state == 'sent') ? FETCH_START_MS : STALL_MS;
                if ((now - f.changed) > limit) {
                    f.lastError = (f.state == 'sent') ? 'the device did not start the download' : ('the download stopped at ' + fmtBytes(Math.max(f.size, 0)) + ' of ' + fmtBytes(expected));
                    f.state = 'pending';
                }
            }
            sampleSpeed(t, before, currentBytes(job, t), now);
            driveFiles(job, t);
        });
    }

    // Bytes on the device for the files this job pushes
    function currentBytes(job, t) {
        var b = 0;
        for (var i = 0; i < t.files.length; i++) { var f = t.files[i]; if (f.present) continue; if (f.state == 'done') { b += job.spec.files[i].size; } else if (f.size > 0) { b += f.size; } }
        return b;
    }

    // Download speed measured between two size checks, smoothed so the display does not jump
    function sampleSpeed(t, before, after, now) {
        if (t.xfer == null) return;
        var dt = (t.lastSample != null) ? (now - t.lastSample) : 0;
        t.lastSample = now;
        if ((dt <= 0) || (after < before)) { t.xfer.speed = 0; return; } // First sample, or a file started again
        var inst = (after - before) * 1000 / dt;
        t.xfer.speed = (t.xfer.speed > 0) ? Math.round((t.xfer.speed * 0.6) + (inst * 0.4)) : Math.round(inst);
        t.xfer.at = now;
    }

    // Called by the web server when an agent requests a file of a job.
    obj.handleFileRequest = function (c, res) {
        const job = jobs[c.mdj], t = (job != null) ? job.targets[c.mdt] : null, f = ((t != null) && (t.files != null)) ? t.files[c.mdf] : null;
        const file = (job != null) ? job.spec.files[c.mdf] : null;
        if ((f == null) || (file == null) || (t.nodeid != c.nid) || (file.tmpname != c.f) || (f.attempts != c.mda) || isDone(t)) { res.sendStatus(404); return; }
        if (f.state == 'sent') { f.state = 'downloading'; f.changed = Date.now(); if (t.lastSample == null) { t.lastSample = Date.now(); } updateFileStep(job, t); }
        res.sendFile(path.join(obj.stagePath, file.tmpname), function (err) {
            if (err && !res.headersSent) { try { res.sendStatus(404); } catch (ex) { } }
            // Completion is decided by the size on the device, see pollFiles(). A broken transfer shows as a stall there.
        });
    }

    // All files are on the device with the right size
    function filesComplete(job, t) {
        if (t.pollTimer != null) { clearTimeout(t.pollTimer); t.pollTimer = null; }
        t.filesDone = true;
        var pushed = 0, present = 0;
        for (var i in t.files) { if (t.files[i].present) { present++; } else { pushed++; } }
        if (pushed > 0) { auditEvent(job, t, { action: 'batchupload', msg: 'Performing batch upload of ' + pushed + ' file(s) to ' + t.folder, msgid: 103, msgArgs: [pushed, t.folder] }); }
        if (t.script != null) { runScript(job, t); checkReleaseFiles(job); return; }
        finish(job, t, 'success', (present > 0) ? (pushed + ' file(s) pushed, ' + present + ' already present') : (pushed + ' file(s) pushed'));
    }

    // The device went offline during the file transfer. Keep what is known and continue when it is back.
    function suspend(job, t) {
        if (isDone(t)) return;
        if (t.pending != null) { clearTimeout(t.pending.timer); t.pending = null; }
        if (t.pollTimer != null) { clearTimeout(t.pollTimer); t.pollTimer = null; }
        if (busyNodes[t.nodeid] === t) { delete busyNodes[t.nodeid]; }
        if (t.files != null) { t.prevFiles = t.files; t.files = null; }
        t.lastSample = null; if (t.xfer != null) { t.xfer.speed = 0; }
        t.resumeUntil = Math.max(Date.now() + RESUME_MS, job.spec.waitUntil || 0);
        t.disconnects = (t.disconnects || 0) + 1;
        if (t.disconnects > MAX_DISCONNECTS) { finish(job, t, 'failed', 'The device disconnected ' + t.disconnects + ' times during the transfer'); return; }
        t.state = 'waiting'; t.step = null;
        t.detail = 'Device disconnected during the transfer, will continue when it reconnects';
        notify(job, t);
        schedulePump(job);
    }

    // Step 4: run the script
    function runScript(job, t) {
        const spec = job.spec;
        var env = {};
        if (t.folder != null) {
            env.MD_PATH = t.folder;
            if (spec.files.length > 0) { env.MD_FILE = (t.os == 'win') ? winJoin(t.folder, spec.files[0].name) : posixJoin(t.folder, spec.files[0].name); }
        }
        var type, cmds;
        if (t.os == 'win') {
            type = spec.winType;
            cmds = (type == TYPE_CMD) ? buildCmd(t.script, env) : buildPowerShell(t.script, env);
        } else {
            type = TYPE_SHELL;
            cmds = buildShell(t.script, env);
        }
        t.state = 'running'; t.step = 'Running command'; notify(job, t);

        // Event that commands are run on this device, same as the run commands event
        var msgid = 24; // "Running commands"
        if (spec.runAsUser == 1) { msgid = 100; } // "Running commands as user if possible"
        if (spec.runAsUser == 2) { msgid = 99; } // "Running commands as user"
        auditEvent(job, t, { action: 'runcommands', msg: 'Running commands', msgid: msgid, cmds: t.script, cmdType: type, runAsUser: spec.runAsUser });

        sendCommand(job, t, type, cmds, spec.runAsUser, spec.timeout * 60000, function (result, err) {
            if (job.state != 'running') return;
            if (result == null) {
                if (err == 'offline') { finish(job, t, 'offline', 'Device went offline'); return; }
                var d = 'No result after ' + spec.timeout + ' minute(s)';
                if (spec.runAsUser == 2) { d += ', no user may be logged in'; }
                finish(job, t, 'timeout', d + '. The command may still be running on the device.');
                return;
            }
            var r = parseResult(result);
            t.exitCode = r.exitCode;
            t.errors = r.errors;
            if (r.complete == false) { finish(job, t, 'warning', 'Completed, the script ended the shell so the exit code is unknown', r.output); }
            else if (r.exitCode != 0) { finish(job, t, 'failed', 'Exit code ' + r.exitCode, r.output); }
            else if (r.errors > 0) { finish(job, t, 'warning', 'Completed with ' + r.errors + ' error(s)', r.output); }
            else { finish(job, t, 'success', 'Completed', r.output); }
        });
    }

    function auditEvent(job, t, e) {
        try {
            var event = Object.assign({ etype: 'node', userid: job.userid, username: job.username, nodeid: t.nodeid, domain: job.domainid }, e);
            if ((job.tokenName != null) && (job.tokenUser != null)) { event.tokenName = job.tokenName; event.tokenUser = job.tokenUser; }
            var targets = parent.CreateNodeDispatchTargets(t.meshid, t.nodeid, ['server-users', job.userid]);
            server.DispatchEvent(targets, obj, event);
        } catch (ex) { }
    }

    function finish(job, t, state, detail, output) {
        if (isDone(t)) return;
        if (t.pending != null) { clearTimeout(t.pending.timer); t.pending = null; }
        if (t.pollTimer != null) { clearTimeout(t.pollTimer); t.pollTimer = null; }
        t.state = state;
        t.step = null;
        if (detail != null) { t.detail = detail; }
        if (output != null) { t.output = trimOutput(output); }
        t.ended = Date.now();
        if (busyNodes[t.nodeid] === t) { delete busyNodes[t.nodeid]; schedulePump(null); } // Another job may be waiting for this device
        notify(job, t);
        checkReleaseFiles(job);
        schedulePump(job);
    }

    // Pump later, at most once per event loop turn for each job
    var pumpQueue = null;
    function schedulePump(job) {
        if (pumpQueue == null) {
            pumpQueue = {};
            setImmediate(function () {
                const q = pumpQueue; pumpQueue = null;
                if (q['*'] === true) { pumpAll(); return; }
                for (var i in q) { pump(q[i]); }
            });
        }
        if (job == null) { pumpQueue['*'] = true; } else { pumpQueue[job.id] = job; }
    }

    function checkJobDone(job) {
        if (job.state != 'running') return;
        for (var i in job.targets) { if (!isDone(job.targets[i])) return; }
        job.state = 'done';
        job.finished = Date.now();
        debug('Job ' + job.id + ' done');
        notify(job, null);
    }

    function pumpAll() { for (var i in jobs) { if (jobs[i].state == 'running') { pump(jobs[i]); } } }

    // Cancel a job, devices that already received the command will complete it.
    obj.cancelJob = function (job) {
        if (job.state != 'running') return;
        for (var i in job.targets) {
            var t = job.targets[i];
            if (isDone(t)) continue;
            finish(job, t, 'cancelled', (t.state == 'running') ? 'Cancelled, the command may still complete on the device' : 'Cancelled');
        }
        job.state = 'cancelled';
        job.finished = Date.now();
        notify(job, null);
    }

    //
    // Periodic work: devices waiting to come online, agents that disconnected, clean up.
    //

    function startTick() { if (tickTimer == null) { tickTimer = setInterval(tick, TICK_MS); } }

    function tick() {
        var now = Date.now(), any = false;
        for (var i in jobs) {
            var job = jobs[i];
            if (job.state == 'running') {
                any = true;
                for (var j in job.targets) {
                    var t = job.targets[j];
                    // Agent disconnected while working on this device
                    if (getRoute(t.nodeid) != null) continue;
                    if ((t.state == 'preparing') || (t.state == 'uploading')) { suspend(job, t); }
                    else if (t.state == 'running') { finish(job, t, 'offline', 'Device disconnected while running the command, it may still complete on the device'); }
                }
                pump(job);
            } else if ((job.finished != null) && ((now - job.finished) > ((job.spec.keepDays > 0) ? (job.spec.keepDays * 86400000) : JOB_KEEP_MS))) {
                removeJob(job);
            } else {
                any = true;
            }
        }
        for (var i in staged) {
            any = true;
            if ((staged[i].refs == 0) && ((now - staged[i].time) > STAGE_KEEP_MS)) { staged[i].refs = 1; releaseFile(i); }
        }
        if (!any) { clearInterval(tickTimer); tickTimer = null; }
    }

    //
    // Notifications to the browser
    //

    function notify(job, t) {
        if (t != null) { updateXfer(job, t); }
        if (job.dirty == null) { job.dirty = {}; }
        if (t != null) { job.dirty[t.idx] = 1; } else { job.dirtyJob = true; }
        if (notifyTimer == null) { notifyTimer = setTimeout(flush, 300); }
    }

    function flush() {
        notifyTimer = null;
        for (var i in jobs) {
            var job = jobs[i];
            if ((job.dirty == null) && (job.dirtyJob !== true)) continue;
            var targets = [];
            for (var j in job.dirty) { targets.push(targetSummary(job.targets[j])); }
            delete job.dirty; delete job.dirtyJob;
            server.DispatchEvent([job.userid], obj, { action: 'meshdeploy', op: 'update', job: jobSummary(job), targets: targets, domain: job.domainid, nolog: 1 });
        }
    }

    function targetSummary(t) {
        var r = { idx: t.idx, nodeid: t.nodeid, name: t.name, os: t.os, state: t.state, detail: t.detail, step: t.step, exitCode: t.exitCode, errors: t.errors, started: t.started, ended: t.ended, hasOutput: ((t.output != null) && (t.output.length > 0)) };
        if (t.files != null) { r.files = t.files.map(function (f) { return f.state; }); }
        if (t.xfer != null) { r.xfer = t.xfer; }
        return r;
    }

    // Transfer progress of a device: bytes on the device, total to push, current file, phase and download speed.
    // Files that were already on the device are not counted.
    function updateXfer(job, t) {
        if (t.folder == null) return;
        var files = t.files || t.prevFiles;
        var x = t.xfer || { bytes: 0, total: 0, attempt: 1, file: null, phase: 'queued', speed: 0 };
        if (files != null) {
            x.bytes = 0; x.total = 0; x.file = null; x.attempt = 1;
            for (var i = 0; i < files.length; i++) {
                var f = files[i], size = job.spec.files[i].size;
                if (f.present) continue;
                x.total += size;
                if (f.state == 'done') { x.bytes += size; }
                else if ((f.state == 'downloading') || (f.state == 'sent')) { x.bytes += Math.max(f.size, 0); if (x.file == null) { x.file = job.spec.files[i].name; x.attempt = f.attempts; } }
            }
        } else {
            x.total = 0; for (var i in job.spec.files) { x.total += job.spec.files[i].size; }
        }
        if (t.state == 'preparing') { x.phase = 'preparing'; }
        else if (t.state == 'uploading') { x.phase = (x.bytes > 0) ? 'downloading' : 'starting'; }
        else if ((t.state == 'waiting') && (t.prevFiles != null)) { x.phase = 'disconnected'; }
        else if (t.state == 'queued' || t.state == 'waiting') { x.phase = 'queued'; }
        else { x.phase = 'done'; }
        t.xfer = x;
    }

    function jobSummary(job) {
        var counts = {};
        for (var i in job.targets) { var st = job.targets[i].state; counts[st] = (counts[st] || 0) + 1; }
        const s = job.spec;
        return {
            id: job.id, name: job.name, state: job.state, created: job.created, finished: job.finished, total: job.targets.length, counts: counts,
            files: s.files.map(function (f) { return { name: f.name, size: f.size }; }), winPath: s.winPath, linuxPath: s.linuxPath, overwrite: s.overwrite,
            winScript: s.winScript, winType: s.winType, linuxScript: s.linuxScript, runAsUser: s.runAsUser, timeout: s.timeout, concurrency: s.concurrency, waitOffline: s.waitOffline, transfers: s.transfers, pollMs: POLL_MS,
            keepDays: s.keepDays, filesReleased: (job.filesReleased === true), filesReleasedAt: job.filesReleasedAt || null,
            keepUntil: ((s.keepDays > 0) && (job.finished != null)) ? (job.finished + (s.keepDays * 86400000)) : null,
            shared: (job.shared != null) ? { folder: job.shared.folder, files: job.shared.files.map(function (f) { return { name: f.name, size: f.size }; }), error: job.shared.error, done: job.shared.done } : null
        };
    }

    //
    // Browser requests, called from meshuser.js for the 'meshdeploy' action
    //

    obj.handleUserCommand = function (user, domain, req, ws, command) {
        const reply = function (x) { x.action = 'meshdeploy'; x.op = command.op; if (command.responseid != null) { x.responseid = command.responseid; } try { ws.send(JSON.stringify(x)); } catch (ex) { } };
        const getJob = function () { const job = jobs[command.jobid]; if ((job == null) || (job.userid != user._id)) { reply({ result: 'Job not found' }); return null; } return job; };
        switch (command.op) {
            case 'create': {
                obj.createJob(user, domain, req, command, function (err, job) {
                    if (err) { reply({ result: err }); return; }
                    reply({ result: 'OK', job: jobSummary(job), targets: job.targets.map(targetSummary) });
                });
                break;
            }
            case 'list': {
                var list = [];
                for (var i in jobs) { if (jobs[i].userid == user._id) { list.push(jobSummary(jobs[i])); } }
                list.sort(function (a, b) { return b.created - a.created; });
                reply({ result: 'OK', jobs: list, caps: obj.getCaps(user, domain) });
                break;
            }
            case 'get': {
                const job = getJob(); if (job == null) return;
                reply({ result: 'OK', job: jobSummary(job), targets: job.targets.map(targetSummary) });
                break;
            }
            case 'output': {
                const job = getJob(); if (job == null) return;
                const t = job.targets[command.idx];
                if (t == null) { reply({ result: 'Device not found' }); return; }
                reply({ result: 'OK', jobid: job.id, idx: t.idx, output: t.output || '' });
                break;
            }
            case 'cancel': {
                const job = getJob(); if (job == null) return;
                obj.cancelJob(job);
                reply({ result: 'OK', jobid: job.id });
                break;
            }
            case 'cancelTarget': {
                // Cancel one device of a running job
                const job = getJob(); if (job == null) return;
                const t = job.targets[command.idx];
                if ((t == null) || (job.state != 'running')) { reply({ result: 'Device not found' }); return; }
                if (!isDone(t)) { finish(job, t, 'cancelled', (t.state == 'running') ? 'Cancelled, the command may still complete on the device' : 'Cancelled'); }
                reply({ result: 'OK', jobid: job.id, idx: t.idx });
                break;
            }
            case 'remove': {
                const job = getJob(); if (job == null) return;
                if (job.state == 'running') { reply({ result: 'Job is still running' }); return; }
                removeJob(job);
                reply({ result: 'OK', jobid: job.id });
                break;
            }
            case 'retry': {
                // Create a new job with the same settings for the devices that did not succeed. Files with the
                // right size on the device are kept, partial files left by the failed attempt are replaced.
                const job = getJob(); if (job == null) return;
                const states = Array.isArray(command.states) ? command.states : ['failed', 'timeout', 'offline', 'cancelled', 'warning'];
                var nodeids = [];
                for (var i in job.targets) { if (states.indexOf(job.targets[i].state) >= 0) { nodeids.push(job.targets[i].nodeid); } }
                if (nodeids.length == 0) { reply({ result: 'No devices to retry' }); return; }
                // The server copy may be gone (deleted after delivery). Use the copy saved in Shared Files if there is one.
                var fileids = [], restage = [];
                for (var i in job.spec.files) {
                    const f = job.spec.files[i];
                    if (staged[f.id] != null) { fileids.push(f.id); continue; }
                    var copy = null;
                    if (job.shared != null) { for (var j in job.shared.files) { const x = job.shared.files[j]; if (x.src == f.id) { try { if (fs.statSync(x.path).size == f.size) { copy = x; } } catch (ex) { } } } }
                    if (copy == null) {
                        // Every device to retry already has the files: retry without them on the server, they are only checked
                        var allHave = true;
                        for (var k in job.targets) { const t = job.targets[k]; if ((nodeids.indexOf(t.nodeid) >= 0) && (t.folder != null) && (t.filesDone !== true)) { allHave = false; } }
                        if (allHave) { restage = null; break; }
                        reply({ result: 'The files are no longer on the server. Start a new deployment, or turn on "Keep on the server for retries".' }); return;
                    }
                    restage.push({ name: f.name, size: f.size, src: copy.path, index: fileids.length });
                    fileids.push(null);
                }
                const s = job.spec;
                var internal = null;
                if (restage === null) { internal = { reuseFiles: job.spec.files }; fileids = []; restage = []; }
                const startRetry = function () {
                const c = { nodeids: nodeids, files: fileids, winPath: s.winPath, linuxPath: s.linuxPath, overwrite: s.overwrite, createFolder: s.createFolder, winScript: s.winScript, winType: s.winType, linuxScript: s.linuxScript, runAsUser: s.runAsUser, timeout: s.timeout, concurrency: s.concurrency, waitOffline: s.waitOffline, transfers: s.transfers, replacePartial: true, keepDays: s.keepDays, name: 'Retry: ' + job.name };
                obj.createJob(user, domain, req, c, function (err, newjob) {
                    if (err) { reply({ result: err }); return; }
                    reply({ result: 'OK', job: jobSummary(newjob), targets: newjob.targets.map(targetSummary) });
                }, internal);
                };
                if (restage.length == 0) { startRetry(); break; }
                stageCopies(user, domain, restage, function (err, ids) {
                    if (err) { reply({ result: err }); return; }
                    for (var i in restage) { fileids[restage[i].index] = ids[i]; }
                    startRetry();
                });
                break;
            }
            default: { reply({ result: 'Unknown operation' }); break; }
        }
    }

    // Exposed for testing
    obj._test = { setTiming: function (t) { if (t.helper) HELPER_TIMEOUT_MS = t.helper; if (t.fetch) FETCH_START_MS = t.fetch; if (t.stall) STALL_MS = t.stall; if (t.poll) POLL_MS = t.poll; if (t.resume) RESUME_MS = t.resume; if (t.tick) TICK_MS = t.tick; }, buildCmd: buildCmd, buildPowerShell: buildPowerShell, buildShell: buildShell, buildStat: buildStat, parseResult: parseResult, getInterpreter: getInterpreter, checkWinFolder: checkWinFolder, checkPosixFolder: checkPosixFolder, jobs: jobs, staged: staged };

    return obj;
};
