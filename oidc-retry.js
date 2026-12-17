/**
* @description OpenID Connect discovery retry helper
* @license Apache-2.0
*/

'use strict';

// Run an asynchronous operation until it succeeds, waiting retryDelay milliseconds between attempts.
function CreateOidcDiscoveryRetry(retryDelay, retryFunc, errorFunc) {
    var timer = null;
    var stopped = false;
    var running = false;

    function schedule() {
        if ((stopped === true) || (timer != null)) { return; }
        timer = setTimeout(run, retryDelay);
        if (typeof timer.unref == 'function') { timer.unref(); }
    }

    async function run() {
        timer = null;
        if ((stopped === true) || (running === true)) { return; }
        running = true;
        try {
            await retryFunc();
            stopped = true;
        } catch (err) {
            if (typeof errorFunc == 'function') { errorFunc(err); }
            schedule();
        } finally {
            running = false;
        }
    }

    return {
        start: schedule,
        stop: function () {
            stopped = true;
            if (timer != null) { clearTimeout(timer); timer = null; }
        }
    };
}

module.exports.CreateOidcDiscoveryRetry = CreateOidcDiscoveryRetry;
