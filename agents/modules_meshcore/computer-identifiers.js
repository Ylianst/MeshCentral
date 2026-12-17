/*
Copyright 2019-2021 Intel Corporation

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

function trimIdentifiers(val)
{
    for(var v in val)
    {
        if(typeof val[v] === 'string') val[v] = val[v].trim();
        if (!val[v] || val[v] == 'None' || val[v] == '') { delete val[v]; }
    }
}
function trimResults(val)
{
    var i, x;
    for (i = 0; i < val.length; ++i)
    {
        for (x in val[i])
        {
            if (x.startsWith('_'))
            {
                delete val[i][x];
            }
            else
            {
                var isZero = false;
                try { isZero = (val[i][x] == 0); } catch (e) { }
                if (val[i][x] == null || isZero)
                {
                    delete val[i][x];
                }
            }
        }
    }
}
function brief(headers, obj)
{
    var i, x;
    for (x = 0; x < obj.length; ++x)
    {
        for (i in obj[x])
        {
            if (!headers.includes(i))
            {
                delete obj[x][i];
            }
        }
    }
    return (obj);
}

function dataHandler(c)
{
    this.str += c.toString();
}

// id is a sysctl name
function sysctl(id)
{
    var GM = require('_GenericMarshal');
    var libc = sysctl.libc ? sysctl.libc : (sysctl.libc = GM.CreateNativeProxy());
    var val = GM.CreateVariable(1024);
    var len = GM.CreateVariable(GM.PointerSize);
    len.toBuffer().writeUInt32LE(1024);

    if (!libc.sysctlbyname) { libc.CreateMethod('sysctlbyname'); }
    return (libc.sysctlbyname(GM.CreateVariable(id), val, len, 0, 0).Val == 0 ? val : null);
}

// Reads a whole file, also the /proc and /sys files that report a size of 0
function readFile(path)
{
    var fs = require('fs'), fd = null, parts = [], b, n;
    try
    {
        fd = fs.openSync(path, 'rb');
        do
        {
            b = Buffer.alloc(4096);
            n = fs.readSync(fd, b);
            if (n > 0) { parts.push(b.slice(0, n)); }
        } while (n == b.length);
    }
    catch (e) { }
    if (fd != null) { try { fs.closeSync(fd); } catch (e) { } }
    return (parts.length > 0 ? Buffer.concat(parts) : null);
}
function readText(path)
{
    var b = readFile(path);
    return (b == null ? null : b.toString().split('\0').join('').trim());
}

// The start of a file, for large /proc files where only the first record is needed
function readHead(path, size)
{
    var fs = require('fs'), fd = null, b = Buffer.alloc(size), n = 0;
    try { fd = fs.openSync(path, 'rb'); n = fs.readSync(fd, b); } catch (e) { }
    if (fd != null) { try { fs.closeSync(fd); } catch (e) { } }
    return (n > 0 ? b.slice(0, n).toString() : null);
}

function linux_isWSL()
{
    return (/microsoft/i.test(readText('/proc/sys/kernel/osrelease') || ''));
}

// lshw prints disk sizes as 476GiB (512GB)
function linux_lshwSize(bytes)
{
    var units = ['', 'K', 'M', 'G', 'T', 'P'], b = 0, d = 0;
    while (b < units.length - 1 && bytes / Math.pow(1024, b + 1) >= 1) { ++b; }
    while (d < units.length - 1 && bytes / Math.pow(1000, d + 1) >= 1) { ++d; }
    return (Math.floor(bytes / Math.pow(1024, b)) + units[b] + 'iB (' + Math.floor(bytes / Math.pow(1000, d)) + units[d] + 'B)');
}

// The disks lshw -class disk lists, from /sys/block
function linux_storageDevices()
{
    var ret = [], disks = require('fs').readdirSync('/sys/block').sort();
    for (var i = 0; i < disks.length; ++i)
    {
        var n = disks[i], dir = '/sys/block/' + n + '/', caption;
        if (/^(sd|hd)[a-z]+$/.test(n)) { caption = (readText(dir + 'device/vendor') == 'ATA' || n.startsWith('hd')) ? 'ATA Disk' : 'SCSI Disk'; }
        else if (/^nvme\d+n\d+$/.test(n)) { caption = 'NVMe disk'; }
        else if (/^vd[a-z]+$/.test(n)) { caption = 'Virtual I/O device'; }
        else if (/^xvd[a-z]+$/.test(n)) { caption = 'Xen virtual disk'; }
        else if (/^mmcblk\d+$/.test(n)) { caption = 'SD/MMC card'; }
        else if (/^sr\d+$/.test(n)) { caption = 'CD-ROM'; }
        else { continue; }

        var size = parseInt(readText(dir + 'size')) * 512;
        if (!(size > 0)) { continue; }
        var model = readText(dir + 'device/model') || readText(dir + 'device/name') || caption;
        ret.push({ Caption: caption, Model: model, Size: linux_lshwSize(size) });
    }
    return (ret);
}

// What df -T -x tmpfs -x devtmpfs -x efivarfs lists, through statvfs()
function linux_volumes()
{
    var GM = require('_GenericMarshal');
    var libc = GM.CreateNativeProxy();
    var bits32 = GM.PointerSize == 4, statvfs;
    if (bits32) { try { libc.CreateMethod('statvfs64'); statvfs = libc.statvfs64; } catch (e) { } }
    if (statvfs == null) { libc.CreateMethod('statvfs'); statvfs = libc.statvfs; }
    var le = require('os').endianness() == 'LE';
    function num(b, o, n)
    {
        if (n == 4) { return (le ? b.readUInt32LE(o) : b.readUInt32BE(o)); }
        return (le ? (b.readUInt32LE(o) + b.readUInt32LE(o + 4) * 4294967296) : (b.readUInt32BE(o) * 4294967296 + b.readUInt32BE(o + 4)));
    }

    // Types without nodev in /proc/filesystems sit on a block device, so statvfs() doesn't wait on a dead server
    // A short TCP connect to the addr= of the mount (port 2049 for nfs, 445 for cifs) before statvfs() could bring network mounts back
    var types = (readText('/proc/filesystems') || '').split('\n').filter(function (l) { return (!l.startsWith('nodev')); }).map(function (l) { return (l.trim()); });
    // Local types that are marked nodev
    types = types.concat(['zfs', 'overlay', 'ubifs', 'jffs2']);
    var mounts = (readText('/proc/self/mounts') || '').split('\n'), ret = [], byDevice = {};
    for (var i = 0; i < mounts.length; ++i)
    {
        var t = mounts[i].split(' ');
        if (t.length < 3 || t[2] == 'squashfs' || types.indexOf(t[2].split('.')[0]) < 0) { continue; }
        var dev = t[0], mp = t[1].replace(/\\([0-7]{3})/g, function (a, o) { return (String.fromCharCode(parseInt(o, 8))); });

        var v = GM.CreateVariable(256);
        if (statvfs(GM.CreateVariable(mp), v).Val != 0) { continue; }
        var b = v.toBuffer();
        var frsize = bits32 ? num(b, 4, 4) : num(b, 8, 8);
        if (frsize == 0) { frsize = bits32 ? num(b, 0, 4) : num(b, 0, 8); }
        var blocks = num(b, bits32 ? 8 : 16, 8), bfree = num(b, bits32 ? 16 : 24, 8), bavail = num(b, bits32 ? 24 : 32, 8);
        if (blocks == 0) { continue; }

        var e = { size: String(Math.round(blocks * frsize / 1024)), used: String(Math.round((blocks - bfree) * frsize / 1024)), available: String(Math.round(bavail * frsize / 1024)), mount_point: mp, type: t[2] };
        // A device mounted more than once is shown once, at its shortest mount point
        if (dev.startsWith('/') && byDevice[dev] != null)
        {
            if (mp.length < byDevice[dev].mount_point.length) { ret[ret.indexOf(byDevice[dev])] = e; byDevice[dev] = e; }
            continue;
        }
        byDevice[dev] = e;
        ret.push(e);
    }
    return (ret);
}

function linux_identifiers()
{
    var identifiers = {};
    var ret = {};
    var values = {};
    var child = null;
    try {
        identifiers['bios_vendor'] = 'Unknown';
        if (!require('fs').existsSync('/sys/class/dmi/id')) {
            if (linux_isWSL()) {
                identifiers['bios_vendor'] = 'Microsoft';
                identifiers['bios_version'] = 'WSL';
            } else {
                if (require('fs').existsSync('/sys/firmware/devicetree/base/model')) {
                    if (require('fs').readFileSync('/sys/firmware/devicetree/base/model').toString().trim().startsWith('Raspberry')) {
                        identifiers['board_vendor'] = 'Raspberry Pi';
                        identifiers['bios_vendor'] = 'Raspberry Pi';
                        identifiers['board_name'] = require('fs').readFileSync('/sys/firmware/devicetree/base/model').toString().trim();
                        identifiers['board_serial'] = require('fs').readFileSync('/sys/firmware/devicetree/base/serial-number').toString().trim();
                        const memorySlots = [];
                        child = require('child_process').execFile('/bin/sh', ['sh']);
                        child.stdout.str = ''; child.stdout.on('data', dataHandler);
                        child.stdin.write('vcgencmd get_mem arm && vcgencmd get_mem gpu\nexit\n');
                        child.waitExit();
                        try { 
                            const lines = child.stdout.str.trim().split('\n');
                            if (lines.length == 2) {
                                memorySlots.push({ Locator: "ARM Memory", Size: lines[0].split('=')[1].trim() })
                                memorySlots.push({ Locator: "GPU Memory", Size: lines[1].split('=')[1].trim() })
                                ret.memory = { Memory_Device: memorySlots };
                            }
                        } catch (xx) { }
                    }
                }
            }
        } else {
            var entries = require('fs').readdirSync('/sys/class/dmi/id');
            for (var i in entries) {
                if (require('fs').statSync('/sys/class/dmi/id/' + entries[i]).isFile()) {
                    try {
                        ret[entries[i]] = require('fs').readFileSync('/sys/class/dmi/id/' + entries[i]).toString().trim();
                    } catch(z) { }
                    if (ret[entries[i]] == 'None') { delete ret[entries[i]]; }
                }
            }
            entries = null;

            identifiers['bios_date'] = ret['bios_date'];
            identifiers['bios_vendor'] = ret['bios_vendor'];
            identifiers['bios_version'] = ret['bios_version'];
            identifiers['bios_serial'] = ret['product_serial'];
            identifiers['board_name'] = ret['board_name'];
            identifiers['board_serial'] = ret['board_serial'];
            identifiers['board_vendor'] = ret['board_vendor'];
            identifiers['board_version'] = ret['board_version'];
            identifiers['product_uuid'] = ret['product_uuid'];
            identifiers['product_name'] = ret['product_name'];
        }
    } catch (e) { console.log(e && e.message ? e.message : e); }

    // BIOS Mode
    try {
        var uefiExist = false;
        var assumePi = false;

        try { uefiExist = (require('fs')).existsSync('/sys/firmware/efi'); }
        catch (ex) { uefiExist = false; }

        try { assumePi = (require('fs')).existsSync('/sys/firmware/devicetree/base/model'); }
        catch (ex) { assumePi = false; }

        if (uefiExist) {
            identifiers['bios_mode'] = 'UEFI';
        } else if (assumePi) {
            var modelBuffer = (require('fs')).readFileSync('/sys/firmware/devicetree/base/model');
            var modelString = modelBuffer.toString().trim()

            if (modelString.includes('Raspberry Pi')) {
                identifiers['bios_mode'] = 'Raspberry Pi Firmware (Proprietary)';
            }
        } else {
            identifiers['bios_mode'] = 'Legacy BIOS (MBR)';
        }
    } catch (ex) { identifiers['bios_mode'] = 'Legacy / Unknown'; }

    // CPU Model info
    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', dataHandler);
    child.stdin.write('cat /proc/cpuinfo | grep -i "model name" | ' + "tr '\\n' ':' | awk -F: '{ print $2 }'\nexit\n");
    child.waitExit();
    try {
        identifiers['cpu_name'] = child.stdout.str.trim();
        if (identifiers['cpu_name'] == "") { // CPU BLANK, check lscpu instead
            child = require('child_process').execFile('/bin/sh', ['sh']);
            child.stdout.str = ''; child.stdout.on('data', dataHandler);
            child.stdin.write('LC_ALL=C lscpu | grep -i "model name" | ' + "tr '\\n' ':' | awk -F: '{ print $2 }'\nexit\n");
            child.waitExit();
            try { identifiers['cpu_name'] = child.stdout.str.trim(); } catch (xx) { }
        }
    } catch (xx) { }

    // Number of physical CPU sockets (distinct 'physical id' values in /proc/cpuinfo).
    // Falls back to lscpu's "Socket(s)" field if physical id is not reported.
    try {
        child = require('child_process').execFile('/bin/sh', ['sh']);
        child.stdout.str = ''; child.stdout.on('data', dataHandler);
        child.stdin.write('grep "physical id" /proc/cpuinfo | sort -u | grep -v "^$" | wc -l\nexit\n');
        child.waitExit();
        var sockets = child.stdout.str.trim();
        if (sockets == "" || sockets == "0") {
            child = require('child_process').execFile('/bin/sh', ['sh']);
            child.stdout.str = ''; child.stdout.on('data', dataHandler);
            child.stdin.write("LC_ALL=C lscpu | awk -F: '/Socket\\(s\\)/ { gsub(/ /,\"\",$2); print $2; exit }'\nexit\n");
            child.waitExit();
            sockets = child.stdout.str.trim();
        }
        if (sockets != "" && parseInt(sockets) > 0) { identifiers['cpu_sockets'] = parseInt(sockets); }
    } catch (xx) { }

    // Kernel info
    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', dataHandler);
    child.stdin.write('uname -r\nexit\n');
    child.waitExit();
    try { ret['kernel_release'] = child.stdout.str.trim(); } catch (xx) { }
    if (ret['kernel_release'].indexOf('-WSL2') !== -1) { identifiers['bios_version'] = 'WSL2'; }

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', dataHandler);
    child.stdin.write('uname -v\nexit\n');
    child.waitExit();
    try { ret['kernel_build'] = child.stdout.str.trim(); } catch (xx) { }

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', dataHandler);
    child.stdin.write('uname -m\nexit\n');
    child.waitExit();
    try { ret['arch'] = child.stdout.str.trim(); } catch (xx) { }

    // Fetch GPU info
    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', dataHandler);
    child.stdin.write("lspci | grep ' VGA ' | tr '\\n' '`' | awk '{ a=split($0,lines" + ',"`"); printf "["; for(i=1;i<a;++i) { split(lines[i],gpu,"r: "); printf "%s\\"%s\\"", (i==1?"":","),gpu[2]; } printf "]"; }\'\nexit\n');
    child.waitExit();
    try { identifiers['gpu_name'] = JSON.parse(child.stdout.str.trim()); } catch (xx) { }

    // Fetch Storage Info
    try { identifiers['storage_devices'] = linux_storageDevices(); } catch (xx) { }

    // Fetch storage volumes
    try { ret.volumes = linux_volumes(); } catch (xx) { }

    values.identifiers = identifiers;
    values.linux = ret;
    trimIdentifiers(values.identifiers);

    var dmidecode = require('lib-finder').findBinary('dmidecode');
    if (dmidecode != null)
    {
        child = require('child_process').execFile('/bin/sh', ['sh']);
        child.stdout.str = ''; child.stdout.on('data', dataHandler);
        child.stderr.str = ''; child.stderr.on('data', dataHandler);
        child.stdin.write(dmidecode + " -t memory | tr '\\n' '`' | ");
        child.stdin.write(" awk '{ ");
        child.stdin.write('   printf("[");');
        child.stdin.write('   comma="";');
        child.stdin.write('   c=split($0, lines, "``");');
        child.stdin.write('   for(i=1;i<=c;++i)');
        child.stdin.write('   {');
        child.stdin.write('      d=split(lines[i], val, "`");');
        child.stdin.write('      split(val[1], tokens, ",");');
        child.stdin.write('      split(tokens[2], dmitype, " ");');
        child.stdin.write('      dmi = dmitype[3]+0; ');
        child.stdin.write('      if(dmi == 5 || dmi == 6 || dmi == 16 || dmi == 17)');
        child.stdin.write('      {');
        child.stdin.write('          ccx="";');
        child.stdin.write('          printf("%s{\\"%s\\": {", comma, val[2]);');
        child.stdin.write('          for(j=3;j<d;++j)');
        child.stdin.write('          {');
        child.stdin.write('             sub(/^[ \\t]*/,"",val[j]);');
        child.stdin.write('             if(split(val[j],tmp,":")>1)');
        child.stdin.write('             {');
        child.stdin.write('                sub(/^[ \\t]*/,"",tmp[2]);');
        child.stdin.write('                gsub(/ /,"",tmp[1]);');
        child.stdin.write('                printf("%s\\"%s\\": \\"%s\\"", ccx, tmp[1], tmp[2]);');
        child.stdin.write('                ccx=",";');
        child.stdin.write('             }');
        child.stdin.write('          }');
        child.stdin.write('          printf("}}");');
        child.stdin.write('          comma=",";');
        child.stdin.write('      }');
        child.stdin.write('   }');
        child.stdin.write('   printf("]");');
        child.stdin.write("}'\nexit\n");
        child.waitExit();

        try
        {
            var j = JSON.parse(child.stdout.str);
            var i, key, key2;
            for (i = 0; i < j.length; ++i)
            {
                for (key in j[i])
                {
                    delete j[i][key]['ArrayHandle'];
                    delete j[i][key]['ErrorInformationHandle'];
                    for (key2 in j[i][key])
                    {
                        if (j[i][key][key2] == 'Unknown' || j[i][key][key2] == 'Not Specified' || j[i][key][key2] == '')
                        {
                            delete j[i][key][key2];
                        }
                    }
                }
            }

            if(j.length > 0){
                var mem = {};
                for (i = 0; i < j.length; ++i)
                {
                    for (key in j[i])
                    {
                        if (mem[key] == null) { mem[key] = []; }
                        mem[key].push(j[i][key]);
                    }
                }
                values.linux.memory = mem;
            }
        }
        catch (e)
        { }
        child = null;
    }

    var usbdevices = require('lib-finder').findBinary('usb-devices');
    if (usbdevices != null)
    {
        var child = require('child_process').execFile('/bin/sh', ['sh']);
        child.stdout.str = ''; child.stdout.on('data', dataHandler);
        child.stderr.str = ''; child.stderr.on('data', dataHandler);
        child.stdin.write(usbdevices + " | tr '\\n' '`' | ");
        child.stdin.write(" awk '");
        child.stdin.write('{');
        child.stdin.write('   comma="";');
        child.stdin.write('   printf("[");');
        child.stdin.write('   len=split($0, group, "``");');
        child.stdin.write('   for(i=1;i<=len;++i)');
        child.stdin.write('   {');
        child.stdin.write('      comma2="";');
        child.stdin.write('      xlen=split(group[i], line, "`");');
        child.stdin.write('      scount=0;');
        child.stdin.write('      for(x=1;x<xlen;++x)');
        child.stdin.write('      {');
        child.stdin.write('         if(line[x] ~ "^S:")');
        child.stdin.write('         {');
        child.stdin.write('            ++scount;');
        child.stdin.write('         }');
        child.stdin.write('      }');
        child.stdin.write('      if(scount>0)');
        child.stdin.write('      {');
        child.stdin.write('         printf("%s{", comma); comma=",";');
        child.stdin.write('         for(x=1;x<xlen;++x)');
        child.stdin.write('         {');
        child.stdin.write('            if(line[x] ~ "^T:")');
        child.stdin.write('            {');
        child.stdin.write('               comma3="";');
        child.stdin.write('               printf("%s\\"hardware\\": {", comma2); comma2=",";');
        child.stdin.write('               sub(/^T:[ \\t]*/, "", line[x]);');
        child.stdin.write('               gsub(/= */, "=", line[x]);');
        child.stdin.write('               blen=split(line[x], tokens, " ");');
        child.stdin.write('               for(y=1;y<blen;++y)');
        child.stdin.write('               {');
        child.stdin.write('                  match(tokens[y],/=/);');
        child.stdin.write('                  h=substr(tokens[y],1,RSTART-1);');
        child.stdin.write('                  v=substr(tokens[y],RSTART+1);');
        child.stdin.write('                  sub(/#/, "", h);');
        child.stdin.write('                  printf("%s\\"%s\\": \\"%s\\"", comma3, h, v); comma3=",";');
        child.stdin.write('               }');
        child.stdin.write('               printf("}");');
        child.stdin.write('            }');
        child.stdin.write('            if(line[x] ~ "^S:")');
        child.stdin.write('            {');
        child.stdin.write('               sub(/^S:[ \\t]*/, "", line[x]);');
        child.stdin.write('               match(line[x], /=/);');
        child.stdin.write('               h=substr(line[x],1,RSTART-1);');
        child.stdin.write('               v=substr(line[x],RSTART+1);');
        child.stdin.write('               printf("%s\\"%s\\": \\"%s\\"", comma2, h,v); comma2=",";');
        child.stdin.write('            }');
        child.stdin.write('         }');
        child.stdin.write('         printf("}");');
        child.stdin.write('      }');
        child.stdin.write('   }');
        child.stdin.write('   printf("]");');
        child.stdin.write("}'\nexit\n");
        child.waitExit();

        try
        {
            values.linux.usb = JSON.parse(child.stdout.str);
        }
        catch(x)
        { }
        child = null;
    }

    var pcidevices = require('lib-finder').findBinary('lspci');
    if (pcidevices != null)
    {
        var child = require('child_process').execFile('/bin/sh', ['sh']);
        child.stdout.str = ''; child.stdout.on('data', dataHandler);
        child.stderr.str = ''; child.stderr.on('data', dataHandler);
        child.stdin.write(pcidevices + " -m | tr '\\n' '`' | ");
        child.stdin.write(" awk '");
        child.stdin.write('{');
        child.stdin.write('   printf("[");');
        child.stdin.write('   comma="";');
        child.stdin.write('   alen=split($0, lines, "`");');
        child.stdin.write('   for(a=1;a<alen;++a)');
        child.stdin.write('   {');
        child.stdin.write('      match(lines[a], / /);');
        child.stdin.write('      blen=split(lines[a], meta, "\\"");');
        child.stdin.write('      bus=substr(lines[a], 1, RSTART);');
        child.stdin.write('      gsub(/ /, "", bus);');
        child.stdin.write('      printf("%s{\\"bus\\": \\"%s\\"", comma, bus); comma=",";');
        child.stdin.write('      printf(", \\"device\\": \\"%s\\"", meta[2]);');
        child.stdin.write('      printf(", \\"manufacturer\\": \\"%s\\"", meta[4]);');
        child.stdin.write('      printf(", \\"description\\": \\"%s\\"", meta[6]);');
        child.stdin.write('      if(meta[8] != "")');
        child.stdin.write('      {');
        child.stdin.write('         printf(", \\"subsystem\\": {");');
        child.stdin.write('         printf("\\"manufacturer\\": \\"%s\\"", meta[8]);');
        child.stdin.write('         printf(", \\"description\\": \\"%s\\"", meta[10]);');
        child.stdin.write('         printf("}");');
        child.stdin.write('      }');
        child.stdin.write('      printf("}");');
        child.stdin.write('   }');
        child.stdin.write('   printf("]");');
        child.stdin.write("}'\nexit\n");
        child.waitExit();

        try
        {
            values.linux.pci = JSON.parse(child.stdout.str);
        }
        catch (x)
        { }
        child = null;
    }

    // Linux Last Boot Up Time
    try {
        child = require('child_process').execFile('/usr/bin/uptime', ['', '-s']); // must include blank value at begining for some reason?
        child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
        child.stderr.on('data', function () { });
        child.waitExit();
        var regex = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
        if (regex.test(child.stdout.str.trim())) {
            values.linux.LastBootUpTime = child.stdout.str.trim();
        } else {
            child = require('child_process').execFile('/bin/sh', ['sh']);
            child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
            child.stdin.write('date -d "@$(( $(date +%s) - $(awk \'{print int($1)}\' /proc/uptime) ))" "+%Y-%m-%d %H:%M:%S"\nexit\n');
            child.waitExit();
            if (regex.test(child.stdout.str.trim())) {
                values.linux.LastBootUpTime = child.stdout.str.trim();
            }
        }
        child = null;
    } catch (ex) { }

    // Linux TPM
    try {
        if (require('fs').statSync('/sys/class/tpm/tpm0').isDirectory()){
            values.tpm = {
                SpecVersion: require('fs').readFileSync('/sys/class/tpm/tpm0/tpm_version_major').toString().trim()
            }
        }
    } catch (ex) { }

    // Linux Batteries
    try {
        var batteries = require('fs').readdirSync('/sys/class/power_supply/');
        if (batteries.length != 0) {
            values.battery = [];
            for (var i in batteries) {
                const filesToRead = [
                    'capacity', 'cycle_count', 'energy_full', 'energy_full_design',
                    'energy_now', 'manufacturer', 'model_name', 'power_now',
                    'serial_number', 'status', 'technology', 'voltage_now'
                ];
                const thedata = {};
                for (var x in filesToRead) {
                    try {
						const filePath = '/sys/class/power_supply/' + batteries[i] + '/' + filesToRead[x];
						if(require('fs').existsSync(filePath)) {
                        	const content = require('fs').readFileSync(filePath).toString().trim();
                        	thedata[filesToRead[x]] = /^\d+$/.test(content) ? parseInt(content, 10) : content;
						}
                    } catch (err) { }
                }
                if (Object.keys(thedata).length === 0) continue; // No data read, skip
                const status = (thedata.status || '').toLowerCase();
                const isCharging = status === 'charging';
                const isDischarging = status === 'discharging';
                const toMilli = function (val) { return Math.round((val || 0) / 1000) }; // Convert from µ units to m units (divide by 1000)
                const batteryJson = {
                    "InstanceName": batteries[i],
                    "CycleCount": thedata.cycle_count || 0,
                    "FullChargedCapacity": toMilli(thedata.energy_full),
                    "Chemistry": (thedata.technology || ''),
                    "DesignedCapacity": toMilli(thedata.energy_full_design),
                    "DeviceName": thedata.model_name || "Battery",
                    "ManufactureName": thedata.manufacturer || "Unknown",
                    "SerialNumber": thedata.serial_number || "unknown",
                    "ChargeRate": isCharging ? toMilli(thedata.power_now) : 0,
                    "Charging": isCharging,
                    "DischargeRate": isDischarging ? toMilli(thedata.power_now) : 0,
                    "Discharging": isDischarging,
                    "RemainingCapacity": toMilli(thedata.energy_now),
                    "Voltage": toMilli(thedata.voltage_now),
                    "Health": (thedata.energy_full && thedata.energy_full_design ? Math.floor((thedata.energy_full / thedata.energy_full_design) * 100) : 0),
                    "BatteryCharge": (thedata.energy_now && thedata.energy_full ? Math.floor((thedata.energy_now / thedata.energy_full) * 100) : (thedata.capacity ? thedata.capacity : 0))
                };
                values.battery.push(batteryJson);
            }
            if (values.battery.length == 0) { delete values.battery; }
        }
    } catch (ex) { }

    return (values);
}

