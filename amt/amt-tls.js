/**
* @description Intel(R) AMT TLS certificate verification
* @license Apache-2.0
*/

/*jslint node: true */
/*jshint node: true */
/*jshint strict:false */
/*jshint -W097 */
/*jshint esversion: 6 */
'use strict';

const tls = require('tls');
const net = require('net');
const crypto = require('crypto');

// Return a clean PEM string holding all of the certificates in "text", or null if the text is not made of valid PEM certificates.
module.exports.parseCertificates = function (text) {
    if (typeof text != 'string') return null;
    const blockRegex = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
    const blocks = text.match(blockRegex);
    if ((blocks == null) || (text.replace(blockRegex, '').indexOf('-----') >= 0)) return null; // No certificate, or something else like a private key or a truncated block
    try { return blocks.map(function (block) { return new crypto.X509Certificate(block).toString(); }).join(''); } catch (ex) { return null; }
}

// True if the user asked for the TLS certificate of this Intel AMT device to be verified. When true, only TLS may be used to talk to the device.
module.exports.isVerifyRequired = function (intelamt) { return (intelamt != null) && (intelamt.tlsverify == 1); }

// The certificates this server signs Intel AMT TLS certificates with
module.exports.getServerRoots = function (meshcentral, domainid) {
    const roots = [];
    try { roots.push(meshcentral.certificates.root.cert); } catch (ex) { }
    try { roots.push(meshcentral.config.domains[domainid].amtmanager.tlsrootcert2.cert); } catch (ex) { }
    return roots.filter(function (cert) { return typeof cert == 'string'; });
}

function loadCertificates(pem) {
    const blocks = (typeof pem == 'string') ? pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) : null;
    if (blocks == null) return [];
    return blocks.map(function (block) { return new crypto.X509Certificate(block); });
}

// True if "cert" is exactly one of the user's certificates, or was signed by one of this server's roots that the user also provided.
// Neither case needs a hostname, which Intel AMT certificates often don't have. Chain validation can't be used for the second case
// because the issuer name MeshCentral puts in Intel AMT certificates does not match the subject name of its root.
function isTrustedWithoutHostname(cert, userCerts, serverRoots) {
    if (userCerts.some(function (userCert) { return userCert.raw.equals(cert.raw); })) return true;
    const now = Date.now();
    if ((now < Date.parse(cert.validFrom)) || (now > Date.parse(cert.validTo))) return false;
    const roots = [];
    (serverRoots || []).forEach(function (pem) { loadCertificates(pem).forEach(function (root) { roots.push(root); }); });
    return userCerts.some(function (userCert) {
        return roots.some(function (root) { return root.raw.equals(userCert.raw); }) && cert.verify(userCert.publicKey);
    });
}

// Same as tls.connect(options), but "onConnected" is only called once the Intel AMT certificate has been verified. Otherwise the
// socket is destroyed with "amtCertificateRejected" set. Unless trusted without a hostname, the certificate must chain to the user's
// certificate authority (or the Node.js default ones) and be issued for "host", even when the connection is relayed (CIRA, Relay, LMS).
module.exports.connect = function (options, intelamt, host, serverRoots, onConnected) {
    const userCerts = loadCertificates(intelamt.tlsca);
    options.rejectUnauthorized = false; // We check the result ourselves below, before any data can be sent
    if (userCerts.length > 0) { options.ca = intelamt.tlsca; }
    options.checkServerIdentity = function (servername, cert) {
        if ((typeof host != 'string') || (host == '')) { return new Error('No hostname to verify the Intel AMT certificate against'); }
        return tls.checkServerIdentity(host, cert);
    };
    if ((typeof host == 'string') && (net.isIP(host) == 0)) { options.servername = host; }
    const socket = tls.connect(options);
    socket.once('secureConnect', function () {
        var trusted = socket.authorized;
        try { trusted = trusted || isTrustedWithoutHostname(new crypto.X509Certificate(socket.getPeerCertificate().raw), userCerts, serverRoots); } catch (ex) { }
        if (trusted) { onConnected(); return; }
        socket.amtCertificateRejected = true;
        socket.destroy(new Error('Unable to verify the Intel AMT certificate: ' + socket.authorizationError));
    });
    return socket;
}
