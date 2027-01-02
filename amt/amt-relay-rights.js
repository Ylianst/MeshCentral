/**
* @description Rights policy for Intel AMT relay sessions (webrelay.ashx, webider.ashx).
* @license Apache-2.0
*/

/*jshint node: true */
/*jshint strict: false */
/*jshint esversion: 6 */
'use strict';

// The server adds the device's stored Intel AMT credentials to relayed WS-Man (p=1) and redirection
// (p=2, KVM / SOL / IDE-R) sessions. This module decides, per request, what a non-admin user may do in
// those sessions, using the same rights the web UI uses for the equivalent actions:
//  - Opening a relay:       Remote Control, and not "No Intel AMT" (unchanged).
//  - WS-Man reads:          allowed (the Intel AMT tab is shown to Remote Control users).
//  - Power / boot changes:  Power actions right (RESETOFF), not view-only (same as the power menu).
//  - KVM user consent:      desktop allowed.
//  - Redirection enable:    not view-only.
//  - AMT accounts, provisioning, certificates, remote access (CIRA) and TLS: full device group admin,
//    since these grant persistent out-of-band control that survives MeshCentral rights changes.
//  - Any other WS-Man write: Manage Computers, not view-only, not limited input.
//  - Redirection protocols:  SOL needs terminal, KVM needs desktop, IDE-R needs power actions and not view-only.
//  - KVM input:              view-only users get no keyboard/mouse/clipboard, limited-input users get only
//                            basic keys (same key set as the RDP relay) and the mouse.
// Full device group admins (0xFFFFFFFF) are never restricted. Adjust the tables below to change policy.

const MESHRIGHT_MANAGECOMPUTERS = 0x00000004;
const MESHRIGHT_REMOTECONTROL = 0x00000008;
const MESHRIGHT_REMOTEVIEWONLY = 0x00000100;
const MESHRIGHT_NOTERMINAL = 0x00000200;
const MESHRIGHT_NOAMT = 0x00000800;
const MESHRIGHT_DESKLIMITEDINPUT = 0x00001000;
const MESHRIGHT_NODESKTOP = 0x00010000;
const MESHRIGHT_RESETOFF = 0x00040000;
const MESHRIGHT_ADMIN = 0xFFFFFFFF;

const READ_ACTIONS = [
    'http://schemas.xmlsoap.org/ws/2004/09/transfer/Get',
    'http://schemas.xmlsoap.org/ws/2004/09/enumeration/Enumerate',
    'http://schemas.xmlsoap.org/ws/2004/09/enumeration/Pull',
    'http://schemas.xmlsoap.org/ws/2004/09/enumeration/Release',
    'http://schemas.xmlsoap.org/ws/2004/09/enumeration/GetStatus'
];
const TRANSFER_WRITES = ['http://schemas.xmlsoap.org/ws/2004/09/transfer/Put', 'http://schemas.xmlsoap.org/ws/2004/09/transfer/Create', 'http://schemas.xmlsoap.org/ws/2004/09/transfer/Delete'];

// Classes that change who controls the device out-of-band: full device group admin only.
const ADMIN_ONLY_CLASSES = [
    'AMT_AuthorizationService', 'AMT_SetupAndConfigurationService', 'IPS_HostBasedSetupService',
    'AMT_PublicKeyManagementService', 'AMT_PublicKeyCertificate', 'AMT_PublicPrivateKeyPair',
    'AMT_TLSSettingData', 'AMT_TLSCredentialContext', 'AMT_TLSProtocolEndpointCollection',
    'AMT_RemoteAccessService', 'AMT_RemoteAccessPolicyRule', 'AMT_RemoteAccessPolicyAppliesToMPS', 'AMT_ManagementPresenceRemoteSAP',
    'AMT_UserInitiatedConnectionService', 'AMT_EnvironmentDetectionSettingData', 'AMT_8021XProfile', 'AMT_8021xCredentialContext',
    'AMT_MPSUsernamePassword', 'AMT_CryptographicCapabilities', 'IPS_AdminCredentialContext', 'AMT_WebUIService'
];
// Power and boot control: same right as the power actions menu.
const POWER_CLASSES = ['CIM_PowerManagementService', 'CIM_BootService', 'CIM_BootConfigSetting', 'AMT_BootSettingData', 'AMT_BootCapabilities'];

