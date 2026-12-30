/*
Copyright 2019-2020 Intel Corporation

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

var promise = require('promise');

// We use the environment variable directly or the standard Windows path
var psPath = (process.env['SystemRoot'] ? process.env['SystemRoot'] : 'C:\\Windows') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

function qfe()
{
    try {
        var tokens = require('win-wmi-fixed').query('ROOT\\CIMV2', 'SELECT * FROM Win32_QuickFixEngineering');
        if (tokens[0]){
            for (var index = 0; index < tokens.length; index++) {
                for (var key in tokens[index]) {
                    if (key.startsWith('__')) delete tokens[index][key];
                }
            }
            return (tokens);
        } else {
            return ([]);
        }
    } catch (ex) {
        return ([]);
    }
}
var avWmiMissing = false;
function avProductsWmi()
{
    if (avWmiMissing) { return ([]); }	// Installing wsc later requires a reboot, so this doesn't need a retry
    var tokens;
    try { tokens = require('win-wmi-fixed').query('ROOT\\SecurityCenter2', 'SELECT * FROM AntiVirusProduct'); }
    catch (ex)
    {
        if (/0x8004100e|0x80041010/.test('' + (ex.message || ex))) { avWmiMissing = true; }
        throw (ex);
    }
    return (tokens.map(function (t)
    {
        var state = parseInt(t.productState);
        return ({ product: t.displayName || '', path: t.pathToSignedProductExe || '', enabled: (state & 0x1000) == 0x1000, updated: (state & 0x10) == 0 });
    }));
}
// Filter driver names from Microsoft's list of allocated altitudes
var avDrivers = {
    aswmonflt: 'Avast', avgmfx86: 'AVG', avgmfx64: 'AVG', avgntflt: 'Avira', bdsflt: 'Quick Heal', cmdguard: 'Comodo', csagent: 'CrowdStrike',
    eamonm: 'ESET', fsgk: 'F-Secure', gzflt: 'Bitdefender', trufos: 'Bitdefender', k7sentry: 'K7', klif: 'Kaspersky', mbam: 'Malwarebytes',
    mfehidk: 'McAfee', mpfilter: 'Microsoft Security Essentials', psinfile: 'Panda', savonaccess: 'Sophos', sophosed: 'Sophos',
    sentinelmonitor: 'SentinelOne', spiderg3: 'Dr.Web', srtsp: 'Norton', tmpreflt: 'Trend Micro', wdfilter: 'Windows Defender', wrkrn: 'Webroot'
};

var elevated = null;
var fltlib = null;
function avProductsFilters()
{
    // The filter manager refuses access when not elevated
    if (elevated == null) { elevated = require('user-sessions').isRoot(); }
    if (!elevated) { return ([]); }
    var GM = require('_GenericMarshal');
    if (fltlib == null)
    {
        var proxy = GM.CreateNativeProxy('FltLib.dll');
        proxy.CreateMethod('FilterFindFirst');
        proxy.CreateMethod('FilterFindNext');
        proxy.CreateMethod('FilterFindClose');
        fltlib = proxy;
    }

    var FilterAggregateStandardInformation = 2;
    var found = {};
    var info = GM.CreateVariable(1024);
    var returned = GM.CreateVariable(4);
    var find = GM.CreatePointer();
    var hr = fltlib.FilterFindFirst(FilterAggregateStandardInformation, info, 1024, returned, find).Val >>> 0;
    if (hr != 0) { return ([]); }
    try
    {
        // Each call returns one loaded filter, and the list ends with ERROR_NO_MORE_ITEMS
        while (hr == 0)
        {
            var b = info.toBuffer();
            // A legacy filter has no FrameID and NumberOfInstances, so its name fields start 8 bytes earlier
            var o = (b.readUInt32LE(4) & 0x2) ? 12 : 20;
            var name = info.Deref(b.readUInt16LE(o + 2), b.readUInt16LE(o)).Wide2UTF8;
            var altitude = parseFloat(info.Deref(b.readUInt16LE(o + 6), b.readUInt16LE(o + 4)).Wide2UTF8);
            // Microsoft reserves the altitudes 320000 to 329998 for antivirus filters
            if (altitude >= 320000 && altitude < 330000) { found[avDrivers[name.toLowerCase()] || name] = true; }
            hr = fltlib.FilterFindNext(find.Deref(), FilterAggregateStandardInformation, info, 1024, returned).Val >>> 0;
        }
    }
    finally { fltlib.FilterFindClose(find.Deref()); }
    // A driver does not tell whether the definitions are up to date
    return (Object.keys(found).map(function (p) { return ({ product: p, path: null, enabled: true, updated: null }); }));
}
function avInstalled(path)
{
    if (path == null || path === 'windowsdefender://') { return (true); }
    path = path.replace(/%([^%]+)%/g, function (match, name) { return (process.env[name] || match); });
    try { return (require('fs').existsSync(path)); } catch (ex) { return (false); }
}
function av()
{
    try
    {
        var list;
        if ((regQuery(require('win-registry').HKEY.LocalMachine, 'SYSTEM\\CurrentControlSet\\Services\\wscsvc') == null))
		{ list = avProductsFilters(); }
        else
        {
            // Windows 7 has no product list in the security center API
            try { list = require('win-securitycenter').products(); } catch (ex) { try { list = avProductsWmi(); } catch (ex2) { list = []; } }
            list = list.filter(function (p) { return (avInstalled(p.path)); });
            // A security center that is present but not in use lists nothing
            if (list.length == 0) { list = avProductsFilters(); }
        }
        return (list.map(function (p)
        {
            // A driver does not tell the state, so ask defender itself
            if (p.product === 'Windows Defender' && p.updated == null)
            {
                var d = defender();
                if (d.RealTimeProtection != null) { p.enabled = d.RealTimeProtection; }
                if (d.SignaturesOutOfDate != null) { p.updated = !d.SignaturesOutOfDate; }
            }
            // The security center API does not give defender the same name on every machine
            return ({ product: p.path === 'windowsdefender://' ? 'Windows Defender' : p.product, updated: p.updated, enabled: p.enabled });
        }));
    }
    catch (ex) { return ([]); }
}
function defrag(options)
{
    var ret = new promise(function (res, rej) { this._res = res; this._rej = rej; });
    var path = '';

    switch(require('os').arch())
    {
        case 'x64':
            if (require('_GenericMarshal').PointerSize == 4)
            {
                // 32 Bit App on 64 Bit Windows
                ret._rej('Cannot defrag volume on 64 bit Windows from 32 bit application');
                return (ret);
            }
            else
            {
                // 64 Bit App
                path = process.env['windir'] + '\\System32\\defrag.exe';
            }
            break;
        case 'ia32':
            // 32 Bit App on 32 Bit Windows
            path = process.env['windir'] + '\\System32\\defrag.exe';
            break;
        default:
            ret._rej(require('os').arch() + ' not supported');
            return (ret);
            break;
    }

    ret.child = require('child_process').execFile(process.env['windir'] + '\\System32\\defrag.exe', ['defrag', options.volume + ' /A']);
    ret.child.promise = ret;
    ret.child.promise.options = options;
    ret.child.stdout.str = ''; ret.child.stdout.on('data', function (c) { this.str += c.toString(); });
    ret.child.stderr.str = ''; ret.child.stderr.on('data', function (c) { this.str += c.toString(); });
    ret.child.on('exit', function (code)
    {
        var lines = this.stdout.str.trim().split('\r\n');
        var obj = { volume: this.promise.options.volume };
        for (var i in lines)
        {
            var token = lines[i].split('=');
            if(token.length == 2)
            {
                switch(token[0].trim().toLowerCase())
                {
                    case 'volume size':
                        obj['size'] = token[1];
                        break;
                    case 'free space':
                        obj['free'] = token[1];
                        break;
                    case 'total fragmented space':
                        obj['fragmented'] = token[1];
                        break;
                    case 'largest free space size':
                        obj['largestFragment'] = token[1];
                        break;
                }               
            }
        }
        this.promise._res(obj);
    });
    return (ret);
}
function regQuery(H, Path, Key)
{
    try
    {
        return(require('win-registry').QueryKey(H, Path, Key));
    }
    catch(e)
    {
        return (null);
    }
}
function pendingReboot()
{
    var ret = [];
    var tmp = null;
    var HKEY = require('win-registry').HKEY;
    if(regQuery(HKEY.LocalMachine, 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing', 'RebootPending') !=null)
    {
        ret.push('Component Based Servicing');
    }
    if(regQuery(HKEY.LocalMachine, 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate', 'RebootRequired'))
    {
        ret.push('Windows Update');
    }
    try {
        var keyInfo = regQuery(HKEY.LocalMachine, 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update');
        if (keyInfo && keyInfo.subkeys){
            if (keyInfo.subkeys.indexOf('RebootRequired') !== -1) {
                ret.push('Windows Update');
            }
        }
    } catch(ex) { }
    if ((tmp=regQuery(HKEY.LocalMachine, 'SYSTEM\\CurrentControlSet\\Control\\Session Manager', 'PendingFileRenameOperations'))!=null && tmp != 0 && tmp != '')
    {
        ret.push('File Rename');
    }
    if (regQuery(HKEY.LocalMachine, 'SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ActiveComputerName', 'ComputerName') != regQuery(HKEY.LocalMachine, 'SYSTEM\\CurrentControlSet\\Control\\ComputerName\\ComputerName', 'ComputerName'))
    {
        ret.push('System Rename');
    }
    return (ret);
}

function installedApps() {
    var ret = new promise(function (res, rej) { this._res = res; this._rej = rej; });
    var registry = require('win-registry');
    var HKEY = registry.HKEY;
    var results = [];
    var registryPaths = [
        'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        'SOFTWARE\\Wow6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
    ];
    for (var i in registryPaths) {
        try {
            var path = registryPaths[i];
            var keyInfo = registry.QueryKey(HKEY.LocalMachine, path);
            if (!keyInfo || !keyInfo.subkeys) continue;
            for (var j = 0; j < keyInfo.subkeys.length; j++) {
                var subPath = path + '\\' + keyInfo.subkeys[j];
                var name = regQuery(HKEY.LocalMachine, subPath, 'DisplayName');
                if (name && name != '') {
                    results.push({
                        name: name,
                        version: regQuery(HKEY.LocalMachine, subPath, 'DisplayVersion') || '',
                        publisher: regQuery(HKEY.LocalMachine, subPath, 'Publisher') || '',
                        uninstall: regQuery(HKEY.LocalMachine, subPath, 'QuietUninstallString') || regQuery(HKEY.LocalMachine, subPath, 'UninstallString') || '',
                        location: regQuery(HKEY.LocalMachine, subPath, 'InstallLocation') || '',
                        date: regQuery(HKEY.LocalMachine, subPath, 'InstallDate') || ''
                    });
                }
            }
        } catch (e) { }
    }
    ret._res(results);
    return (ret);
}

function installedStoreApps() {
    var ret = new promise(function (a, r) { this._resolve = a; this._reject = r; });

    // Basierend auf deiner funktionierenden Version + Scope-Erkennung
    var psCommand = [
        "$ErrorActionPreference = 'SilentlyContinue'",
        "$allUsersApps = @(Get-AppxPackage -AllUsers)",
        "$allUsersPkgNames = @($allUsersApps | Select-Object -ExpandProperty PackageFullName)",
        "$userOnlyApps = @(Get-AppxPackage | Where-Object { $allUsersPkgNames -notcontains $_.PackageFullName })",
        "$provPkgs = @(Get-AppxProvisionedPackage -Online | Select-Object -ExpandProperty DisplayName)",
        "$results = @()",
        "foreach ($app in $allUsersApps) {",
        "  if ($app.Name -and $app.Name -notlike 'Microsoft.Windows.*' -and $app.Name -notlike 'windows.*' -and $app.Name -notlike '*_neutral_*') {",
        "    $scope = 'System'",
        "    if ($provPkgs -contains $app.Name) { $scope = 'System+Prov' }",
        "    $results += [PSCustomObject]@{ Name=$app.Name; Version=[string]$app.Version; PackageFullName=$app.PackageFullName; Publisher=$app.Publisher; Scope=$scope }",
        "  }",
        "}",
        "foreach ($app in $userOnlyApps) {",
        "  if ($app.Name -and $app.Name -notlike 'Microsoft.Windows.*' -and $app.Name -notlike 'windows.*' -and $app.Name -notlike '*_neutral_*') {",
        "    $scope = 'User'",
        "    if ($provPkgs -contains $app.Name) { $scope = 'User+Prov' }",
        "    $results += [PSCustomObject]@{ Name=$app.Name; Version=[string]$app.Version; PackageFullName=$app.PackageFullName; Publisher=$app.Publisher; Scope=$scope }",
        "  }",
        "}",
        "$results | Sort-Object Name -Unique | ConvertTo-Json -Compress"
    ].join("; ");

    try {
        var psPath = (process.env['SystemRoot'] || 'C:\\Windows') + '\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
        
        ret.child = require('child_process').execFile(
            psPath, 
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psCommand], 
            { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }
        );
        
        ret.child.promise = ret;
        ret.child.stdout.str = '';
        ret.child.stdout.on('data', function (chunk) { this.str += chunk.toString(); });
        
        ret.child.on('exit', function (code) {
            try {
                var output = this.stdout.str.trim();
                
                if (output === '' || output === 'null' || output === '[]') {
                    this.promise._resolve([]);
                    return;
                }
                
                var data = JSON.parse(output);
                if (!Array.isArray(data)) { data = [data]; }
                
                var apps = data.map(function(app) {
                    return {
                        name: app.Name || '',
                        version: app.Version || '',
                        publisher: app.Publisher || '',
                        packageFullName: app.PackageFullName || '',
                        scope: app.Scope || '',
                        uninstall: 'Remove-AppxPackage -Package "' + (app.PackageFullName || '') + '" -AllUsers'
                    };
                });
                
                this.promise._resolve(apps);
            } catch (e) {
                this.promise._resolve([]); 
            }
        });
        
        ret.child.on('error', function (err) {
            this.promise._resolve([]);
        });
    } catch (ex) {
        ret._resolve([]);
    }

    return (ret);
}

var defenderWmiRetry = 0;
var defenderLast = null;
function defender(){
	// av() and the periodic update both call this, so one answer is reused for a few seconds
	if (defenderLast != null && (Date.now() - defenderLast.time) < 10000) { return (defenderLast.info); }
	if (defenderWmiRetry > 0) { defenderWmiRetry -= 1; return ({}); }
    try {
        var tokens = require('win-wmi-fixed').query('ROOT\\Microsoft\\Windows\\Defender', 'SELECT * FROM MSFT_MpComputerStatus', ['RealTimeProtectionEnabled','IsTamperProtected','AntivirusSignatureVersion','AntivirusSignatureLastUpdated','DefenderSignaturesOutOfDate']);
        if (tokens[0]){
            var info = { RealTimeProtection: tokens[0].RealTimeProtectionEnabled, TamperProtected: tokens[0].IsTamperProtected, SignaturesOutOfDate: tokens[0].DefenderSignaturesOutOfDate };
            if (tokens[0].AntivirusSignatureVersion) { info.AntivirusSignatureVersion = tokens[0].AntivirusSignatureVersion; }
            if (tokens[0].AntivirusSignatureLastUpdated) { info.AntivirusSignatureLastUpdated = tokens[0].AntivirusSignatureLastUpdated; }
            defenderLast = { time: Date.now(), info: info };
            return (info);
        } else {
            return ({});
        }
    } catch (ex) {
		if (/0x8004100e|0x80041010/.test('' + (ex.message || ex))) { defenderWmiRetry = 24; }
        return ({});
    }
}
// Windows activation status, from the licensing product of the Windows OS (ApplicationID 55c92734-...); Office and other
// products in SoftwareLicensingProduct are filtered out. The query takes seconds, so it runs asynchronously.
var LICENSE_STATES = ['Unlicensed', 'Licensed', 'OOBGrace', 'OOTGrace', 'NonGenuineGrace', 'Notification', 'ExtendedGrace'];
function activation() {
    var ret = new promise(function (res, rej) { this._res = res; this._rej = rej; });
    try {
        require('win-wmi-fixed').queryAsync('ROOT\\CIMV2', "SELECT Name, Description, LicenseStatus FROM SoftwareLicensingProduct WHERE ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f' AND PartialProductKey IS NOT NULL", ['Name', 'Description', 'LicenseStatus']).then(function (rows) {
            // Several rows only show up in odd setups; prefer the licensed one.
            var row = null;
            for (var i = 0; i < rows.length; i++) { if ((row == null) || (rows[i].LicenseStatus == 1)) { row = rows[i]; } }
            if (row == null) { ret._res({ status: 0, state: 'Unlicensed', activated: false }); return; } // No product key installed
            var status = parseInt(row.LicenseStatus);
            var r = { status: status, state: LICENSE_STATES[status] || ('Status' + status), activated: (status == 1) };
            if (row.Name) { r.name = String(row.Name); }
            var m = /,\s*(\S+)\s+channel/i.exec(row.Description || ''); // "Windows(R) Operating System, RETAIL channel"
            if (m) { r.channel = m[1]; }
            ret._res(r);
        }, function (e) { ret._rej(e); });
    } catch (ex) { ret._rej(ex); }
    return ret;
}

function printers() {
    var wmi = require('win-wmi-fixed');
    var reg = require('win-registry');
    var HKLM = reg.HKEY.LocalMachine;
    var portMap = {};
    var printers = wmi.query('ROOT\\CIMV2', 'SELECT * FROM Win32_Printer');
    var tcpPorts = wmi.query('ROOT\\CIMV2', 'SELECT Name, HostAddress, PortNumber FROM Win32_TCPIPPrinterPort');
    for (var j = 0; j < tcpPorts.length; ++j) { portMap[tcpPorts[j].Name] = tcpPorts[j].HostAddress + ':' + tcpPorts[j].PortNumber; }
    try {
        var monitorsKey = 'SYSTEM\\CurrentControlSet\\Control\\Print\\Monitors';
        var monitors = reg.QueryKey(HKLM, monitorsKey);
        if (monitors && monitors.keys) {
            for (var m = 0; m < monitors.keys.length; ++m) {
                var portsKey = monitorsKey + '\\' + monitors.keys[m] + '\\Ports';
                try {
                    var portsNode = reg.QueryKey(HKLM, portsKey);
                    if (portsNode && portsNode.keys) {
                        for (var p = 0; p < portsNode.keys.length; ++p) {
                            var portName = portsNode.keys[p];
                            if (portMap[portName]) continue;
                            var portKey = portsKey + '\\' + portName;
                            var ip = null;
                            try { ip = reg.QueryKey(HKLM, portKey, 'IPAddress'); } catch (e) {}
                            if (!ip) { try { ip = reg.QueryKey(HKLM, portKey, 'HostName'); } catch (e) {} }
                            if (ip) { portMap[portName] = ip; }
                        }
                    }
                } catch (e) {}
            }
        }
    } catch (e) {}
    try {
        var msftPorts = wmi.query('ROOT\\StandardCimv2', 'SELECT Name, Description FROM MSFT_PrinterPort');
        for (var j = 0; j < msftPorts.length; ++j) {
            if (!portMap[msftPorts[j].Name] && msftPorts[j].Description) {
                portMap[msftPorts[j].Name] = msftPorts[j].Description;
            }
        }
    } catch (e) {}
    var printJobs = wmi.query('ROOT\\CIMV2', 'SELECT Name FROM Win32_PrintJob');
    var jobCount = {};
    for (var j = 0; j < printJobs.length; ++j) {
        var jobPrinter = printJobs[j].Name.split(',')[0];
        jobCount[jobPrinter] = (jobCount[jobPrinter] || 0) + 1;
    }
    var printerStatusMap = { 1: 'Other', 2: 'Unknown', 3: 'Idle', 4: 'Printing', 5: 'Warmup', 6: 'Stopped', 7: 'Offline' };
    var errorStateMap = { 0: 'Unknown', 1: 'Other', 2: 'No Error', 3: 'Low Paper', 4: 'No Paper', 5: 'Low Toner', 6: 'No Toner', 7: 'Door Open', 8: 'Jammed', 9: 'Offline', 10: 'Service Requested', 11: 'Output Bin Full' };
    var result = [];
    for (var i = 0; i < printers.length; ++i) {
        var portDesc = portMap[printers[i].PortName];
        var jobs = jobCount[printers[i].Name] || 0;
        var status = printerStatusMap[printers[i].PrinterStatus] || 'Unknown';
        var errors = [];
        var err = parseInt(printers[i].DetectedErrorState) || 0;
        if (err > 2) { errors.push(errorStateMap[err] || ('Error ' + err)); }
        result.push({ type: 'system', name: printers[i].Name, port: printers[i].PortName, portDesc: portDesc, status: status, errors: errors, jobCount: jobs });
    }
    // AD/GPO user-level printers from HKU\Printers\Connections
    var HKU = reg.HKEY.Users;
    var HKLM2 = reg.HKEY.LocalMachine;
    var userPrinters = [];
    function collectUserPrinters(hiveRef, sid) {
        try {
            var label = sid;
            try {
                var profileListPath = 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\' + sid;
                var profilePath = reg.QueryKey(HKLM2, profileListPath, 'ProfileImagePath');
                if (profilePath) {
                    var parts = profilePath.split('\\');
                    if (parts.length > 0) { label = parts[parts.length - 1]; }
                }
            } catch (e) {}
            var hiveLabel = label;
            var fullPath = sid + '\\Printers\\Connections';
            var node = reg.QueryKey(hiveRef, fullPath);
            if (node && node.subkeys) {
                for (var ki = 0; ki < node.subkeys.length; ++ki) {
                    var connKey = node.subkeys[ki];
                    if (connKey === '' || connKey === ',') { continue; }
                    var parts = connKey.split(',');
                    if (parts.length >= 4) {
                        var server = parts[2];
                        var printerName = parts[3];
                        var port = '\\\\' + server + '\\' + printerName;
                        var dup = false;
                        for (var di = 0; di < userPrinters.length; ++di) {
                            if (userPrinters[di].name === printerName) { dup = true; break; }
                        }
                        if (!dup) { userPrinters.push({ name: printerName, port: port, label: hiveLabel }); }
                    }
                }
            }
        } catch (e) {}
    }
    try {
        var loadedHivesResult = reg.QueryKey(HKU, '');
        var loadedHives = (loadedHivesResult && loadedHivesResult.subkeys) ? loadedHivesResult.subkeys : [];
        for (var u = 0; u < loadedHives.length; ++u) {
            var sid = loadedHives[u];
            if (sid === '.DEFAULT' || sid === 'S-1-5-18' || sid === 'S-1-5-19' || sid === 'S-1-5-20' || sid.indexOf('_Classes') > 0) { continue; }
            collectUserPrinters(HKU, sid);
        }
    } catch (e) {}
    try {
        var printConnKey = 'SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Print\\Connections';
        var printConn = reg.QueryKey(HKLM2, printConnKey);
        if (printConn && printConn.keys) {
            for (var k = 0; k < printConn.keys.length; ++k) {
                var connPortName = printConn.keys[k];
                var connPortKey = printConnKey + '\\' + connPortName;
                var ip = null;
                try { ip = reg.QueryKey(HKLM2, connPortKey, 'IPAddress'); } catch (e) {}
                if (!ip) { try { ip = reg.QueryKey(HKLM2, connPortKey, 'HostName'); } catch (e) {} }
                userPrinters.push({ name: connPortName, port: ip || '', label: 'HKLM' });
            }
        }
    } catch (e) {}
    for (var i = 0; i < userPrinters.length; ++i) {
        var up = userPrinters[i];
        var portSpec = up.port;
        var portDesc = '';
        if (portSpec) {
            var colonIdx = portSpec.indexOf(',');
            var basePort = (colonIdx > 0) ? portSpec.substring(0, colonIdx) : portSpec;
            portDesc = portMap[basePort] || portMap[portSpec];
            if (!portDesc && basePort.indexOf('IP_') === 0) { portDesc = basePort.substring(3); }
            if (!portDesc && basePort.indexOf('\\\\') === 0) { portDesc = basePort; }
            if (!portDesc) { portDesc = portSpec; }
        }
        result.push({ type: 'adgpo', name: up.name, port: up.port, portDesc: portDesc, label: up.label });
    }
    return result;
}

if (process.platform == 'win32')
{
    module.exports = { qfe: qfe, av: av, defrag: defrag, pendingReboot: pendingReboot, installedApps: installedApps, installedStoreApps: installedStoreApps, defender: defender, printers: printers, activation: activation };
}
else
{
    var not_supported = function () { throw (process.platform + ' not supported'); };
    module.exports = { qfe: not_supported, av: not_supported, defrag: not_supported, pendingReboot: not_supported, installedApps: not_supported, installedStoreApps: not_supported, defender: not_supported, printers: not_supported, activation: not_supported };
}