// Runs a downloaded agent file with -info before it replaces the running agent. Agent builds since August 2021 answer
// -info by printing their build details and "Agent ARCHID: N" and exiting, so a file built for another C library, a
// newer OS or another CPU fails here instead of after the update. The server bundles this module into the meshcore
// and the recovery cores, so every agent type and agent version runs the same check.

var timer = null;

// The remote desktop on Linux runs in a forked agent that keeps every file open that was open at the time. A session opened
// during the download holds the file that way until it ends, and a file that is open for writing cannot be run. A copy made
// in one go is not open anywhere else.
function copyFile(filename) {
    var copy = filename + '.run';
    try {
        require('fs').copyFileSync(filename, copy);
        if (require('fs').statSync(copy).size == require('fs').statSync(filename).size) return copy; // Short when the disk is full
    } catch (ex) { }
    try { require('fs').unlinkSync(copy); } catch (ex) { }
    return filename;
}

// Calls func(error, archid). error is null when the file started and, if archids is given, reported one of them.
// Returns false, without calling func, when a check is already running.
function check(filename, archids, func) {
    var run = null, attempt = 0, wait = 0, file = filename;
    if (timer != null) return false;
    // Gets the wait status: the signal that ended the process, or its exit code one byte up
    function ended(signal, status, pid) {
        if ((run == null) || (run.child == null) || (run.child.pid != pid) || (run.code != null)) return;
        run.code = ((status & 127) != 0) ? (128 + (status & 127)) : (status >> 8);
    }
    // Has the agent close a process that ended. When something the file started keeps its output open, the agent would later kill whatever has that process id by then.
    function closeProcess() { try { run.child._sigsink('SIGCHLD', 0, run.child.pid); } catch (ex) { } }
    function done(error, archid) {
        clearInterval(timer);
        timer = null;
        if (process.platform != 'win32') { process.removeListener('SIGCHLD', ended); }
        if (file != filename) { try { require('fs').unlinkSync(file); } catch (ex) { } }
        func(error, (archid != null) ? archid : null);
    }
    var name = filename.split(process.platform == 'win32' ? '\\' : '/').pop();
    // The Windows agent joins the arguments into one command line as they are, so a name with a space needs its quotes
    if (process.platform == 'win32') { name = '"' + name + '"'; }
    if (process.platform != 'win32') { process.on('SIGCHLD', ended); }
    try { require('fs').unlinkSync(filename + '.run'); } catch (ex) { } // Left behind when the core was replaced during a check
    // Agents built before September 2026 drop a timer that nothing refers to, so the one timer that drives the check
    // is kept in this module. Its ticks, about two a second in this runtime, time the short waits and bound the 60
    // seconds read from the clock: a device with no clock battery sets its time once the network is up, which is when
    // updates run. A loader error can reach stderr after the exit, so the result is read a moment after it.
    timer = setInterval(function () {
        if (run == null) {
            if (wait > 0) { wait--; return; }
            var r = run = { output: '', code: null, started: Date.now(), ticks: 0, exited: 0 };
            attempt++;
            try {
                if (process.platform != 'win32') {
                    if (attempt == 2) { file = copyFile(filename); }
                    require('fs').chmodSync(file, require('fs').statSync(process.execPath).mode);
                }
                r.child = require('child_process').execFile(file, [name, '-info']);
                r.child.stdout.on('data', function (c) { if (r.output.length < 8192) { r.output += c.toString(); } });
                r.child.stderr.on('data', function (c) { if (r.output.length < 8192) { r.output += c.toString(); } });
                r.child.on('exit', function (code) { if (r.code == null) { r.code = code; } });
                // When the signal comes first, the listener of Linux agents built before September 2026 drops the output that is not
                // read yet. closeProcess() calls it once the output is in. Until then the exit event can have a random code, ended() has the right one.
                if (r.child._sigsink) { process.removeListener('SIGCHLD', r.child._sigsink); }
            } catch (ex) {
                // Right after the download the file can still be busy, so an exec that fails is tried again before it counts
                if (attempt < 3) { run = null; wait = 4; return; }
                done('the file could not be started: ' + ex);
            }
            return;
        }
        if (run.code == null) {
            run.ticks++;
            if ((((Date.now() - run.started) < 60000) || (run.ticks < 60)) && (run.ticks < 480)) return;
            try { run.child.kill(); } catch (ex) { }
            closeProcess();
            done('the file did not finish within 60 seconds');
            return;
        }
        if (++run.exited < 3) return;
        closeProcess();
        // A busy file can also fail without a word, so a file that printed nothing is run once more, from a copy
        if ((run.output.trim() == '') && (attempt < 2)) { run = null; wait = 4; return; }
        // Agents built until September 2026 can report a process ended by a signal as exit code 0, so the ARCHID line
        // is what shows that the file really started.
        var match = /Agent ARCHID: (\d+)/.exec(run.output), archid = (match != null) ? parseInt(match[1]) : null, detail = run.output.trim().split('\n')[0];
        if (run.code !== 0) { done('the file did not start (exit code ' + run.code + ')' + (detail ? (': ' + detail) : ''), archid); return; }
        if (archid == null) { done('the file did not report an agent type'); return; }
        if ((archids != null) && (archids.indexOf(archid) < 0)) { done('the file is agent type ' + archid + ', not ' + archids.join(' or '), archid); return; }
        done(null, archid);
    }, 250);
    return true;
}

module.exports = { check: check };