function isAdmin(rights) { return rights === MESHRIGHT_ADMIN || rights === -1; }
function has(rights, bit) { return (rights & bit) !== 0; }

// Can this user open an AMT relay (p=1 or p=2) at all. Unchanged from previous behaviour.
function canOpenRelay(rights) {
    if (typeof rights != 'number') return false;
    if (!has(rights, MESHRIGHT_REMOTECONTROL)) return false;
    return isAdmin(rights) || !has(rights, MESHRIGHT_NOAMT);
}

function lastSegment(uri) { if (typeof uri != 'string') return null; const s = uri.split('?')[0].split('/'); return s[s.length - 1]; }

// Decide if a WS-Man request may be relayed with the injected admin credentials.
function wsmanRequestAllowed(rights, action, resourceUri) {
    if (isAdmin(rights)) return true;
    if (!canOpenRelay(rights)) return false;
    if ((action == null) || (action === '')) return true; // Identify, has no action and changes nothing.
    if (READ_ACTIONS.indexOf(action) >= 0) return true;

    var cls, method = null;
    if (TRANSFER_WRITES.indexOf(action) >= 0) { cls = lastSegment(resourceUri); }
    else { const s = action.split('/'); method = s[s.length - 1]; cls = s[s.length - 2]; }
    if (cls == null) return false;

    if (ADMIN_ONLY_CLASSES.indexOf(cls) >= 0) return false;
    if (POWER_CLASSES.indexOf(cls) >= 0) { return has(rights, MESHRIGHT_RESETOFF) && !has(rights, MESHRIGHT_REMOTEVIEWONLY); }
    if (cls == 'IPS_OptInService') { return !has(rights, MESHRIGHT_NODESKTOP); } // KVM user consent
    if ((cls == 'AMT_RedirectionService') || (cls == 'CIM_KVMRedirectionSAP') || (cls == 'IPS_KVMRedirectionSettingData')) { return !has(rights, MESHRIGHT_REMOTEVIEWONLY); }
    return has(rights, MESHRIGHT_MANAGECOMPUTERS) && !has(rights, MESHRIGHT_REMOTEVIEWONLY) && !has(rights, MESHRIGHT_DESKLIMITEDINPUT);
}

// Decide if a redirection session type may be started. tag is the 4 byte protocol from StartRedirectionSession.
function redirProtocolAllowed(rights, tag) {
    if (isAdmin(rights)) return true;
    if (!canOpenRelay(rights)) return false;
    if (tag === 'SOL ') return !has(rights, MESHRIGHT_NOTERMINAL);
    if (tag === 'KVMR') return !has(rights, MESHRIGHT_NODESKTOP);
    if (tag === 'IDER') return has(rights, MESHRIGHT_RESETOFF) && !has(rights, MESHRIGHT_REMOTEVIEWONLY);
    return false;
}

// KVM input restriction: null (none), 'viewonly' or 'limited'.
function kvmInputMode(rights) {
    if (isAdmin(rights)) return null;
    if (has(rights, MESHRIGHT_REMOTEVIEWONLY)) return 'viewonly';
    if (has(rights, MESHRIGHT_DESKLIMITEDINPUT)) return 'limited';
    return null;
}

// Create the credential-injecting interceptor for a relay session, with the policy for this user attached.
// p=1: WS-Man, p=2: redirection. Returns null for other values of p.
function createRelayInterceptor(interceptorModule, node, port, p, rights) {
    p = parseInt(p);
    if (p == 1) {
        const args = { host: node.host, port: port, user: node.intelamt.user, pass: node.intelamt.pass };
        if (!isAdmin(rights)) { args.allowWsmanRequest = function (action, resourceUri) { return wsmanRequestAllowed(rights, action, resourceUri); }; }
        return interceptorModule.CreateHttpInterceptor(args);
    }
    if (p == 2) {
        const args = { user: node.intelamt.user, pass: node.intelamt.pass };
        if (!isAdmin(rights)) {
            args.allowRedirProtocol = function (tag) { return redirProtocolAllowed(rights, tag); };
            args.kvmInputMode = kvmInputMode(rights);
        }
        return interceptorModule.CreateRedirInterceptor(args);
    }
    return null;
}

module.exports = { canOpenRelay: canOpenRelay, wsmanRequestAllowed: wsmanRequestAllowed, redirProtocolAllowed: redirProtocolAllowed, kvmInputMode: kvmInputMode, createRelayInterceptor: createRelayInterceptor };