function linux_vmIdentifiers()
{
    // x86 guests see the hypervisor CPUID bit as the hypervisor flag, ARM has no such bit
    var cpu = readHead('/proc/cpuinfo', 8192);
    if (cpu != null && /^flags\s*:.*\bhypervisor\b/m.test(cpu)) { return ({ identifiers: {}, vm: true }); }

    var ret = { identifiers: {} };
    var dmi = '/sys/class/dmi/id/';

    if (require('fs').existsSync(dmi))
    {
        ret.identifiers.bios_vendor = readText(dmi + 'bios_vendor');
        ret.identifiers.bios_version = readText(dmi + 'bios_version');
        ret.identifiers.board_vendor = readText(dmi + 'board_vendor');
        ret.identifiers.board_name = readText(dmi + 'board_name');
        ret.sys_vendor = readText(dmi + 'sys_vendor');
        ret.product_name = readText(dmi + 'product_name');
    }
    else if (linux_isWSL())
    {
        ret.identifiers.bios_vendor = 'Microsoft';
        ret.identifiers.bios_version = 'WSL';
    }

    return (ret);
}
function windows_wmic_results(str)
{
    var lines = str.trim().split('\r\n');
    var keys = lines[0].split(',');
    var i, key, keyval;
    var tokens;
    var result = [];

    console.log('Lines: ' + lines.length, 'Keys: ' + keys.length);

    for (i = 1; i < lines.length; ++i)
    {
        var obj = {};
        console.log('i: ' + i);
        tokens = lines[i].split(',');
        for (key = 0; key < keys.length; ++key)
        {
            var tmp = Buffer.from(tokens[key], 'binary').toString();
            console.log(tokens[key], tmp);
            tokens[key] = tmp == null ? '' : tmp;
            if (tokens[key].trim())
            {
                obj[keys[key].trim()] = tokens[key].trim();
            }
        }
        delete obj.Node;
        result.push(obj);
    }
    return (result);
}

