/**
* @description MeshCentral IP-KVM device certificate pinning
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

// IP-KVM devices have self-signed certificates, so the certificate chain, validity and name are not checked. Instead the SHA-256
// fingerprint is pinned on first use. The check runs when the TLS handshake completes, before the socket is handed to the HTTP
// client, so nothing (credentials, tokens) is sent to a device that fails it. Used as the agent of https.request and ws.
const https = require('https');
const tls = require('tls');

const HANDSHAKE_TIMEOUT_MS = 10000;
const CERTHASH_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

// SHA-256 certificate fingerprint as stored in node.kvm.certhash (uppercase hex, colon separated)
function isCertHash(v) { return (typeof v == 'string') && CERTHASH_RE.test(v); }

// https.Agent that pins the device certificate. certhash is the pinned fingerprint, null when there is none yet (the first one is pinned),
// a malformed one matches no certificate. onPin(certhash) is called when a fingerprint is pinned, onRefuse(presented) when a connection is refused.
function CreatePinnedAgent(certhash, onPin, onRefuse) {
    const obj = new https.Agent({ keepAlive: false });
    obj.isPinnedAgent = true;
    obj.certhash = (certhash == null) ? null : (isCertHash(certhash) ? certhash : '');
    obj.presented = null; // Fingerprint of the last refused certificate

    // The socket is handed over by cb only once its certificate passed the pin check
    obj.createConnection = function (options, cb) {
        const socket = tls.connect(Object.assign({}, options, { rejectUnauthorized: false }));
        var done = false;
        const finish = (err) => {
            if (done) return;
            done = true;
            socket.setTimeout(0);
            socket.removeListener('timeout', onTimeout);
            socket.removeListener('secureConnect', onSecure);
            if (err) { socket.destroy(); cb(err); } else { cb(null, socket); }
        };
        const onTimeout = () => { finish(Object.assign(new Error('TLS handshake timeout'), { code: 'ETIMEDOUT' })); };
        const onSecure = () => {
            var cert = null;
            try { cert = socket.getPeerCertificate(); } catch (ex) { }
            const fp = ((cert != null) && (typeof cert.fingerprint256 == 'string')) ? cert.fingerprint256.toUpperCase() : null;
            if (!isCertHash(fp)) { finish(Object.assign(new Error('No device certificate'), { code: 'ENOCERT' })); return; }
            if (obj.certhash == null) {
                obj.certhash = fp;
                if (typeof onPin == 'function') { try { onPin(fp); } catch (ex) { } }
            } else if (obj.certhash !== fp) {
                obj.presented = fp;
                if (typeof onRefuse == 'function') { try { onRefuse(fp); } catch (ex) { } }
                finish(Object.assign(new Error("Device certificate changed, connection refused (forget the certificate if the device's certificate was replaced)"), { code: 'ECERTCHANGED', kvmCode: 'certchanged' }));
                return;
            }
            finish(null);
        };
        socket.on('error', (err) => { finish(err); }); // Kept, errors after the hand over also go to the HTTP client
        socket.once('secureConnect', onSecure);
        socket.setTimeout(((typeof options.timeout == 'number') && (options.timeout > 0)) ? options.timeout : HANDSHAKE_TIMEOUT_MS);
        socket.on('timeout', onTimeout);
        return undefined;
    };

    return obj;
}

// HTTPS to a device only with a pinning agent
function checkPinning(agent) {
    if ((agent == null) || (agent.isPinnedAgent !== true)) throw new Error('certificate pinning agent required');
}

module.exports.CreatePinnedAgent = CreatePinnedAgent;
module.exports.checkPinning = checkPinning;
module.exports.isCertHash = isCertHash;