function windows_identifiers()
{
    var ret = { windows: {} };
    var items, item, i;

    ret['identifiers'] = {};

    var values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_Bios", ['ReleaseDate', 'Manufacturer', 'SMBIOSBIOSVersion', 'SerialNumber']);
    if(values[0]){
        ret['identifiers']['bios_date'] = values[0]['ReleaseDate'];
        ret['identifiers']['bios_vendor'] = values[0]['Manufacturer'];
        ret['identifiers']['bios_version'] = values[0]['SMBIOSBIOSVersion'];
        ret['identifiers']['bios_serial'] = values[0]['SerialNumber'];
    }
    ret['identifiers']['bios_mode'] = 'Legacy';

    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_BaseBoard", ['Product', 'SerialNumber', 'Manufacturer', 'Version']);
    if(values[0]){
        ret['identifiers']['board_name'] = values[0]['Product'];
        ret['identifiers']['board_serial'] = values[0]['SerialNumber'];
        ret['identifiers']['board_vendor'] = values[0]['Manufacturer'];
        ret['identifiers']['board_version'] = values[0]['Version'];
    }

    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_ComputerSystemProduct", ['UUID', 'Name']);
    if(values[0]){
        ret['identifiers']['product_uuid'] = values[0]['UUID'];
        ret['identifiers']['product_name'] = values[0]['Name'];
    }

    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_SystemEnclosure", ['SerialNumber', 'SMBIOSAssetTag', 'Manufacturer']);
    if(values[0]){
        ret['identifiers']['chassis_serial'] = values[0]['SerialNumber'];
        ret['identifiers']['chassis_assettag'] = values[0]['SMBIOSAssetTag'];
        ret['identifiers']['chassis_manufacturer'] = values[0]['Manufacturer'];
    }

    trimIdentifiers(ret.identifiers);

    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_PhysicalMemory");
    if(values[0]){
        trimResults(values);
        ret.windows.memory = values;
    }

    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_OperatingSystem");
    if(values[0]){
        trimResults(values);
        ret.windows.osinfo = values[0];
		
		try {
            var reg = require('win-registry');
            var ubr = reg.QueryKey(reg.HKEY.LocalMachine, 'Software\\Microsoft\\Windows NT\\CurrentVersion', 'UBR');
            if(ubr && ret.windows.osinfo.Version){
                ret.windows.osinfo.BuildRevision = ret.windows.osinfo.Version + "." + ubr 
            }
        } catch (ex){}
    }

    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_DiskPartition");
    if(values[0]){
        trimResults(values);
        ret.windows.partitions = values;
        for (var i in values) {
            if (values[i].Type=='GPT: System') {
                ret['identifiers']['bios_mode'] = 'UEFI';
            }
        }
    }

    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_Processor", ['Caption', 'DeviceID', 'Manufacturer', 'MaxClockSpeed', 'Name', 'SocketDesignation']);
    if(values[0]){
        ret.windows.cpu = values;
    }
    
    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_VideoController", ['Name', 'CurrentHorizontalResolution', 'CurrentVerticalResolution']);
    if(values[0]){
        ret.windows.gpu = values;
    }

    values = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT * FROM Win32_DiskDrive", ['Caption', 'DeviceID', 'Model', 'Partitions', 'Size', 'Status']);
    if(values[0]){
        ret.windows.drives = values;
    }
    
    // Insert GPU names
    ret.identifiers.gpu_name = [];
    for (var gpuinfo in ret.windows.gpu)
    {
        if (ret.windows.gpu[gpuinfo].Name) { ret.identifiers.gpu_name.push(ret.windows.gpu[gpuinfo].Name); }
    }

    // Insert Storage Devices
    ret.identifiers.storage_devices = [];
    for (var dv in ret.windows.drives)
    {
        ret.identifiers.storage_devices.push({ Caption: ret.windows.drives[dv].Caption, Model: ret.windows.drives[dv].Model, Size: ret.windows.drives[dv].Size });
    }

    try { ret.identifiers.cpu_name = ret.windows.cpu[0].Name; } catch (x) { }

    // Number of physical CPU sockets.
    try {
        var sysinfo = require('win-wmi-fixed').query('ROOT\\CIMV2', "SELECT NumberOfProcessors FROM Win32_ComputerSystem");
        if (sysinfo[0] && sysinfo[0]['NumberOfProcessors'] != null && sysinfo[0]['NumberOfProcessors'] != '') {
            ret.identifiers.cpu_sockets = parseInt(sysinfo[0]['NumberOfProcessors']);
        }
    } catch (x) { }

    // Windows TPM
    IntToStr = function (v) { return String.fromCharCode((v >> 24) & 0xFF, (v >> 16) & 0xFF, (v >> 8) & 0xFF, v & 0xFF); };
    try {
        values = require('win-wmi-fixed').query('ROOT\\CIMV2\\Security\\MicrosoftTpm', "SELECT * FROM Win32_Tpm", ['IsActivated_InitialValue','IsEnabled_InitialValue','IsOwned_InitialValue','ManufacturerId','ManufacturerVersion','SpecVersion']);
        if(values[0]) {
            ret.tpm = {
                SpecVersion: values[0].SpecVersion.split(",")[0],
                ManufacturerId: IntToStr(values[0].ManufacturerId).replace(/[^\x00-\x7F]/g, ""),
                ManufacturerVersion: values[0].ManufacturerVersion,
                IsActivated: values[0].IsActivated_InitialValue,
                IsEnabled: values[0].IsEnabled_InitialValue,
                IsOwned: values[0].IsOwned_InitialValue,
            }
        }
    } catch (ex) { }

    // Windows Batteries
    IntToStrLE = function (v) { return String.fromCharCode(v & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF, (v >> 24) & 0xFF); };
    try {
        function mergeJSONArrays() {
            var resultMap = {};
            var result = [];
            // Loop through all arguments (arrays)
            for (var i = 0; i < arguments.length; i++) {
                var currentArray = arguments[i];
                // Skip if not an array
                if (!currentArray || currentArray.constructor !== Array) {
                    continue;
                }
                // Process each object in the array
                for (var j = 0; j < currentArray.length; j++) {
                    var obj = currentArray[j];
                    // Skip if not an object or missing InstanceName
                    if (!obj || typeof obj !== 'object' || !obj.InstanceName) {
                        continue;
                    }
                    var name = obj.InstanceName;
                    // Create new entry if it doesn't exist
                    if (!resultMap[name]) {
                        resultMap[name] = { InstanceName: name };
                        result.push(resultMap[name]);
                    }
                    // Copy all properties except InstanceName
                    for (var key in obj) {
                        if (obj.hasOwnProperty(key) && key !== 'InstanceName') {
                            resultMap[name][key] = obj[key];
                        }
                    }
                }
            }
            return result;
        }
        values = require('win-wmi-fixed').query('ROOT\\WMI', "SELECT * FROM BatteryCycleCount",['InstanceName','CycleCount']);
        var values2 = require('win-wmi-fixed').query('ROOT\\WMI', "SELECT * FROM BatteryFullChargedCapacity",['InstanceName','FullChargedCapacity']);
        var values3 = require('win-wmi-fixed').query('ROOT\\WMI', "SELECT * FROM BatteryRuntime",['InstanceName','EstimatedRuntime']);
        var values4 = require('win-wmi-fixed').query('ROOT\\WMI', "SELECT * FROM BatteryStaticData",['InstanceName','Chemistry','DesignedCapacity','DeviceName','ManufactureDate','ManufactureName','SerialNumber']);
        for (i = 0; i < values4.length; ++i) {
            if (values4[i].Chemistry) { values4[i].Chemistry = IntToStrLE(parseInt(values4[i].Chemistry)); }
            if (values4[i].ManufactureDate) { if (values4[i].ManufactureDate.indexOf('*****') != -1) delete values4[i].ManufactureDate; }
        }
        var values5 = require('win-wmi-fixed').query('ROOT\\WMI', "SELECT * FROM BatteryStatus",['InstanceName','ChargeRate','Charging','DischargeRate','Discharging','RemainingCapacity','Voltage']);
        var values6 = [];
        if (values2.length > 0 && values4.length > 0) {
            for (i = 0; i < values2.length; ++i) {
                for (var j = 0; j < values4.length; ++j) {
                    if (values2[i].InstanceName == values4[j].InstanceName) {
                        if ((values4[j].DesignedCapacity && values4[j].DesignedCapacity > 0) && (values2[i].FullChargedCapacity && values2[i].FullChargedCapacity > 0)) {
                            values6[i] = { 
                                Health: Math.floor((values2[i].FullChargedCapacity / values4[j].DesignedCapacity) * 100),
                                InstanceName: values2[i].InstanceName
                            };
                            if (values6[i].Health > 100) { values6[i].Health = 100; }
                        } else {
                            values6[i] = { Health: 0, InstanceName: values2[i].InstanceName };
                        }
                        break;
                    }
                }
            }
        }
        var values7 = [];
        if (values2.length > 0 && values5.length > 0) {
            for (i = 0; i < values2.length; ++i) {
                for (var j = 0; j < values5.length; ++j) {
                    if (values2[i].InstanceName == values5[j].InstanceName) {
                        if ((values2[i].FullChargedCapacity && values2[i].FullChargedCapacity > 0) && (values5[j].RemainingCapacity && values5[j].RemainingCapacity > 0)) {
                            values7[i] = { 
                                BatteryCharge: Math.floor((values5[j].RemainingCapacity / values2[i].FullChargedCapacity) * 100),
                                InstanceName: values2[i].InstanceName
                            };
                        } else {
                            values7[i] = { BatteryCharge: 0, InstanceName: values2[i].InstanceName };
                        }
                        break;
                    }
                }
            }
        }
        ret.battery = mergeJSONArrays(values, values2, values3, values4, values5, values6, values7);
    } catch (ex) { }

    return (ret);
}
function windows_vmIdentifiers()
{
    var reg = require('win-registry');
    var ret = { identifiers: {} };
    function bios(name)
    {
        try { return (reg.QueryKey(reg.HKEY.LocalMachine, 'HARDWARE\\DESCRIPTION\\System\\BIOS', name)); } catch (e) { return (null); }
    }

    ret.identifiers.bios_vendor = bios('BIOSVendor');
    ret.identifiers.bios_version = bios('BIOSVersion');
    ret.identifiers.board_vendor = bios('BaseBoardManufacturer');
    ret.identifiers.board_name = bios('BaseBoardProduct');
    ret.sys_vendor = bios('SystemManufacturer');

    return (ret);
}
function macos_identifiers()
{
    var ret = { identifiers: {}, darwin: {} };
    var child;

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stdin.write('ioreg -d2 -c IOPlatformExpertDevice | grep board-id | awk -F= \'{ split($2, res, "\\""); print res[2]; }\'\nexit\n');
    child.waitExit();
    ret.identifiers.board_name = child.stdout.str.trim();

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stdin.write('ioreg -d2 -c IOPlatformExpertDevice | grep IOPlatformSerialNumber | awk -F= \'{ split($2, res, "\\""); print res[2]; }\'\nexit\n');
    child.waitExit();
    ret.identifiers.board_serial = child.stdout.str.trim();

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stdin.write('ioreg -d2 -c IOPlatformExpertDevice | grep manufacturer | awk -F= \'{ split($2, res, "\\""); print res[2]; }\'\nexit\n');
    child.waitExit();
    ret.identifiers.board_vendor = child.stdout.str.trim();

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stdin.write('ioreg -d2 -c IOPlatformExpertDevice | grep version | awk -F= \'{ split($2, res, "\\""); print res[2]; }\'\nexit\n');
    child.waitExit();
    ret.identifiers.board_version = child.stdout.str.trim();

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stdin.write('ioreg -d2 -c IOPlatformExpertDevice | grep IOPlatformUUID | awk -F= \'{ split($2, res, "\\""); print res[2]; }\'\nexit\n');
    child.waitExit();
    ret.identifiers.product_uuid = child.stdout.str.trim();

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stdin.write('sysctl -n machdep.cpu.brand_string\nexit\n');
    child.waitExit();
    ret.identifiers.cpu_name = child.stdout.str.trim();

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stdin.write('system_profiler SPMemoryDataType\nexit\n');
    child.waitExit();
    var lines = child.stdout.str.trim().split('\n');
    if(lines.length > 0) {
        const memorySlots = [];
        if(lines[2].trim().includes('Memory Slots:')) { // OLD MACS WITH SLOTS
            var memorySlots1 = child.stdout.str.split(/\n{2,}/).slice(3);
            memorySlots1.forEach(function(slot,index) {
                var lines = slot.split('\n');
                if(lines.length == 1){ // start here
                    if(lines[0].trim()!=''){
                        var slotObj = { DeviceLocator: lines[0].trim().replace(/:$/, '') }; // Initialize name as an empty string
                        var nextline = memorySlots1[index+1].split('\n');
                        nextline.forEach(function(line) {
                            if (line.trim() !== '') {
                                var parts = line.split(':');
                                var key = parts[0].trim();
                                var value = parts[1].trim();
                                value = (key == 'Part Number' || key == 'Manufacturer') ? hexToAscii(parts[1].trim()) : parts[1].trim();
                                slotObj[key.replace(' ','')] = value; // Store attribute in the slot object
                            }
                        });
                        memorySlots.push(slotObj);
                    }
                }
            });
        } else { // NEW MACS WITHOUT SLOTS
            memorySlots.push({ DeviceLocator: "Onboard Memory", Size: lines[2].split(":")[1].trim(), PartNumber: lines[3].split(":")[1].trim(), Manufacturer: lines[4].split(":")[1].trim() })
        }
        ret.darwin.memory = memorySlots;
    }

    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
    child.stdin.write('diskutil info -all\nexit\n');
    child.waitExit();
    var sections = child.stdout.str.split('**********\n');
    if(sections.length > 0){
        var devices = [];
        for (var i = 0; i < sections.length; i++) {
            var lines = sections[i].split('\n');
            var deviceInfo = {};
            var wholeYes = false;
            var physicalYes = false;
            var oldmac = false;
            for (var j = 0; j < lines.length; j++) {
                var keyValue = lines[j].split(':');
                var key = keyValue[0].trim();
                var value = keyValue[1] ? keyValue[1].trim() : '';
                if (key === 'Virtual') oldmac = true;
                if (key === 'Whole' && value === 'Yes') wholeYes = true;
                if (key === 'Virtual' && value === 'No') physicalYes = true;
                if(value && key === 'Device / Media Name'){
                    deviceInfo['Caption'] = value;
                }
                if(value && key === 'Disk Size'){
                    deviceInfo['Size'] = value.split(' ')[0] + ' ' + value.split(' ')[1];
                }
            }
            if (wholeYes) {
                if (oldmac) {
                    if (physicalYes) devices.push(deviceInfo);
                } else {
                    devices.push(deviceInfo);
                }
            }
        }
        ret.identifiers.storage_devices = devices;
    }

    // Fetch storage volumes using df
    child = require('child_process').execFile('/bin/sh', ['sh']);
    child.stdout.str = ''; child.stdout.on('data', dataHandler);
    child.stdin.write('df -aHY | awk \'NR>1 {printf "{\\"size\\":\\"%s\\",\\"used\\":\\"%s\\",\\"available\\":\\"%s\\",\\"mount_point\\":\\"%s\\",\\"type\\":\\"%s\\"},", $3, $4, $5, $10, $2}\' | sed \'$ s/,$//\' | awk \'BEGIN {printf "["} {printf "%s", $0} END {printf "]"}\'\nexit\n');
    child.waitExit();
    try {
        ret.darwin.volumes = JSON.parse(child.stdout.str.trim());
        for (var index = 0; index < ret.darwin.volumes.length; index++) {
            if (ret.darwin.volumes[index].type == 'auto_home'){
                ret.darwin.volumes.splice(index,1);
            }
        }
        if (ret.darwin.volumes.length == 0) { // not sonima OS so dont show type for now
            child = require('child_process').execFile('/bin/sh', ['sh']);
            child.stdout.str = ''; child.stdout.on('data', dataHandler);
            child.stdin.write('df -aH | awk \'NR>1 {printf "{\\"size\\":\\"%s\\",\\"used\\":\\"%s\\",\\"available\\":\\"%s\\",\\"mount_point\\":\\"%s\\"},", $2, $3, $4, $9}\' | sed \'$ s/,$//\' | awk \'BEGIN {printf "["} {printf "%s", $0} END {printf "]"}\'\nexit\n');
            child.waitExit();
            try {
                ret.darwin.volumes = JSON.parse(child.stdout.str.trim());
                for (var index = 0; index < ret.darwin.volumes.length; index++) {
                    if (ret.darwin.volumes[index].size == 'auto_home'){
                        ret.darwin.volumes.splice(index,1);
                    }
                }
            } catch (xx) { }
        }
    } catch (xx) { }
    child = null;

    // MacOS Last Boot Up Time
    try {
        child = require('child_process').execFile('/usr/sbin/sysctl', ['', 'kern.boottime']); // must include blank value at begining for some reason?
        child.stdout.str = ''; child.stdout.on('data', function (c) { this.str += c.toString(); });
        child.stderr.on('data', function () { });
        child.waitExit();
        const timestampMatch = /\{ sec = (\d+), usec = \d+ \}/.exec(child.stdout.str.trim());
        if (!ret.darwin) {
            ret.darwin = { LastBootUpTime: parseInt(timestampMatch[1]) };
        } else {
            ret.darwin.LastBootUpTime = parseInt(timestampMatch[1]);
        }
        child = null;
    } catch (ex) { }

    trimIdentifiers(ret.identifiers);

    child = null;
    return (ret);
}

function macos_vmIdentifiers()
{
    var val = sysctl('kern.hv_vmm_present');
    if (val) { return ({ identifiers: {}, vm: val.toBuffer().readUInt32LE() != 0 }); }

    // Before macOS 11
    val = sysctl('machdep.cpu.features');
    return ({ identifiers: {}, vm: val != null && val.String.split(' ').indexOf('VMM') >= 0 });
}

function hexToAscii(hexString) {
    if(!hexString.startsWith('0x')) return hexString.trim();
    hexString = hexString.startsWith('0x') ? hexString.slice(2) : hexString;
    var str = '';
    for (var i = 0; i < hexString.length; i += 2) {
        var hexPair = hexString.substr(i, 2);
        str += String.fromCharCode(parseInt(hexPair, 16));
    }
    str = str.replace(/[\u007F-\uFFFF]/g, ''); // Remove characters from 0x0080 to 0xFFFF
    return str.trim();
}

function win_chassisType()
{
    // use new win-wmi-fixed module to get arrays correctly for time being
    try {
        var tokens = require('win-wmi-fixed').query('ROOT\\CIMV2', 'SELECT ChassisTypes FROM Win32_SystemEnclosure', ['ChassisTypes']);
        if (tokens[0]) {
            return (parseInt(tokens[0]['ChassisTypes'][0]));
        }
    } catch (e) {
        return (2); // unknown
    }
}

function win_systemType()
{
    try {
        var tokens = require('win-wmi-fixed').query('ROOT\\CIMV2', 'SELECT PCSystemType FROM Win32_ComputerSystem', ['PCSystemType']);
        if (tokens[0]) {
            return (parseInt(tokens[0]['PCSystemType']));
        } else {
            return (parseInt(1)); // default is desktop
        }
    } catch (ex) {
        return (parseInt(1)); // default is desktop
    }

}

function win_formFactor(chassistype)
{
    var ret = 'DESKTOP';
    switch (chassistype)
    {
        case 11:    // Handheld
        case 30:    // Tablet
        case 31:    // Convertible
        case 32:    // Detachable
            ret = 'TABLET';
            break;
        case 9:     // Laptop
        case 10:    // Notebook
        case 14:    // Sub Notebook
            ret = 'LAPTOP';
            break;
        default:
            ret = win_systemType() == 2 ? 'MOBILE' : 'DESKTOP';
            break;
    }

    return (ret);
}

var vmIdentifiers;
switch(process.platform)
{
    case 'linux':
        module.exports = { _ObjectID: 'identifiers', get: linux_identifiers };
        vmIdentifiers = linux_vmIdentifiers;
        break;
    case 'win32':
        module.exports = { _ObjectID: 'identifiers', get: windows_identifiers, chassisType: win_chassisType, formFactor: win_formFactor, systemType: win_systemType };
        vmIdentifiers = windows_vmIdentifiers;
        break;
    case 'darwin':
        module.exports = { _ObjectID: 'identifiers', get: macos_identifiers };
        vmIdentifiers = macos_vmIdentifiers;
        break;
    default:
        module.exports = { get: function () { throw ('Unsupported Platform'); } };
        vmIdentifiers = module.exports.get;
        break;
}
module.exports.isDocker = function isDocker()
{
    return (process.platform == 'linux' && require('fs').existsSync('/.dockerenv'));
};
module.exports.isBatteryPowered = function isBatteryOperated()
{
    if (isBatteryOperated.cached != null) { return (isBatteryOperated.cached); }

    var ret = false;
    switch(process.platform)
    {
        default:
            break;
        case 'linux':
            var devices = [];
            try { devices = require('fs').readdirSync('/sys/class/power_supply'); } catch (e) { }
            for (var i = 0; i < devices.length && !ret; ++i)
            {
                // A battery with the Device scope powers a peripheral, such as a wireless mouse, not this machine
                var psy = '/sys/class/power_supply/' + devices[i] + '/';
                ret = readText(psy + 'type') == 'Battery' && readText(psy + 'scope') != 'Device';
            }
            break;
        case 'win32':
            var GM = require('_GenericMarshal');
            var stats = GM.CreateVariable(12);
            var kernel32 = GM.CreateNativeProxy('Kernel32.dll');
            kernel32.CreateMethod('GetSystemPowerStatus');
            if (kernel32.GetSystemPowerStatus(stats).Val != 0)
            {
                if(stats.toBuffer()[1] != 128 && stats.toBuffer()[1] != 255)
                {
                    ret = true;
                }
                else
                {
                    // No Battery detected, so lets check if there is supposed to be one
                    try
                    {
                        var powrprof = GM.CreateNativeProxy('PowrProf.dll');
                        powrprof.CreateMethod('PowerDeterminePlatformRole');
                        ret = powrprof.PowerDeterminePlatformRole().Val == 2; // PlatformRoleMobile
                    }
                    catch (e) { }
                }
            }
            break;
        case 'darwin':
            try
            {
                var GM = require('_GenericMarshal');
                var iokit = GM.CreateNativeProxy('/System/Library/Frameworks/IOKit.framework/IOKit');
                iokit.CreateMethod('IOServiceMatching');
                iokit.CreateMethod('IOServiceGetMatchingService');
                iokit.CreateMethod('IOObjectRelease');
                var battery = iokit.IOServiceGetMatchingService(0, iokit.IOServiceMatching(GM.CreateVariable('AppleSmartBattery')));
                if (battery.Val != 0) { ret = true; iokit.IOObjectRelease(battery); }
            }
            catch (e) { }
            break;
    }
    isBatteryOperated.cached = ret;
    return (ret);
};
module.exports.isVM = function isVM()
{
    if (isVM.cached != null) { return (isVM.cached); }

    var ret = false;
    var id = vmIdentifiers();
    if (id.sys_vendor)
    {
        switch (id.sys_vendor)
        {
            case 'VMware, Inc.':
            case 'QEMU':
            case 'Xen':
                ret = true;
                break;
            default:
                break;
        }
    }
    if (id.vm) { ret = true; }
    if (id.identifiers.bios_vendor)
    {
        switch(id.identifiers.bios_vendor)
        {
            case 'VMware, Inc.':
            case 'Xen':
            case 'SeaBIOS':
            case 'EFI Development Kit II / OVMF':
            case 'Proxmox distribution of EDK II':
                ret = true;
                break;
            default:
                break;
        }
    }
    if (id.identifiers.board_vendor && id.identifiers.board_vendor == 'VMware, Inc.') { ret = true; }
    if (id.identifiers.board_name)
    {
        switch (id.identifiers.board_name)
        {
            case 'VirtualBox':
            case 'Virtual Machine':
                ret = true;
                break;
            default:
                break;
        }
    }
    if (!ret)
    {
        // More virtual machines, recognized by how one of their SMBIOS names starts
        var names = ['Parallels', 'BHYVE', 'Bochs', 'KubeVirt', 'KVM', 'OpenStack', 'Google Compute Engine', 'Apple Virtualization'];
        var fields = [id.sys_vendor, id.product_name, id.identifiers.bios_vendor, id.identifiers.board_vendor];
        for (var f = 0; f < fields.length && !ret; ++f)
        {
            for (var n = 0; n < names.length && !ret; ++n) { ret = (fields[f] != null && fields[f].indexOf(names[n]) == 0); }
        }
        // An Amazon EC2 bare metal instance reports the same vendor, but its product name ends in .metal
        if (id.sys_vendor == 'Amazon EC2' && !(id.product_name && id.product_name.slice(-6) == '.metal')) { ret = true; }
    }

    if (id.identifiers.bios_vendor == 'Microsoft' && id.identifiers.bios_version && id.identifiers.bios_version.slice(0,3) === 'WSL') { ret = true; }

    if (!ret) { ret = this.isDocker(); }
    isVM.cached = ret;
    return (ret);
};

// bios_date = BIOS->ReleaseDate
// bios_vendor = BIOS->Manufacturer
// bios_version = BIOS->SMBIOSBIOSVersion
// board_name = BASEBOARD->Product = ioreg/board-id
// board_serial = BASEBOARD->SerialNumber = ioreg/serial-number | ioreg/IOPlatformSerialNumber
// board_vendor = BASEBOARD->Manufacturer = ioreg/manufacturer
// board_version = BASEBOARD->Version
