/**
* @description MeshCentral IP KVM Management Module
* @author Ylian Saint-Hilaire
* @copyright Intel Corporation 2021-2022
* @license Apache-2.0
* @version v0.0.1
*/

const KVM_MODEL_DEVICES = 3; // IP-KVM devices group: only a container, each device has its own connection settings (node.kvm)
const IPKVM_POWER_INTERVAL = 3000; // IP-KVM devices: one power action at a time, at most one every 3 seconds
const IPKVM_POWER_ACTIONS = { 2: 'off', 3: 'reset', 5: 'off_hard' }; // IP-KVM devices: web UI power actiontype to driver power action, 4 (sleep) is not supported

// Full site administrators see the error text of IP-KVM devices (addresses, device answers), other users the text of the status code
function isIpKvmFullAdmin(user) { return (user != null) && (user.siteadmin === 0xFFFFFFFF); }

function CreateIPKVMManager(parent) {
    const obj = {};
    obj.parent = parent;
    obj.managedGroups = {} // meshid --> Manager
    obj.managedPorts = {} // nodeid --> PortInfo
    obj.managedDevices = {} // nodeid --> Manager, IP-KVM devices with their own connection settings (group model 3)
    obj.startDevice = startDevice;
    obj.removeDevice = function (nodeid) { removeIpKvmNodeUpdates(nodeid); removeDevice(nodeid); }; // The device is removed, not restarted

    // Mesh Rights
    const MESHRIGHT_EDITMESH = 0x00000001; // 1
    const MESHRIGHT_MANAGEUSERS = 0x00000002; // 2
    const MESHRIGHT_MANAGECOMPUTERS = 0x00000004; // 4
    const MESHRIGHT_REMOTECONTROL = 0x00000008; // 8
    const MESHRIGHT_AGENTCONSOLE = 0x00000010; // 16
    const MESHRIGHT_SERVERFILES = 0x00000020; // 32
    const MESHRIGHT_WAKEDEVICE = 0x00000040; // 64
    const MESHRIGHT_SETNOTES = 0x00000080; // 128
    const MESHRIGHT_REMOTEVIEWONLY = 0x00000100; // 256
    const MESHRIGHT_NOTERMINAL = 0x00000200; // 512
    const MESHRIGHT_NOFILES = 0x00000400; // 1024
    const MESHRIGHT_NOAMT = 0x00000800; // 2048
    const MESHRIGHT_DESKLIMITEDINPUT = 0x00001000; // 4096
    const MESHRIGHT_LIMITEVENTS = 0x00002000; // 8192
    const MESHRIGHT_CHATNOTIFY = 0x00004000; // 16384
    const MESHRIGHT_UNINSTALL = 0x00008000; // 32768
    const MESHRIGHT_NODESKTOP = 0x00010000; // 65536
    const MESHRIGHT_REMOTECOMMAND = 0x00020000; // 131072
    const MESHRIGHT_RESETOFF = 0x00040000; // 262144
    const MESHRIGHT_GUESTSHARING = 0x00080000; // 524288
    const MESHRIGHT_DEVICEDETAILS = 0x00100000; // ?1048576?
    const MESHRIGHT_NOREGISTRY = 0x00400000; // 4194304
    const MESHRIGHT_ADMIN = 0xFFFFFFFF;

    var loading = null; // IP-KVM devices being loaded at server start: { pending, removed: { nodeid: 1 } }

    // Subscribe for mesh creation events, and to all events for the IP-KVM devices: removal, name changes and server stop
    parent.AddEventDispatch(['*', 'server-createmesh', 'server-deletemesh', 'server-editmesh', 'devport-operation'], obj);
    obj.HandleEvent = function (source, event, ids, id) {
        if ((event == null) || (typeof event != 'object')) return;
        if (event.action == 'removenode') {
            obj.removeDevice(event.nodeid);
            if (loading != null) { loading.removed[event.nodeid] = 1; }
            return;
        } else if (event.action == 'changenode') {
            const device = obj.managedDevices[event.nodeid];
            if ((device != null) && (event.node != null) && (typeof event.node.name == 'string')) { device.name = event.node.name; }
            return;
        } else if ((event.action == 'stopped') && (event.etype == 'server')) {
            for (var i in obj.managedDevices) { obj.managedDevices[i].onChanged = null; obj.managedDevices[i].stop(); }
            return;
        }
        if (event.mtype != 4) return;
        if (event.action == 'createmesh') {
            // Start managing this new device group
            startManagement(parent.webserver.meshes[event.meshid]);
        } else if (event.action == 'deletemesh') {
            // Stop managing this device group
            stopManagement(event.meshid);
            for (var i in obj.managedDevices) { if (obj.managedDevices[i].meshid == event.meshid) { obj.removeDevice(i); } }
        } else if ((event.action == 'meshchange') && (event.relayid != null)) {
            // See if the relayid changed
            changeManagementRelayId(event.meshid, event.relayid);
        } else if ((event.action == 'turnon') || (event.action == 'turnoff')) {
            // Perform power operation
            const device = obj.managedDevices[event.nodeid];
            if (device != null) { device.powerOperation(event); return; }
            const manager = obj.managedGroups[event.meshid];
            if ((manager) && (manager.powerOperation)) { manager.powerOperation(event); }
        }
    }

    // Run thru the list of device groups that require 
    const deviceMeshes = {}; // domainid --> [meshid], device groups holding IP-KVM devices
    for (var i in parent.webserver.meshes) {
        const mesh = parent.webserver.meshes[i];
        if ((mesh.mtype == 4) && (mesh.deleted == null)) { startManagement(mesh); }
        if ((mesh.deleted == null) && isIpKvmDevicesGroup(mesh)) { if (deviceMeshes[mesh.domain] == null) { deviceMeshes[mesh.domain] = [mesh._id]; } else { deviceMeshes[mesh.domain].push(mesh._id); } }
    }

    // Start managing a IP KVM device
    function startManagement(mesh) {
        if ((mesh == null) || (mesh.mtype != 4) || (mesh.kvm == null) || (mesh.deleted != null) || (obj.managedGroups[mesh._id] != null)) return;
        if (mesh.kvm.model == KVM_MODEL_DEVICES) return; // IP-KVM devices group, each device is managed on its own (startDevice)
        var port = 443, hostSplit = mesh.kvm.host.split(':'), host = hostSplit[0];
        if (hostSplit.length == 2) { port = parseInt(hostSplit[1]); }
        if (mesh.kvm.model == 1) { // Raritan KX III
            const manager = CreateRaritanKX3Manager(obj, host, port, mesh.kvm.user, mesh.kvm.pass);
            manager.meshid = mesh._id;
            manager.relayid = mesh.relayid;
            manager.domainid = mesh._id.split('/')[1];
            obj.managedGroups[mesh._id] = manager;
            manager.onStateChanged = onStateChanged;
            manager.onPortsChanged = onPortsChanged;
            manager.start();
        } else if (mesh.kvm.model == 2) { // WebPowerSwitch 7
            const manager = CreateWebPowerSwitch(obj, host, port, mesh.kvm.user, mesh.kvm.pass);
            manager.meshid = mesh._id;
            manager.relayid = mesh.relayid;
            manager.domainid = mesh._id.split('/')[1];
            obj.managedGroups[mesh._id] = manager;
            manager.onStateChanged = onStateChanged;
            manager.onPortsChanged = onPortsChanged;
            manager.start();
        }
    }

    // Start managing a IP-KVM device that has its own connection settings (node.kvm), restarts it if already managed
    function startDevice(node) {
        if ((isIpKvmDeviceNode(node) == false) || (typeof node._id != 'string') || (node.kvm == null) || (typeof node.kvm != 'object')) return;
        const mesh = parent.webserver.meshes[node.meshid];
        if ((mesh == null) || (mesh.deleted != null) || (isIpKvmDevicesGroup(mesh) == false)) return;
        removeDevice(node._id);
        if (parent.multiServer != null) { parent.debug('relay', 'IPKVM: Device "' + node.name + '" is not supported in multi-server mode, not managed.'); return; }
        const manager = CreateIpKvmDriverManager(obj, node, mesh);
        obj.managedDevices[node._id] = manager;
        obj.managedPorts[node._id] = { name: node.name, meshid: node.meshid, kvmpower: (node.kvmpower == 1) ? 1 : 0 };
        manager.onChanged = onDeviceChanged;
        manager.onMessageChanged = onDeviceMessageChanged;
        manager.onCertPinned = onDeviceCertPinned;
        manager.start();
        onDeviceMessageChanged(manager); // Status of the new settings, the web UI may still show the one before a change
    }

    // Running manager of a IP-KVM device node, null when the device is no longer managed (removed, group deleted)
    function getManagedDevice(node) {
        const mesh = parent.webserver.meshes[node.meshid];
        if ((mesh == null) || (mesh.deleted != null) || (isIpKvmDevicesGroup(mesh) == false)) return null;
        return obj.managedDevices[node._id] || null;
    }

    // Change the connection settings of a IP-KVM device (changeipkvmdevice), the device restarts when they changed
    obj.changeDevice = function (nodeid, mesh, command, func) {
        changeIpKvmDevice(parent.db, nodeid, mesh, command, getManagedDevice, function (err, r) {
            if ((err == null) && (r.changed == true) && (obj.managedDevices[nodeid] != null)) { startDevice(r.node); }
            func(err, r);
        });
    }

    // Forget the pinned certificate of a IP-KVM device (ipkvmforgetcert), the device restarts so it pins anew
    obj.forgetDeviceCert = function (nodeid, mesh, func) {
        forgetIpKvmDeviceCert(parent.db, nodeid, mesh, getManagedDevice, function (err, r) {
            if ((err == null) && (obj.managedDevices[nodeid] != null)) { startDevice(r.node); }
            func(err, r);
        });
    }

    // Stop managing a IP-KVM device
    function removeDevice(nodeid) {
        const manager = obj.managedDevices[nodeid];
        if (manager == null) return;
        manager.stop();
        delete obj.managedDevices[nodeid];
        const port = obj.managedPorts[nodeid];
        if ((port != null) && (port.online == true)) { parent.ClearConnectivityState(manager.meshid, nodeid, 1, null, null); }
        delete obj.managedPorts[nodeid];
    }

    // Called by a IP-KVM device manager when the device connectivity, power state or power control changes
    function onDeviceChanged(manager) {
        const port = obj.managedPorts[manager.nodeid];
        if ((port == null) || (obj.managedDevices[manager.nodeid] !== manager)) return;
        if (manager.state == 2) {
            const power = (manager.power == null) ? 0 : (manager.power ? 1 : 8);
            if ((port.online != true) || (port.power != power)) {
                port.online = true;
                port.power = power;
                parent.SetConnectivityState(manager.meshid, manager.nodeid, Date.now(), 1, power, null, null);
            }
            const kvmpower = manager.powerCtl ? 1 : 0;
            if (port.kvmpower != kvmpower) { port.kvmpower = kvmpower; setDeviceKvmPower(manager, kvmpower); }
        } else if ((manager.state == 0) && (port.online == true)) {
            port.online = false;
            delete port.power;
            parent.ClearConnectivityState(manager.meshid, manager.nodeid, 1, null, null);
        }
    }

    // Called by a IP-KVM device manager when its status message changes. Users get the status code text, full site administrators the device's error text.
    function onDeviceMessageChanged(manager) {
        if (obj.managedDevices[manager.nodeid] !== manager) return;
        const status = obj.getDeviceStatus(manager.nodeid), event = deviceStatusEvent(manager, status);
        parent.DispatchEvent(parent.webserver.CreateNodeDispatchTargets(manager.meshid, manager.nodeid), obj, event);
        const detail = obj.getDeviceStatus(manager.nodeid, true);
        if ((status == null) || (detail.message == status.message)) return;
        const admins = []; // Full site administrators of the domain with rights on the device, as the ipkvmstatus command
        for (var i in parent.webserver.users) { const u = parent.webserver.users[i]; if ((u.domain == manager.domainid) && isIpKvmFullAdmin(u) && (parent.webserver.GetNodeRights(u, manager.meshid, manager.nodeid) != 0)) { admins.push(u._id); } }
        if (admins.length > 0) { parent.DispatchEvent(admins, obj, deviceStatusEvent(manager, detail)); }
    }
    function deviceStatusEvent(manager, status) {
        const event = { etype: 'node', action: 'ipkvmstatus', nodeid: manager.nodeid, meshid: manager.meshid, domain: manager.domainid, status: status ? status.message : null, code: status ? status.code : null, nolog: 1, nopeers: 1 };
        if ((status != null) && (status.presentedcert != null)) { event.presentedcert = status.presentedcert; }
        return event;
    }

    // Status of a IP-KVM device: { message, code, presentedcert }, null if there is none. The message is the device's error text only
    // for a full site administrator (user, or true), else the text of the code. presentedcert: with 'certchanged', the device certificate.
    obj.getDeviceStatus = function (nodeid, user) {
        const manager = obj.managedDevices[nodeid];
        if ((manager == null) || (manager.status == null) || (typeof manager.status.message != 'string') || (manager.status.message.length == 0)) return null;
        const code = (typeof manager.status.code == 'string') ? manager.status.code : 'error';
        const status = { message: ((user === true) || isIpKvmFullAdmin(user)) ? manager.status.message.substring(0, 200) : require('./ipkvm/driver.js').statusText(code), code: code };
        if ((status.code == 'certchanged') && require('./ipkvm/tls.js').isCertHash(manager.presentedcert)) { status.presentedcert = manager.presentedcert; }
        return status;
    }

    // Viewers of the desktop session of a IP-KVM device for a user (and guest name), to end them (endDesktopMultiplex)
    obj.getDesktopViewers = function (nodeid, userid, guestname) {
        const manager = obj.managedDevices[nodeid];
        if ((manager == null) || (manager.desktop == null)) return [];
        return manager.desktop.viewers.filter(function (v) { return (v.user != null) && (v.user._id == userid) && (v.guestName == guestname); });
    }

    // Store if the IP-KVM device can control the power of the attached computer (kvmpower), the web UI then shows power actions
    function setDeviceKvmPower(manager, kvmpower) {
        const nodeid = manager.nodeid;
        updateIpKvmNode(parent.db, nodeid, function (device) {
            if ((obj.managedDevices[nodeid] !== manager) || (isIpKvmDeviceNode(device) == false)) return null;
            if ((device.kvmpower == 1) == (kvmpower == 1)) return null;
            if (kvmpower == 1) { device.kvmpower = 1; } else { delete device.kvmpower; }
            return { write: true };
        }, function (device, r) {
            if ((r == null) || (r.write !== true) || (r.err != null)) return;
            parent.DispatchEvent(parent.webserver.CreateMeshDispatchTargets(device.meshid, [nodeid]), obj, { etype: 'node', action: 'changenode', nodeid: nodeid, node: parent.webserver.CloneSafeNode(device), domain: device.domain, nolog: 1 });
        });
    }

    // Store the certificate pinned on the first TLS connection (node.kvm.certhash), only when the node has no pin and the same connection settings
    function onDeviceCertPinned(manager, certhash) {
        const nodeid = manager.nodeid;
        updateIpKvmNode(parent.db, nodeid, function (device) {
            if ((obj.managedDevices[nodeid] !== manager) || (isIpKvmDeviceNode(device) == false) || (device.kvm == null) || (typeof device.kvm != 'object')) return null;
            if ((device.kvm.certhash != null) || ipKvmTargetChanged(device.kvm, manager.target)) return null;
            device.kvm.certhash = certhash;
            return { write: true };
        }, function (device, r) {
            if ((r == null) || (r.write !== true) || (r.err != null)) return;
            parent.DispatchEvent(parent.webserver.CreateMeshDispatchTargets(device.meshid, [nodeid]), obj, { etype: 'node', action: 'changenode', nodeid: nodeid, node: parent.webserver.CloneSafeNode(device), domain: device.domain, nolog: 1 });
        });
    }

    // Stop managing a IP KVM device
    function stopManagement(meshid) {
        const manager = obj.managedGroups[meshid];
        if (manager != null) {
            // Remove all managed ports
            for (var i = 0; i < manager.ports.length; i++) {
                const port = manager.ports[i];
                const nodeid = generateIpKvmNodeId(manager.meshid, port.PortId, manager.domainid);
                delete obj.managedPorts[nodeid]; // Remove the managed port
            }

            // Remove the manager
            delete obj.managedGroups[meshid];
            manager.stop();
        }
    }

    // Change the relayid of a managed device if needed
    function changeManagementRelayId(meshid, relayid) {
        const manager = obj.managedGroups[meshid];
        if ((manager != null) && (manager.relayid != null) && (manager.relayid != relayid)) { manager.updateRelayId(relayid); }
        for (var i in obj.managedDevices) {
            const device = obj.managedDevices[i];
            if ((device.meshid == meshid) && (device.relayid != null) && (device.relayid != relayid)) { device.updateRelayId(relayid); }
        }
    }

    // Called when a KVM device changes state
    function onStateChanged(sender, state) {
        /*
        console.log('State: ' + ['Disconnected', 'Connecting', 'Connected'][state]);
        if (state == 2) {
            if (sender.deviceModel) { console.log('DeviceModel:', sender.deviceModel); }
            if (sender.firmwareVersion) { console.log('FirmwareVersion:', sender.firmwareVersion); }
        }
        */

        if (state == 0) {
            // Disconnect all nodes for this device group
            for (var i in sender.ports) {
                const port = sender.ports[i];
                const nodeid = generateIpKvmNodeId(sender.meshid, port.PortId, sender.domainid);
                if (obj.managedPorts[nodeid] != null) {
                    parent.ClearConnectivityState(sender.meshid, nodeid, 1, null, null);
                    delete obj.managedPorts[nodeid];
                }
            }
        }

    }

    // Called when a KVM device changes state
    function onPortsChanged(sender, updatedPorts) {
        for (var i = 0; i < updatedPorts.length; i++) {
            const port = sender.ports[updatedPorts[i]];
            const nodeid = generateIpKvmNodeId(sender.meshid, port.PortId, sender.domainid);
            if ((port.Status == 1) && (port.Class == 'PDU')) {
                //console.log(port.PortNumber + ', ' + port.PortId + ', ' + port.Name + ', ' + port.State);
                if ((obj.managedPorts[nodeid] == null) || (obj.managedPorts[nodeid].name != port.Name)) {
                    parent.db.Get(nodeid, function (err, nodes) {
                        if ((err != null) || (nodes == null)) return;
                        const mesh = parent.webserver.meshes[sender.meshid];
                        if (nodes.length == 0) {
                            // The device does not exist, create it
                            const device = { type: 'node', mtype: 4, _id: nodeid, icon: 4, meshid: sender.meshid, name: port.Name, rname: port.Name, domain: sender.domainid, portid: port.PortId, portnum: port.PortNumber, porttype: 'PDU' };
                            parent.db.Set(device);

                            // Event the new node
                            parent.DispatchEvent(parent.webserver.CreateMeshDispatchTargets(sender.meshid, [nodeid]), obj, { etype: 'node', action: 'addnode', nodeid: nodeid, node: device, msgid: 57, msgArgs: [port.Name, mesh.name], msg: ('Added device ' + port.Name + ' to device group ' + mesh.name), domain: sender.domainid });
                        } else {
                            // The device exists, update it
                            var changed = false;
                            const device = nodes[0];
                            if (device.rname != port.Name) { device.rname = port.Name; changed = true; } // Update the device port name
                            if ((mesh.flags) && (mesh.flags & 2) && (device.name != port.Name)) { device.name = port.Name; changed = true; } // Sync device name to port name
                            if (changed) {
                                // Update the database and event the node change
                                parent.db.Set(device);
                                parent.DispatchEvent(parent.webserver.CreateMeshDispatchTargets(sender.meshid, [nodeid]), obj, { etype: 'node', action: 'changenode', nodeid: nodeid, node: device, domain: sender.domainid, nolog: 1 });
                            }
                        }

                        // Set the connectivity state if needed
                        if (obj.managedPorts[nodeid] == null) {
                            parent.SetConnectivityState(sender.meshid, nodeid, Date.now(), 1, port.State ? 1 : 8, null, null);
                            obj.managedPorts[nodeid] = { name: port.Name, meshid: sender.meshid, portid: port.PortId, portType: port.PortType, portNo: port.PortIndex };
                        }
                    });
                } else {
                    // Update connectivity state
                    parent.SetConnectivityState(sender.meshid, nodeid, Date.now(), 1, port.State ? 1 : 8, null, null);
                }
            } else if ((port.Status == 1) && (port.Class == 'KVM')) {
                //console.log(port.PortNumber + ', ' + port.PortId + ', ' + port.Name + ', ' + port.Type + ', ' + ((port.StatAvailable == 0) ? 'Idle' : 'Connected'));
                if ((obj.managedPorts[nodeid] == null) || (obj.managedPorts[nodeid].name != port.Name)) {
                    parent.db.Get(nodeid, function (err, nodes) {
                        if ((err != null) || (nodes == null)) return;
                        const mesh = parent.webserver.meshes[sender.meshid];
                        if (nodes.length == 0) {
                            // The device does not exist, create it
                            const device = { type: 'node', mtype: 4, _id: nodeid, icon: 1, meshid: sender.meshid, name: port.Name, rname: port.Name, domain: sender.domainid, porttype: port.Type, portid: port.PortId, portnum: port.PortNumber };
                            parent.db.Set(device);

                            // Event the new node
                            parent.DispatchEvent(parent.webserver.CreateMeshDispatchTargets(sender.meshid, [nodeid]), obj, { etype: 'node', action: 'addnode', nodeid: nodeid, node: device, msgid: 57, msgArgs: [port.Name, mesh.name], msg: ('Added device ' + port.Name + ' to device group ' + mesh.name), domain: sender.domainid });
                        } else {
                            // The device exists, update it
                            var changed = false;
                            const device = nodes[0];
                            if (device.rname != port.Name) { device.rname = port.Name; changed = true; } // Update the device port name
                            if ((mesh.flags) && (mesh.flags & 2) && (device.name != port.Name)) { device.name = port.Name; changed = true; } // Sync device name to port name
                            if (changed) {
                                // Update the database and event the node change
                                parent.db.Set(device);
                                parent.DispatchEvent(parent.webserver.CreateMeshDispatchTargets(sender.meshid, [nodeid]), obj, { etype: 'node', action: 'changenode', nodeid: nodeid, node: device, domain: sender.domainid, nolog: 1 });
                            }
                        }

                        // Set the connectivity state if needed
                        if (obj.managedPorts[nodeid] == null) {
                            parent.SetConnectivityState(sender.meshid, nodeid, Date.now(), 1, 1, null, null);
                            obj.managedPorts[nodeid] = { name: port.Name, meshid: sender.meshid, portid: port.PortId, portType: port.PortType, portNo: port.PortIndex };
                        }

                        // Update busy state
                        const portInfo = obj.managedPorts[nodeid];
                        if ((portInfo.sessions != null) != (port.StatAvailable != 0)) {
                            if (port.StatAvailable != 0) { portInfo.sessions = { kvm: { 'busy': 1 } } } else { delete portInfo.sessions; }

                            // Event the new sessions, this will notify everyone that agent sessions have changed
                            var event = { etype: 'node', action: 'devicesessions', nodeid: nodeid, domain: sender.domainid, sessions: portInfo.sessions, nolog: 1 };
                            parent.DispatchEvent(parent.webserver.CreateMeshDispatchTargets(sender.meshid, [nodeid]), obj, event);
                        }
                    });
                } else {
                    // Update busy state
                    const portInfo = obj.managedPorts[nodeid];
                    if ((portInfo.sessions != null) != (port.StatAvailable != 0)) {
                        if (port.StatAvailable != 0) { portInfo.sessions = { kvm: { 'busy': 1 } } } else { delete portInfo.sessions; }

                        // Event the new sessions, this will notify everyone that agent sessions have changed
                        var event = { etype: 'node', action: 'devicesessions', nodeid: nodeid, domain: sender.domainid, sessions: portInfo.sessions, nolog: 1 };
                        parent.DispatchEvent(parent.webserver.CreateMeshDispatchTargets(sender.meshid, [nodeid]), obj, event);
                    }
                }
            } else {
                if (obj.managedPorts[nodeid] != null) {
                    // This port is no longer connected
                    parent.ClearConnectivityState(sender.meshid, nodeid, 1, null, null);
                    const mesh = parent.webserver.meshes[sender.meshid];

                    // If the device group policy is set to auto-remove devices, remove it now
                    if ((mesh != null) && (mesh.flags) && (mesh.flags & 1)) {                       // Auto-remove devices
                        parent.db.Remove(nodeid);                                 // Remove node with that id
                        parent.db.Remove('nt' + nodeid);                          // Remove notes
                        parent.db.Remove('lc' + nodeid);                          // Remove last connect time
                        parent.db.Remove('al' + nodeid);                          // Remove error log last time
                        parent.db.RemoveAllNodeEvents(nodeid);                    // Remove all events for this node
                        parent.db.removeAllPowerEventsForNode(nodeid);            // Remove all power events for this node

                        // Event node deletion
                        parent.parent.DispatchEvent(parent.CreateMeshDispatchTargets(sender.meshid, [nodeid]), obj, { etype: 'node', action: 'removenode', nodeid: nodeid, domain: domain.id, nolog: 1 });
                    }

                    // Remove the managed port
                    delete obj.managedPorts[nodeid];
                }
            }
        }
    }

    // Generate the nodeid from the device group and device identifier
    function generateIpKvmNodeId(meshid, portid, domainid) {
        return 'node/' + domainid + '/' + parent.crypto.createHash('sha384').update(Buffer.from(meshid + '/' + portid)).digest().toString('base64').replace(/\+/g, '@').replace(/\//g, '$');
    }

    // Called by the meshrelay.ashx handlers, takes a remote desktop connection to an IP-KVM device and returns true, else returns false
    obj.handleDesktopRelay = function (webserver, ws, req, domain, user, cookie) {
        const nodeid = ((cookie != null) && (typeof cookie.nid == 'string')) ? cookie.nid : req.query.nodeid;
        var p = req.query.p;
        if (((p == null) || (p === '')) && (cookie != null) && (typeof cookie.p == 'number')) { p = cookie.p; }
        if ((p != 2) || (typeof nodeid != 'string')) return false;
        const manager = obj.managedDevices[nodeid];
        if (manager == null) return false;
        require('./meshipkvmdesktop.js').CreateIpKvmDesktopViewer(webserver, ws, req, domain, user, cookie, manager);
        return true;
    }

    // Parse an incoming HTTP request URL
    function parseIpKvmUrl(domain, url) {
        const q = new URL(url, 'http://localhost');
        const i = q.pathname.indexOf('/ipkvm.ashx/');
        if (i == -1) return null;
        const urlargs = q.pathname.substring(i + 12).split('/');
        if (urlargs[0].length != 64) return null;
        const nodeid = 'node/' + domain.id + '/' + urlargs[0];
        const nid = urlargs[0];
        const kvmport = obj.managedPorts[nodeid];
        if (kvmport == null) return null;
        const kvmmanager = obj.managedGroups[kvmport.meshid];
        if (kvmmanager == null) return null;
        urlargs.shift();
        var relurl = '/' + urlargs.join('/');
        if (relurl.endsWith('/.websocket')) { relurl = relurl.substring(0, relurl.length - 11); }
        return { domain: domain.id, relurl: relurl, preurl: q.path.substring(0, i + 76), nodeid: nodeid, nid: nid, kvmmanager: kvmmanager, kvmport: kvmport };
    }

    // Handle a IP-KVM HTTP get request
    obj.handleIpKvmGet = function (domain, req, res, next) {
        // Parse the URL and get information about this KVM port
        const reqinfo = parseIpKvmUrl(domain, req.url);
        if (reqinfo == null) { next(); return; }

        // Check node rights
        if ((req.session == null) || (req.session.userid == null)) { next(); return; }
        const user = parent.webserver.users[req.session.userid];
        if (user == null) { next(); return; }
        const rights = parent.webserver.GetNodeRights(user, reqinfo.kvmmanager.meshid, reqinfo.nodeid);
        if ((rights & MESHRIGHT_REMOTECONTROL) == 0) { next(); return; }

        // Process the request
        reqinfo.kvmmanager.handleIpKvmGet(domain, reqinfo, req, res, next);
    }

    // Handle a IP-KVM HTTP websocket request
    obj.handleIpKvmWebSocket = function (domain, ws, req) {
        // Parse the URL and get information about this KVM port
        const reqinfo = parseIpKvmUrl(domain, req.url);
        if (reqinfo == null) { try { ws.close(); } catch (ex) { } return; }

        // Check node rights
        if ((req.session == null) || (req.session.userid == null)) { try { ws.close(); } catch (ex) { } return; }
        const user = parent.webserver.users[req.session.userid];
        if (user == null) { try { ws.close(); } catch (ex) { } return; }
        const rights = parent.webserver.GetNodeRights(user, reqinfo.kvmmanager.meshid, reqinfo.nodeid);
        if ((rights & MESHRIGHT_REMOTECONTROL) == 0) { try { ws.close(); } catch (ex) { } return; }

        // Add more logging data to the request information
        reqinfo.clientIp = req.clientIp;
        reqinfo.userid = req.session.userid;
        reqinfo.username = user.name;

        // Process the request
        reqinfo.kvmmanager.handleIpKvmWebSocket(domain, reqinfo, ws, req);
    }

    // Start all IP-KVM devices
    for (var i in deviceMeshes) {
        if (loading == null) { loading = { pending: 0, removed: {} }; }
        loading.pending++;
        parent.db.GetAllTypeNoTypeFieldMeshFiltered(deviceMeshes[i], null, i, 'node', null, 0, 0, null, function (err, docs) {
            if ((err == null) && (docs != null)) {
                for (var j in docs) {
                    // Skip devices removed meanwhile, and devices already started (added or changed meanwhile, with newer settings)
                    if (isIpKvmDeviceNode(docs[j]) && (obj.managedDevices[docs[j]._id] == null) && (loading.removed[docs[j]._id] == null)) { obj.startDevice(docs[j]); }
                }
            }
            if (--loading.pending == 0) { loading = null; }
        });
    }

    return obj;
}



// Create Raritan Dominion KX III Manager
function CreateRaritanKX3Manager(parent, hostname, port, username, password) {
    const https = require('https');
    const obj = {};
    var updateTimer = null;
    var retryTimer = null;

    obj.authCookie = null;
    obj.state = 0; // 0 = Disconnected, 1 = Connecting, 2 = Connected
    obj.ports = [];
    obj.portCount = 0;
    obj.portHash = null;
    obj.deviceCount = 0;
    obj.deviceHash = null;
    obj.started = false;

    // Events
    obj.onStateChanged = null;
    obj.onPortsChanged = null;

    function onCheckServerIdentity(cert) {
        console.log('TODO: Certificate Check');
    }

    obj.start = function () {
        if (obj.started) return;
        obj.started = true;
        if (obj.relayid) {
            obj.router = CreateMiniRouter(parent, obj.relayid, hostname, port);
            obj.router.start(function () { connect(); });
        } else {
            connect();
        }
    }

    obj.stop = function () {
        if (!obj.started) return;
        obj.started = false;
        if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; }
        setState(0);
        if (obj.router) { obj.router.stop(); delete obj.router; }
    }

    // If the relay device has changed, update our router
    obj.updateRelayId = function (relayid) {
        obj.relayid = relayid;
        if (obj.router != null) { obj.router.nodeid = relayid; }
    }

    function setState(newState) {
        if (obj.state == newState) return;
        obj.state = newState;
        if (obj.onStateChanged != null) { obj.onStateChanged(obj, newState); }
        if ((newState == 2) && (updateTimer == null)) { updateTimer = setInterval(obj.update, 10000); }
        if ((newState != 2) && (updateTimer != null)) { clearInterval(updateTimer); updateTimer = null; }
        if ((newState == 0) && (obj.started == true) && (retryTimer == null)) { retryTimer = setTimeout(connect, 20000); }
        if (newState == 0) { obj.ports = []; obj.portCount = 0; obj.deviceCount = 0; }
    }

    function connect() {
        if (obj.state != 0) return;
        setState(1); // 1 = Connecting
        obj.authCookie = null;
        if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; }
        const data = Buffer.from('is_dotnet=0&is_javafree=0&is_standalone_client=0&is_javascript_kvm_client=1&is_javascript_rsc_client=1&login=' + encodeURIComponent(username) + '&password=' + encodeURIComponent(password) + '&action_login=Login');
        const options = {
            hostname: hostname,
            port: port,
            rejectUnauthorized: false,
            checkServerIdentity: onCheckServerIdentity,
            path: '/auth.asp?client=javascript', // ?client=standalone
            method: 'POST',
            headers: {
                'Content-Type': 'text/html; charset=UTF-8',
                'Content-Length': data.length
            }
        }
        const req = https.request(options, function (res) {
            if (obj.state == 0) return;
            if ((res.statusCode != 302) || (res.headers['set-cookie'] == null) || (res.headers['location'] == null)) { setState(0); return; }
            for (var i in res.headers['set-cookie']) { if (res.headers['set-cookie'][i].startsWith('pp_session_id=')) { obj.authCookie = res.headers['set-cookie'][i].substring(14).split(';')[0]; } }
            if (obj.authCookie == null) { setState(0); return; }
            res.on('data', function (d) { })
            fetchInitialInformation();
        })
        req.on('error', function (error) { setState(0); });
        req.on('timeout', function () { setState(0); });
        req.write(data);
        req.end();
    }

    function checkCookie() {
        if (obj.state != 2) return;
        const options = {
            hostname: hostname,
            port: port,
            rejectUnauthorized: false,
            checkServerIdentity: onCheckServerIdentity,
            path: '/cookiecheck.asp',
            method: 'GET',
            headers: {
                'Content-Type': 'text/html; charset=UTF-8',
                'Cookie': 'pp_session_id=' + obj.authCookie
            }
        }
        const req = https.request(options, function (res) {
            if (obj.state == 0) return;
            if (res.statusCode != 302) { setState(0); return; }
            if (res.headers['set-cookie'] != null) { for (var i in res.headers['set-cookie']) { if (res.headers['set-cookie'][i].startsWith('pp_session_id=')) { obj.authCookie = res.headers['set-cookie'][i].substring(14).split(';')[0]; } } }
            res.on('data', function (d) { })
        });
        req.on('error', function (error) { setState(0); });
        req.on('timeout', function () { setState(0); });
        req.end();
    }

    function fetchInitialInformation() {
        obj.fetch('/webs_cron.asp?_portsstatushash=&_devicesstatushash=&webs_job=sidebarupdates', null, null, function (server, tag, data) {
            data = data.toString();
            const parsed = parseJsScript(data);
            for (var i in parsed['updateSidebarPanel']) {
                if (parsed['updateSidebarPanel'][i][0] == "cron_device") {
                    obj.firmwareVersion = getSubString(parsed['updateSidebarPanel'][i][1], "Firmware:  ", "<");
                    obj.deviceModel = getSubString(parsed['updateSidebarPanel'][i][1], "<div class=\"device-model\">", "<");
                }
            }
            obj.fetch('/sidebar.asp', null, null, function (server, tag, data) {
                data = data.toString();
                var dataBlock = getSubString(data, "updateKVMLinkHintOnContainer();", "devices.resetDevicesNew(1);");
                if (dataBlock == null) { setState(0); return; }
                const parsed = parseJsScript(dataBlock);
                obj.portCount = parseInt(parsed['updatePortStatus'][0][0]) - 2;
                obj.portHash = parsed['updatePortStatus'][0][1];
                obj.deviceCount = parseInt(parsed['updateDeviceStatus'][0][0]);
                obj.deviceHash = parsed['updateDeviceStatus'][0][1];
                var updatedPorts = [];
                for (var i = 0; i < parsed['addPortNew'].length; i++) {
                    const portInfo = parsePortInfo(parsed['addPortNew'][i]);
                    obj.ports[portInfo.hIndex] = portInfo;
                    updatedPorts.push(portInfo.hIndex);
                }
                setState(2);
                if (obj.onPortsChanged != null) { obj.onPortsChanged(obj, updatedPorts); }
            });
        });
    }

    obj.update = function () {
        obj.fetch('/webs_cron.asp?_portsstatushash=' + obj.portHash + '&_devicesstatushash=' + obj.deviceHash, null, null, function (server, tag, data) {
            data = data.toString();
            const parsed = parseJsScript(data);
            if (parsed['updatePortStatus']) {
                obj.portCount = parseInt(parsed['updatePortStatus'][0][0]) - 2;
                obj.portHash = parsed['updatePortStatus'][0][1];
            }
            if (parsed['updateDeviceStatus']) {
                obj.deviceCount = parseInt(parsed['updateDeviceStatus'][0][0]);
                obj.deviceHash = parsed['updateDeviceStatus'][0][1];
            }
            if (parsed['updatePort']) {
                var updatedPorts = [];
                for (var i = 0; i < parsed['updatePort'].length; i++) {
                    const portInfo = parsePortInfo(parsed['updatePort'][i]);
                    obj.ports[portInfo.hIndex] = portInfo;
                    updatedPorts.push(portInfo.hIndex);
                }
                if ((updatedPorts.length > 0) && (obj.onPortsChanged != null)) { obj.onPortsChanged(obj, updatedPorts); }
            }
        });
    }

    function parsePortInfo(args) {
        var out = {};
        for (var i = 0; i < args.length; i++) {
            var parsed = parseJsScript(args[i]);
            var v = parsed.J[0][1], vv = parseInt(v);
            out[parsed.J[0][0]] = (v == vv) ? vv : v;
        }
        return out;
    }

    function getSubString(str, start, end) {
        var i = str.indexOf(start);
        if (i < 0) return null;
        str = str.substring(i + start.length);
        i = str.indexOf(end);
        if (i >= 0) { str = str.substring(0, i); }
        return str;
    }

    // Parse JavaScript code calls
    function parseJsScript(str) {
        const out = {};
        var functionName = '';
        var args = [];
        var arg = null;
        var stack = [];
        for (var i = 0; i < str.length; i++) {
            if (stack.length == 0) {
                if (str[i] != '(') {
                    if (isAlphaNumeric(str[i])) { functionName += str[i]; } else { functionName = ''; }
                } else {
                    stack.push(')');
                }
            } else {
                if (str[i] == stack[stack.length - 1]) {
                    if (stack.length > 1) { if (arg == null) { arg = str[i]; } else { arg += str[i]; } }
                    if (stack.length == 2) {
                        if (arg != null) { args.push(trimQuotes(arg)); }
                        arg = null;
                    } else if (stack.length == 1) {
                        if (arg != null) { args.push(trimQuotes(arg)); arg = null; }
                        if (args.length > 0) {
                            if (out[functionName] == null) {
                                out[functionName] = [args];
                            } else {
                                out[functionName].push(args);
                            }
                        }
                        args = [];
                    }
                    stack.pop();
                } else if ((str[i] == '\'') || (str[i] == '"') || (str[i] == '(')) {
                    if (str[i] == '(') { stack.push(')'); } else { stack.push(str[i]); }
                    if (stack.length > 0) {
                        if (arg == null) { arg = str[i]; } else { arg += str[i]; }
                    }
                } else {
                    if ((stack.length == 1) && (str[i] == ',')) {
                        if (arg != null) { args.push(trimQuotes(arg)); arg = null; }
                    } else {
                        if (stack.length > 0) { if (arg == null) { arg = str[i]; } else { arg += str[i]; } }
                    }
                }
            }
        }
        return out;
    }

    function trimQuotes(str) {
        if ((str == null) || (str.length < 2)) return str;
        str = str.trim();
        if ((str[0] == '\'') && (str[str.length - 1] == '\'')) { return str.substring(1, str.length - 1); }
        if ((str[0] == '"') && (str[str.length - 1] == '"')) { return str.substring(1, str.length - 1); }
        return str;
    }

    function isAlphaNumeric(char) {
        return ((char >= 'A') && (char <= 'Z')) || ((char >= 'a') && (char <= 'z')) || ((char >= '0') && (char <= '9'));
    }

    obj.fetch = function (url, postdata, tag, func) {
        if (obj.state == 0) return;

        var data = [];
        const options = {
            hostname: obj.router ? 'localhost' : hostname,
            port: obj.router ? obj.router.tcpServerPort : port,
            rejectUnauthorized: false,
            checkServerIdentity: onCheckServerIdentity,
            path: url,
            method: (postdata != null) ? 'POST' : 'GET',
            headers: {
                'Content-Type': 'text/html; charset=UTF-8',
                'Cookie': 'pp_session_id=' + obj.authCookie
            }
        }
        const req = https.request(options, function (res) {
            if (obj.state == 0) return;
            if (res.statusCode != 200) { setState(0); return; }
            if (res.headers['set-cookie'] != null) { for (var i in res.headers['set-cookie']) { if (res.headers['set-cookie'][i].startsWith('pp_session_id=')) { obj.authCookie = res.headers['set-cookie'][i].substring(14).split(';')[0]; } } }
            res.on('data', function (d) { data.push(d); });
            res.on('end', function () {
                // This line is used for debugging only, used to swap a file.
                //if (url.endsWith('js_kvm_client.1604062083669.min.js')) { data = [ parent.parent.fs.readFileSync('c:\\tmp\\js_kvm_client.1604062083669.min.js') ] ; }
                func(obj, tag, Buffer.concat(data), res);
            });
        });
        req.on('error', function (error) { setState(0); });
        req.on('timeout', function () { setState(0); });
        req.end();
    }

    // Handle a IP-KVM HTTP get request
    obj.handleIpKvmGet = function (domain, reqinfo, req, res, next) {
        if (reqinfo.relurl == '/') { res.redirect(reqinfo.preurl + '/jsclient/Client.asp'); return; }

        // Example: /jsclient/Client.asp#portId=P_000d5d20f64c_1
        obj.fetch(reqinfo.relurl, null, [res, reqinfo], function (server, args, data, rres) {
            const resx = args[0], xreqinfo = args[1];
            if (rres.headers['content-type']) { resx.set('content-type', rres.headers['content-type']); }
            if (xreqinfo.relurl.startsWith('/js/js_kvm_client.')) {
                data = data.toString();
                // Since our cookies can't be read from the html page for security, we embed a dummy cookie into the page.
                data = data.replace('module$js$helper$Extensions.Utils.getCookieValue("pp_session_id")', '"DUMMCOOKIEY"');
                // Add the connection information directly into the file.
                data = data.replace('\'use strict\';', '\'use strict\';sessionStorage.setItem("portPermission","CCC");sessionStorage.setItem("appId","1638838693725_3965868704642470");sessionStorage.setItem("portId","' + xreqinfo.kvmport.portid + '");sessionStorage.setItem("channelName","' + xreqinfo.kvmport.name + '");sessionStorage.setItem("portType","' + xreqinfo.kvmport.portType + '");sessionStorage.setItem("portNo","' + xreqinfo.kvmport.portNo + '");');
                // Replace the WebSocket code in one of the files to make it work with our server.
                data = data.replace('b=new WebSocket(e+"//"+c+"/"+g);', 'b=new WebSocket(e+"//"+c+"/ipkvm.ashx/' + xreqinfo.nid + '/"+g);');
            }
            resx.end(data);
        });
    }

    function logConnection(wsClient) {
        const kvmport = wsClient.kvmport
        const reqinfo = wsClient.reqinfo;
        var event = { etype: 'relay', action: 'relaylog', domain: reqinfo.domain, userid: reqinfo.userid, username: reqinfo.username, msgid: 15, msgArgs: [kvmport.portid, reqinfo.clientIp, kvmport.portNo], msg: 'Started desktop session' + ' \"' + kvmport.portid + '\" from ' + reqinfo.clientIp + ' to ' + kvmport.portNo, protocol: 2, nodeid: reqinfo.nodeid };
        parent.parent.DispatchEvent(['*', reqinfo.userid, reqinfo.nodeid, kvmport.meshid], obj, event);
    }

    function logDisconnection(wsClient) {
        const kvmport = wsClient.kvmport
        const reqinfo = wsClient.reqinfo;
        var event = { etype: 'relay', action: 'relaylog', domain: reqinfo.domain, userid: reqinfo.userid, username: reqinfo.username, msgid: 11, msgArgs: [kvmport.portid, reqinfo.clientIp, kvmport.portNo, Math.floor((Date.now() - kvmport.connectionStart) / 1000)], msg: 'Ended desktop session' + ' \"' + kvmport.portid + '\" from ' + reqinfo.clientIp + ' to ' + kvmport.portNo + ', ' + Math.floor((Date.now() - kvmport.connectionStart) / 1000) + ' second(s)', protocol: 2, nodeid: reqinfo.nodeid, bytesin: kvmport.bytesIn, bytesout: kvmport.bytesOut };
        parent.parent.DispatchEvent(['*', reqinfo.userid, reqinfo.nodeid, kvmport.meshid], obj, event);

        delete kvmport.bytesIn;
        delete kvmport.bytesOut;
        delete kvmport.connectionStart;
        delete wsClient.reqinfo;
    }

    // Handle a IP-KVM HTTP websocket request
    obj.handleIpKvmWebSocket = function (domain, reqinfo, ws, req) {
        ws._socket.pause();
        //console.log('handleIpKvmWebSocket', reqinfo.preurl);

        if (reqinfo.kvmport.wsClient != null) {
            // Relay already open
            //console.log('IPKVM Relay already present');
            try { ws.close(); } catch (ex) { }
        } else {
            // Setup a websocket-to-websocket relay
            try {
                const options = {
                    rejectUnauthorized: false,
                    servername: 'raritan', // We set this to remove the IP address warning from NodeJS.
                    headers: { Cookie: 'pp_session_id=' + obj.authCookie + '; view_length=32' }
                };
                parent.parent.debug('relay', 'IPKVM: Relay connecting to: wss://' + hostname + ':' + port + '/rfb');
                const WebSocket = require('ws');
                reqinfo.kvmport.wsClient = new WebSocket('wss://' + hostname + ':' + port + '/rfb', options);
                reqinfo.kvmport.wsClient.wsBrowser = ws;
                ws.wsClient = reqinfo.kvmport.wsClient;
                reqinfo.kvmport.wsClient.kvmport = reqinfo.kvmport;
                reqinfo.kvmport.wsClient.reqinfo = reqinfo;
                reqinfo.kvmport.connectionStart = Date.now();
                reqinfo.kvmport.bytesIn = 0;
                reqinfo.kvmport.bytesOut = 0;
                logConnection(reqinfo.kvmport.wsClient);

                reqinfo.kvmport.wsClient.on('open', function () {
                    parent.parent.debug('relay', 'IPKVM: Relay websocket open');
                    this.wsBrowser.on('message', function (data) {
                        //console.log('KVM browser data', data.toString('hex'), data.toString('utf8'));

                        // Replace the authentication command that used the dummy cookie with a command that has the correct hash
                        if ((this.xAuthNonce != null) && (this.xAuthNonce != 1) && (data.length == 67) && (data[0] == 0x21) && (data[1] == 0x41)) {
                            const hash = Buffer.from(require('crypto').createHash('sha256').update(this.xAuthNonce + obj.authCookie).digest().toString('hex'));
                            data = Buffer.alloc(67);
                            data[0] = 0x21; // Auth Command
                            data[1] = 0x41; // Length
                            hash.copy(data, 2); // Hash
                            this.xAuthNonce = 1;
                        }

                        // Check the port name
                        if ((data[0] == 0x89) && (data.length > 4)) {
                            const portNameLen = (data[2] << 8) + data[3];
                            if (data.length == (4 + portNameLen)) {
                                const portName = data.slice(4).toString('utf8');
                                if (reqinfo.kvmport.portid != portName) {
                                    // The browser required an unexpected port for remote control, disconnect not.
                                    try { this._socket.close(); } catch (ex) { }
                                    return;
                                }
                            }
                        }

                        try { this.wsClient.kvmport.bytesOut += data.length; } catch (ex) { }
                        this._socket.pause();
                        try { this.wsClient.send(data); } catch (ex) { }
                        this._socket.resume();
                    });
                    this.wsBrowser.on('close', function () {
                        parent.parent.debug('relay', 'IPKVM: Relay browser websocket closed');

                        // Clean up
                        if (this.wsClient) {
                            logDisconnection(this.wsClient);
                            try { this.wsClient.close(); } catch (ex) { }
                            try {
                                if (this.wsClient.kvmport) {
                                    delete this.wsClient.kvmport.wsClient;
                                    delete this.wsClient.kvmport;
                                }
                                delete this.wsClient.wsBrowser;
                                delete this.wsClient;
                            } catch (ex) { console.log(ex); }
                        }
                    });
                    this.wsBrowser.on('error', function (err) {
                        parent.parent.debug('relay', 'IPKVM: Relay browser websocket error: ' + err);
                    });
                    this.wsBrowser._socket.resume();
                });
                reqinfo.kvmport.wsClient.on('message', function (data) { // Make sure to handle flow control.
                    //console.log('KVM switch data', data, data.length, data.toString('hex'));

                    // If the data start with 0x21 and 0x41 followed by {SHA256}, store the authenticate nonce
                    if ((this.wsBrowser.xAuthNonce == null) && (data.length == 67) && (data[0] == 0x21) && (data[1] == 0x41) && (data[2] == 0x7b) && (data[3] == 0x53) && (data[4] == 0x48)) {
                        this.wsBrowser.xAuthNonce = data.slice(2).toString().substring(0, 64);
                    }

                    try { this.wsBrowser.wsClient.kvmport.bytesIn += data.length; } catch (ex) { }
                    this._socket.pause();
                    try { this.wsBrowser.send(data); } catch (ex) { }
                    this._socket.resume();
                });
                reqinfo.kvmport.wsClient.on('close', function () {
                    parent.parent.debug('relay', 'IPKVM: Relay websocket closed');

                    // Clean up
                    try {
                        if (this.wsBrowser) {
                            logDisconnection(this.wsBrowser.wsClient);
                            try { this.wsBrowser.close(); } catch (ex) { }
                            delete this.wsBrowser.wsClient; delete this.wsBrowser;
                        }
                        if (this.kvmport) { delete this.kvmport.wsClient; delete this.kvmport; }
                    } catch (ex) { console.log(ex); }
                });
                reqinfo.kvmport.wsClient.on('error', function (err) {
                    parent.parent.debug('relay', 'IPKVM: Relay websocket error: ' + err);

                });
            } catch (ex) { console.log(ex); }
        }
    }

    return obj;
}




// Create WebPowerSwitch Manager
function CreateWebPowerSwitch(parent, hostname, port, username, password) {
    port = 80;
    const https = require('http');
    const crypto = require('crypto');
    const obj = {};
    var updateTimer = null;
    var retryTimer = null;
    var challenge = null;
    var challengeRetry = 0;
    var nonceCounter = 1;

    obj.state = 0; // 0 = Disconnected, 1 = Connecting, 2 = Connected
    obj.ports = [];
    obj.portCount = 0;
    obj.started = false;

    obj.onStateChanged = null;
    obj.onPortsChanged = null;

    function onCheckServerIdentity(cert) {
        console.log('TODO: Certificate Check');
    }

    obj.start = function () {
        if (obj.started) return;
        obj.started = true;
        if (obj.state == 0) {
            if (obj.relayid) {
                obj.router = CreateMiniRouter(parent, obj.relayid, hostname, port);
                obj.router.start(function () { connect(); });
            } else {
                connect();
            }
        }
    }

    obj.stop = function () {
        if (!obj.started) return;
        obj.started = false;
        if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; }
        setState(0);
        obj.ports = [];
        if (obj.router) { obj.router.stop(); delete obj.router; }
    }

    // If the relay device has changed, update our router
    obj.updateRelayId = function (relayid) {
        obj.relayid = relayid;
        if (obj.router != null) { obj.router.nodeid = relayid; }
    }

    function setState(newState) {
        if (obj.state == newState) return;
        obj.state = newState;
        if (obj.onStateChanged != null) { obj.onStateChanged(obj, newState); }
        if ((newState == 2) && (updateTimer == null)) { updateTimer = setInterval(obj.update, 10000); }
        if ((newState != 2) && (updateTimer != null)) { clearInterval(updateTimer); updateTimer = null; }
        if ((newState == 0) && (obj.started == true) && (retryTimer == null)) { retryTimer = setTimeout(connect, 20000); }
        if (newState == 0) { obj.ports = []; obj.portCount = 0; }
    }

    function connect() {
        if (obj.state != 0) return;
        if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; }
        setState(1); // 1 = Connecting
        obj.update();
    }

    obj.update = function () {
        obj.fetch('/restapi/relay/outlets/all;/=name,physical_state/', 'GET', null, null, function (sender, tag, rdata, res) {
            if (res.statusCode == 207) {
                var rdata2 = null;
                if (rdata != null) { try { rdata2 = JSON.parse(rdata); } catch (ex) { } }
                if (Array.isArray(rdata2)) {
                    obj.portCount = (rdata2.length / 2);
                    setState(2); // 2 = Connected
                    const updatedPorts = [];
                    for (var i = 0; i < (rdata2.length / 2); i++) {
                        const portname = rdata2[i * 2];
                        const portstate = rdata2[(i * 2) + 1];
                        var portchanged = false;
                        if (obj.ports[i] == null) {
                            // Add the port
                            obj.ports[i] = { PortNumber: i + 1, PortId: 'p' + i, Name: portname, Status: 1, State: portstate, Class: 'PDU' };
                            portchanged = true;
                        } else {
                            // Update the port
                            const port = obj.ports[i];
                            if (port.Name != portname) { port.Name = portname; portchanged = true; }
                            if (port.State != portstate) { port.State = portstate; portchanged = true; }
                        }
                        if (portchanged) { updatedPorts.push(i); }
                    }
                    if ((updatedPorts.length > 0) && (obj.onPortsChanged != null)) { obj.onPortsChanged(obj, updatedPorts); }
                } else {
                    setState(0); // 0 = Disconnected
                }
            } else {
                setState(0); // 0 = Disconnected
            }
        });
    }

    obj.powerOperation = function (event) {
        if (typeof event.portnum != 'number') return;
        if (event.action == 'turnon') { setPowerState(event.portnum - 1, true); }
        else if (event.action == 'turnoff') { setPowerState(event.portnum - 1, false); }
    }

    function setPowerState(port, state, func) {
        obj.fetch('/restapi/relay/outlets/' + port + '/state/', 'PUT', 'value=' + state, null, function (sender, tag, rdata, res) {
            if (res.statusCode == 204) { obj.update(); }
        });
    }

    obj.fetch = function (url, method, data, tag, func) {
        if (obj.state == 0) return;
        if (typeof data == 'string') { data = Buffer.from(data); }

        var rdata = [];
        const options = {
            hostname: obj.router ? 'localhost' : hostname,
            port: obj.router ? obj.router.tcpServerPort : port,
            rejectUnauthorized: false,
            checkServerIdentity: onCheckServerIdentity,
            path: url,
            method: method,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'accept': 'application/json',
                'X-CSRF': 'x'
            }
        }

        if (data != null) { options.headers['Content-Length'] = data.length; }

        if (challenge != null) {
            const buf = Buffer.alloc(10);
            challenge.cnonce = crypto.randomFillSync(buf).toString('hex');
            challenge.nc = nonceCounter++;
            const ha1 = crypto.createHash('md5');
            ha1.update([username, challenge.realm, password].join(':'));
            var xha1 = ha1.digest('hex')
            const ha2 = crypto.createHash('md5');
            ha2.update([options.method, options.path].join(':'));
            var xha2 = ha2.digest('hex');
            const response = crypto.createHash('md5');
            response.update([xha1, challenge.nonce, challenge.nc, challenge.cnonce, challenge.qop, xha2].join(':'));
            var requestParams = {
                "username": username,
                "realm": challenge.realm,
                "nonce": challenge.nonce,
                "uri": options.path,
                "response": response.digest('hex'),
                "cnonce": challenge.cnonce,
                "opaque": challenge.opaque
            };
            options.headers = options.headers || {};
            options.headers.Authorization = renderDigest(requestParams) + ', algorithm=MD5, nc=' + challenge.nc + ', qop=' + challenge.qop;
        }

        const req = https.request(options, function (res) {
            if (obj.state == 0) return;
            //console.log('res.statusCode', res.statusCode);
            //if (res.statusCode != 200) { console.log(res.statusCode, res.headers, Buffer.concat(data).toString()); setState(0); return; }
            challengeRetry = 0;
            res.on('data', function (d) { rdata.push(d); });
            res.on('end', function () {
                if (res.statusCode == 401) {
                    challengeRetry++;
                    if (challengeRetry > 4) { setState(0); return; }
                    challenge = parseChallenge(res.headers['www-authenticate']);
                    obj.fetch(url, method, data, tag, func);
                    return;
                } else {
                    // This line is used for debugging only, used to swap a file.
                    func(obj, tag, Buffer.concat(rdata), res);
                }
            });
        });
        req.on('error', function (error) { setState(0); });
        req.on('timeout', function () { setState(0); });
        if (data) { req.write(data); }
        req.end();
    }

    function parseChallenge(header) {
        header = header.replace('qop="auth,auth-int"', 'qop="auth"'); // We don't support auth-int yet, easiest way to get rid of it.
        const prefix = 'Digest ';
        const challenge = header.substr(header.indexOf(prefix) + prefix.length);
        const parts = challenge.split(',');
        const length = parts.length;
        const params = {};
        for (var i = 0; i < length; i++) {
            var part = parts[i].match(/^\s*?([a-zA-Z0-0]+)="(.*)"\s*?$/);
            if (part && part.length > 2) { params[part[1]] = part[2]; }
        }
        return params;
    }

    function renderDigest(params) {
        const parts = [];
        for (var i in params) { parts.push(i + '="' + params[i] + '"'); }
        return 'Digest ' + parts.join(', ');
    }

    return obj;
}


// IP-KVM devices group (group model 3)
function isIpKvmDevicesGroup(mesh) { return (mesh != null) && (mesh.mtype == 4) && (mesh.kvm != null) && (mesh.kvm.model == KVM_MODEL_DEVICES); }

// IP-KVM device with its own connection settings, the server is its desktop peer
function isIpKvmDeviceNode(node) { return (node != null) && (node.mtype == 4) && (node.kvmdesk == 1); }

// Driver power action of a web UI power actiontype for IP-KVM devices, null when not supported
function getIpKvmPowerAction(actiontype) { return Object.prototype.hasOwnProperty.call(IPKVM_POWER_ACTIONS, actiontype) ? IPKVM_POWER_ACTIONS[actiontype] : null; }

// JetKVM WebRTC media is UDP, it can't be reached thru the relay agent of the device group (TCP only)
function getIpKvmRelayError(kvmType, mesh) { return ((kvmType == 'jetkvm') && (mesh != null) && (mesh.relayid != null)) ? "JetKVM can't be reached thru a relay agent" : null; }

// Parse a IP-KVM device address "host" or "host:port", returns { host, port } (port null when not given) or null when not valid
function parseIpKvmHost(value) {
    if ((typeof value != 'string') || (value.length < 1) || (value.length > 259)) return null;
    var host = value, port = null;
    const m = /^(.*):([0-9]{1,5})$/.exec(value);
    if (m != null) { host = m[1]; port = parseInt(m[2]); if ((port < 1) || (port > 65535)) return null; }
    if ((host.length > 253) || (/^[a-zA-Z0-9_]([a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?(\.[a-zA-Z0-9_]([a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?)*\.?$/.test(host) == false)) return null;
    return { host: host, port: port };
}

// The device a IP-KVM connection goes to changed (host and port, type or plain HTTP), it has another certificate
function ipKvmTargetChanged(a, b) { return (String(a.host).toLowerCase() != String(b.host).toLowerCase()) || (a.type != b.type) || ((a.http == 1) != (b.http == 1)); }

// Same IP-KVM connection settings
function ipKvmSettingsEqual(a, b) {
    return (a.type === b.type) && (a.host === b.host) && ((a.user || '') === (b.user || '')) && ((a.http == 1) == (b.http == 1)) && ((a.pass || '') === (b.pass || '')) && ((a.certhash || null) === (b.certhash || null));
}

// Writes to IP-KVM device nodes are serialized per node and read the node right before writing it, so they don't overwrite each other.
// apply(node) gets the current node (null if removed) and returns a result, the node is written when result.write is true.
// done(node, result) is called after the write, result.err is set when the database failed or did not answer in time.
const IPKVM_NODE_UPDATE_TIMEOUT = 30000;
const ipKvmNodeUpdates = {}; // nodeid --> [ queued updates ]
const ipKvmRemovedNodes = {}; // nodeid --> 1, device removed while updates are queued, they write nothing
function updateIpKvmNode(db, nodeid, apply, done) {
    const run = function () {
        var finished = false, timer = null;
        const finish = function (node, result) {
            if (finished) return;
            finished = true;
            clearTimeout(timer);
            if (done != null) { try { done(node, result); } catch (ex) { } }
            const queue = ipKvmNodeUpdates[nodeid];
            if (queue.length == 0) { delete ipKvmNodeUpdates[nodeid]; delete ipKvmRemovedNodes[nodeid]; } else { queue.shift()(); }
        };
        timer = setTimeout(function () { finish(null, { err: 'Database timeout' }); }, IPKVM_NODE_UPDATE_TIMEOUT);
        try {
            db.Get(nodeid, function (err, nodes) {
                if (finished) return;
                const node = ((err == null) && (nodes != null) && (nodes.length == 1) && (ipKvmRemovedNodes[nodeid] == null)) ? nodes[0] : null;
                var result = null;
                try { result = apply(node); } catch (ex) { result = { err: 'Validation exception: ' + ex }; }
                if ((node != null) && (result != null) && (result.write === true)) {
                    db.Set(node, function (err) { if (err != null) { result.err = 'Database error'; } finish(node, result); });
                } else { finish(node, result); }
            });
        } catch (ex) { finish(null, { err: 'Database error' }); }
    };
    if (ipKvmNodeUpdates[nodeid] == null) { ipKvmNodeUpdates[nodeid] = []; run(); } else { ipKvmNodeUpdates[nodeid].push(run); }
}

// A IP-KVM device is removed: its queued node updates write nothing, so a late write can't bring the node back
function removeIpKvmNodeUpdates(nodeid) { if (ipKvmNodeUpdates[nodeid] != null) { ipKvmRemovedNodes[nodeid] = 1; } }

// Change the connection settings of a IP-KVM device (changeipkvmdevice), only node.kvm changes and kvmpower is removed when the target changed.
// getDevice(node) returns the running device manager, nothing is written without one. func(err, { changed, node, old, targetChanged })
function changeIpKvmDevice(db, nodeid, mesh, command, getDevice, func) {
    updateIpKvmNode(db, nodeid, function (node) {
        if ((isIpKvmDeviceNode(node) == false) || (mesh == null) || (node.meshid != mesh._id) || (node.kvm == null) || (typeof node.kvm != 'object')) return { err: 'Not an IP-KVM device' };
        const device = getDevice(node);
        if (device == null) return { err: 'Not an IP-KVM device' };
        const settings = parseIpKvmDeviceSettings(command, node.kvm);
        if (settings.err != null) return { err: settings.err };
        if (getIpKvmRelayError(settings.kvm.type, mesh) != null) return { err: getIpKvmRelayError(settings.kvm.type, mesh) };
        if (ipKvmSettingsEqual(node.kvm, settings.kvm)) return { changed: false };
        const old = node.kvm, targetChanged = ipKvmTargetChanged(old, settings.kvm);
        // First pin of the running manager, its own write is still queued: keep it while the device stays the same
        if ((targetChanged == false) && (old.certhash == null) && (device.target != null) && (ipKvmTargetChanged(device.target, settings.kvm) == false) && require('./ipkvm/tls.js').isCertHash(device.certhash)) { settings.kvm.certhash = device.certhash; }
        node.kvm = settings.kvm;
        if (targetChanged) { delete node.kvmpower; }
        return { write: true, changed: true, old: old, targetChanged: targetChanged };
    }, function (node, r) {
        if ((r == null) || (r.err != null)) { func((r != null) ? r.err : 'Not an IP-KVM device'); return; }
        r.node = node;
        func(null, r);
    });
}

// Forget the pinned certificate of a IP-KVM device (ipkvmforgetcert), the next connection pins the certificate it gets. func(err, { node, hadPin })
function forgetIpKvmDeviceCert(db, nodeid, mesh, getDevice, func) {
    updateIpKvmNode(db, nodeid, function (node) {
        if ((isIpKvmDeviceNode(node) == false) || (mesh == null) || (node.meshid != mesh._id) || (node.kvm == null) || (typeof node.kvm != 'object')) return { err: 'Not an IP-KVM device' };
        if (getDevice(node) == null) return { err: 'Not an IP-KVM device' };
        const hadPin = (node.kvm.certhash != null);
        delete node.kvm.certhash;
        return { write: hadPin, hadPin: hadPin };
    }, function (node, r) {
        if ((r == null) || (r.err != null)) { func((r != null) ? r.err : 'Not an IP-KVM device'); return; }
        func(null, { node: node, hadPin: r.hadPin });
    });
}

// Check the connection settings of a IP-KVM device sent by a user, returns { kvm } or { err }. old is the current node.kvm when
// changing a device: an empty password keeps the current one unless kvmclearpass is set, the certificate pin is kept for the same target.
function parseIpKvmDeviceSettings(command, old) {
    const noControl = /^[^\x00-\x1F\x7F]*$/;
    if ((command.kvmtype !== 'kvmd') && (command.kvmtype !== 'jetkvm')) return { err: 'Invalid KVM type' };
    if (parseIpKvmHost(command.kvmhost) == null) return { err: 'Invalid KVM host' };
    if ((command.kvmpass != null) && ((typeof command.kvmpass != 'string') || (command.kvmpass.length > 128) || (noControl.test(command.kvmpass) == false))) return { err: 'Invalid KVM password' };
    if ((command.kvmhttp != null) && (typeof command.kvmhttp != 'boolean')) return { err: 'Invalid KVM HTTP setting' };
    if ((command.kvmclearpass != null) && (typeof command.kvmclearpass != 'boolean')) return { err: 'Invalid KVM password' };
    const kvm = { type: command.kvmtype, host: command.kvmhost };
    if (command.kvmtype == 'kvmd') {
        if ((typeof command.kvmuser != 'string') || (command.kvmuser.length < 1) || (command.kvmuser.length > 128) || (noControl.test(command.kvmuser) == false)) return { err: 'Invalid KVM username' };
        kvm.user = command.kvmuser;
    } else if (command.kvmhttp === true) {
        kvm.http = 1; // JetKVM with plain HTTP, the password is sent unencrypted
    }
    if ((typeof command.kvmpass == 'string') && (command.kvmpass.length > 0)) { kvm.pass = command.kvmpass; }
    else if (command.kvmclearpass === true) { kvm.pass = ''; }
    else { kvm.pass = ((old != null) && (typeof old.pass == 'string')) ? old.pass : ''; }
    if ((kvm.type == 'kvmd') && (kvm.pass.length == 0)) return { err: 'Invalid KVM password' };
    if ((old != null) && (old.certhash != null) && (ipKvmTargetChanged(old, kvm) == false)) { kvm.certhash = old.certhash; } // A malformed pin is kept too, it refuses connections until it is forgotten
    return { kvm: kvm };
}


// Create a manager for a IP-KVM device with its own connection settings (node.kvm), kvm.type is 'kvmd' or 'jetkvm'.
// kvmd stays connected for status, input and power, video runs only while needed. JetKVM allows a single WebRTC session, so it is only
// open while there are viewers or for a power action, the node status comes from an HTTP probe. Device certificates are pinned on first use.
function CreateIpKvmDriverManager(parent, node, mesh) {
    const obj = {};
    const kvm = node.kvm;
    const isJet = (kvm.type == 'jetkvm');
    const ipKvmDriver = require('./ipkvm/driver.js');
    const ipKvmTls = require('./ipkvm/tls.js');
    const jetkvm = isJet ? require('./ipkvm/jetkvm.js') : null;
    const kvmd = isJet ? null : require('./ipkvm/kvmd.js');
    const useHttps = (isJet == false) || (kvm.http != 1);
    const addr = parseIpKvmHost(kvm.host);
    const hostname = (addr != null) ? addr.host : null;
    const port = ((addr != null) && (addr.port != null)) ? addr.port : (useHttps ? 443 : 80);
    const configError = (addr == null) ? 'Invalid host' : getIpKvmRelayError(kvm.type, mesh);
    const certAgent = useHttps ? ipKvmTls.CreatePinnedAgent(kvm.certhash, function (certhash) {
        obj.certhash = certhash;
        parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': device certificate pinned, ' + certhash);
        if (obj.onCertPinned != null) { obj.onCertPinned(obj, certhash); }
    }, function (presented) {
        if (obj.presentedcert === presented) return;
        obj.presentedcert = presented;
        if ((obj.status.code == 'certchanged') && (obj.onMessageChanged != null)) { obj.onMessageChanged(obj); } // Already refused, with another certificate
    }) : null;
    var retryTimer = null;
    var probeTimer = null;
    var probeOk = false;
    var probeMessage = null;        // JetKVM: why the last HTTP probe failed
    var probeCode = null;
    var lastPowerCtl = (node.kvmpower == 1); // JetKVM: power control capability seen in the last WebRTC session
    var pendingPower = [];          // JetKVM: power actions waiting for a WebRTC session
    var powerRunning = 0;           // JetKVM: power action chains in progress
    var connectedDriver = null;     // Driver whose last connected transition was handled by onDriverConnected()
    var retryDelay = 5000;
    var videoStopTimer = null;
    var lastKeyframeRequest = 0;
    var keyframeTimer = null;
    var lastPowerTime = 0;          // Power actions: when the last one started
    var powerBusy = false;          // A power action is running
    var powerNext = null;           // Power action waiting for the rate limit, a newer one replaces it
    var powerTimer = null;

    obj.nodeid = node._id;
    obj.meshid = node.meshid;
    obj.domainid = node.domain;
    obj.name = node.name;
    obj.relayid = isJet ? null : mesh.relayid;
    obj.state = 0; // 0 = Disconnected, 1 = Connecting, 2 = Connected
    obj.power = null; // Power of the attached computer: true = on, false = off, null = unknown
    obj.powerCtl = lastPowerCtl; // The device can control the power of the attached computer
    obj.started = false;
    obj.driver = null;
    obj.desktop = null;
    obj.videoWanted = false;
    obj.status = { connected: false, signal: false, width: null, height: null, hidOnline: false, power: null, message: configError || 'Connecting', code: configError ? 'error' : 'connecting' };
    obj.target = { type: kvm.type, host: kvm.host, http: kvm.http }; // Where the connection goes, no credentials
    obj.certhash = (certAgent != null) ? certAgent.certhash : null; // Pinned device certificate
    obj.presentedcert = null; // Certificate the device presented when it was last refused, not stored
    obj.takenOver = false; // JetKVM: another client took the session over, only a viewer that can control the device takes it back

    // Events
    obj.onChanged = null;
    obj.onMessageChanged = null;
    obj.onCertPinned = null;

    obj.start = function () {
        if (obj.started) return;
        obj.started = true;
        if (configError != null) return;
        if (isJet) {
            probe(); // WebRTC only while viewers exist
        } else if (obj.relayid) {
            obj.router = CreateMiniRouter(parent, obj.relayid, hostname, port);
            obj.router.start(function () { connect(); });
        } else {
            connect();
        }
    }

    obj.stop = function () {
        if (!obj.started) return;
        obj.started = false;
        if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; }
        if (probeTimer != null) { clearTimeout(probeTimer); probeTimer = null; }
        pendingPower = [];
        powerNext = null;
        if (powerTimer != null) { clearTimeout(powerTimer); powerTimer = null; }
        if (obj.desktop != null) { const d = obj.desktop; obj.desktop = null; d.dispose(); }
        if (keyframeTimer != null) { clearTimeout(keyframeTimer); keyframeTimer = null; }
        if (videoStopTimer != null) { clearTimeout(videoStopTimer); videoStopTimer = null; }
        obj.videoWanted = false;
        setState(0);
        closeDriver();
        if (obj.router) { obj.router.stop(); delete obj.router; }
    }

    // If the relay device has changed, update our router
    obj.updateRelayId = function (relayid) {
        obj.relayid = relayid;
        if (obj.router != null) { obj.router.nodeid = relayid; }
    }

    function setState(newState) {
        if (obj.state == newState) return;
        obj.state = newState;
        if (newState != 2) { obj.power = null; }
        if (obj.onChanged != null) { obj.onChanged(obj); }
    }

    // Device is reachable, update the power state of the attached computer and the power control capability
    function setOnline(power, powerCtl) {
        if (power != null) { power = (power == true); }
        if ((obj.state == 2) && (obj.power === power) && (obj.powerCtl === powerCtl)) return;
        obj.state = 2;
        obj.power = power;
        obj.powerCtl = powerCtl;
        if (obj.onChanged != null) { obj.onChanged(obj); }
    }

    // Set the status, tell the IP-KVM manager when the status message changes
    function setStatus(status) {
        const prev = obj.status;
        obj.status = status;
        if (((prev.message != status.message) || (prev.code != status.code)) && (obj.onMessageChanged != null)) { obj.onMessageChanged(obj); }
    }

    // Current status, not connected, with this message and status code (a message without a code is an 'error')
    function statusWith(message, code) { return Object.assign({}, obj.status, { connected: false, message: message, code: (message == null) ? null : (code || 'error') }); }

    // Power control capability of the driver session. JetKVM keeps the last known one until the device tells.
    function driverPowerCtl() {
        const power = (obj.driver != null) ? obj.driver.capabilities.power : null;
        if (power == null) return isJet ? lastPowerCtl : false;
        return (power == true);
    }

    function closeDriver() {
        const drv = obj.driver;
        if (drv == null) return;
        obj.driver = null;
        drv.removeAllListeners();
        drv.on('error', function () { });
        drv.close().catch(function () { });
    }

    // reclaim: a viewer that can control the device takes a JetKVM session taken over by another client back
    function connect(reclaim) {
        retryTimer = null;
        if ((obj.started == false) || (obj.driver != null) || (configError != null)) return;
        if (isJet && (obj.desktop == null) && (pendingPower.length == 0)) return; // JetKVM: nobody needs the session
        if (isJet && obj.takenOver && (reclaim !== true)) return; // JetKVM: never take the session back from the other client by itself
        var drv;
        try {
            if (isJet) {
                drv = jetkvm.CreateJetKvmDriver({ host: hostname, port: port, https: useHttps, password: kvm.pass || '', agent: certAgent });
            } else {
                drv = kvmd.CreateKvmdDriver({ host: obj.router ? 'localhost' : hostname, port: obj.router ? obj.router.tcpServerPort : port, user: kvm.user, password: kvm.pass, agent: certAgent });
            }
        } catch (ex) { onDriverStatus(statusWith('' + ex.message, 'error')); return; }
        obj.driver = drv;
        // Driver events carry device data: they never throw back into the driver's socket handlers
        drv.on('status', function (status) { try { onDriverStatus(status); } catch (ex) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': status error, ' + ex); } });
        drv.on('error', function (err) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': ' + ((err != null) ? err.message : err)); });
        drv.on('video', function (frame) { try { if (obj.desktop != null) { obj.desktop.onVideo(frame); } } catch (ex) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': video error, ' + ex); } });
        drv.on('videostart', function () { try { if (obj.desktop != null) { obj.desktop.onVideoStarted(); } } catch (ex) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': video error, ' + ex); } }); // The driver (re)opened its stream
        setState(1); // 1 = Connecting
        drv.connect().then(function () {
            if (obj.driver !== drv) return;
            retryDelay = 5000;
            onDriverConnected(); // Normally already done by the 'connected' status event, no-op then
        }, function (err) {
            if (obj.driver !== drv) return;
            var failed = null;
            try {
                parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': connect failed, ' + err.message);
                if (isJet && (probeMessage != null)) { failed = statusWith(probeMessage, probeCode); }
                else if (drv.status.message) { failed = statusWith(drv.status.message, drv.status.code); }
                else { failed = statusWith(err.message, ipKvmDriver.errorStatusCode(err)); }
                closeDriver();
                try { onDriverStatus(failed); } catch (ex) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': status error, ' + ex); }
                if (isJet) { failPendingPower(failed.message); } else { setState(0); }
            } finally {
                // The retry is scheduled even when the above throws (closeDriver(), the connectivity handler of setState())
                if (obj.driver === drv) { obj.driver = null; }
                // JetKVM: node state comes from the HTTP probe. Retry only while viewers wait, never when werift is missing or the session was taken over.
                const retry = (isJet == false) || ((obj.desktop != null) && (err.code != 'WERIFT_MISSING') && (obj.takenOver == false) && ((failed == null) || (failed.code != 'takenover')));
                if (obj.started && retry && (retryTimer == null)) { retryTimer = setTimeout(connect, retryDelay); retryDelay = Math.min(retryDelay * 2, 60000); }
            }
        }).catch(function (ex) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': connect error, ' + ex); });
    }

    function onDriverStatus(status) {
        const prev = obj.status;
        setStatus(status);
        if (status.connected && !prev.connected) { connectedDriver = null; onDriverConnected(); }
        if (isJet && (status.code === 'takenover')) { obj.takenOver = true; } else if (isJet && status.connected) { obj.takenOver = false; }
        if (isJet && !status.connected && (pendingPower.length > 0) && (status.code === 'takenover')) { failPendingPower('session taken over by another JetKVM client'); }
        if (status.connected) {
            const powerCtl = driverPowerCtl();
            if (isJet) { lastPowerCtl = powerCtl; }
            setOnline(status.power, powerCtl);
        } else if (isJet) {
            // The node stays online while the HTTP probe answers. Without a session the power state is unknown.
            if ((obj.state == 2) && (obj.power != null)) { setOnline(null, lastPowerCtl); }
            if ((status.message != prev.message) && (status.message != null)) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': ' + status.message); }
        } else if (obj.state == 2) {
            setState(0); // The driver reconnects by itself
        }
        if (obj.desktop != null) { obj.desktop.onStatus(status); }
    }

    // JetKVM: reachability check that does not take the device's single session. Every 30s while up, 15s while down.
    function probe() {
        probeTimer = null;
        if (obj.started == false) return;
        jetkvm.probe({ host: hostname, port: port, https: useHttps, agent: certAgent }).then(function (devStatus) {
            if (obj.started == false) return;
            probeOk = true;
            probeMessage = probeCode = null;
            if (obj.driver == null) {
                // Taken over by another client: stays visible until a viewer that can control the device takes the session back
                if (devStatus.isSetup === false) { setStatus(statusWith('JetKVM is not set up yet', 'notsetup')); }
                else if (obj.takenOver) { setStatus(statusWith(jetkvm.TAKEN_OVER_MSG, 'takenover')); }
                else { setStatus(statusWith(null)); }
            }
            const sessionUp = (obj.driver != null) && obj.driver.status.connected;
            setOnline(sessionUp ? obj.driver.status.power : null, sessionUp ? driverPowerCtl() : lastPowerCtl);
        }, function (err) {
            if (obj.started == false) return;
            // Over HTTPS on the default port, check if the device only answers plain HTTP. That is only used to tell the user.
            const certChanged = (err.kvmCode === 'certchanged');
            var httpCheck = Promise.resolve(false);
            if (useHttps && (addr.port == null) && (certChanged == false)) { httpCheck = jetkvm.probe({ host: hostname, port: 80, https: false }).then(function () { return true; }, function () { return false; }); }
            return httpCheck.then(function (httpOnly) {
                if (obj.started == false) return;
                const message = httpOnly ? 'Enable HTTPS on the JetKVM, it only answers plain HTTP' : (certChanged ? err.message : ('Not reachable: ' + err.message));
                if (probeOk || (message != probeMessage)) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': ' + message); }
                probeOk = false;
                probeMessage = message;
                probeCode = httpOnly ? 'enablehttps' : ipKvmDriver.errorStatusCode(err);
                if ((obj.driver == null) || (obj.driver.status.connected == false)) {
                    if (obj.driver == null) { setStatus(statusWith(message, probeCode)); }
                    setState(0);
                }
            });
        }).catch(function (ex) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': probe error, ' + ex); }).then(function () {
            if (obj.started && (probeTimer == null)) { probeTimer = setTimeout(probe, probeOk ? 30000 : 15000); }
        });
    }

    // JetKVM: close the WebRTC session when nothing needs it anymore, so the device's own web UI can be used
    function closeJetSession() {
        if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; }
        if (videoStopTimer != null) { clearTimeout(videoStopTimer); videoStopTimer = null; }
        obj.videoWanted = false;
        retryDelay = 5000;
        closeDriver();
        var message = probeOk ? null : (probeMessage || obj.status.message), code = probeOk ? null : (probeMessage ? probeCode : obj.status.code);
        if (obj.takenOver && (probeMessage == null)) { message = jetkvm.TAKEN_OVER_MSG; code = 'takenover'; } // Reachable and taken over: power actions are refused, keep it visible
        setStatus({ connected: false, signal: false, width: null, height: null, hidOnline: false, power: null, message: message, code: (message == null) ? null : (code || 'error') });
        if ((obj.state == 2) && (obj.power != null)) { setOnline(null, lastPowerCtl); }
    }

    // The driver session is (again) up: restart the video if wanted and run queued power actions, once per connected transition
    function onDriverConnected() {
        const drv = obj.driver;
        if ((drv == null) || (connectedDriver === drv) || (drv.status.connected != true)) return;
        connectedDriver = drv;
        if (obj.videoWanted) { startVideo(); obj.requestKeyframe(); }
        if (pendingPower.length > 0) { runPendingPower(drv); }
    }

    // JetKVM: power actions requested while no session was open
    function runPendingPower(drv) {
        const actions = pendingPower;
        pendingPower = [];
        powerRunning++;
        var chain = Promise.resolve();
        actions.forEach(function (action) {
            chain = chain.then(function () { return drv.powerAction(action); }).catch(function (err) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': power action failed, ' + err.message); });
        });
        chain.then(function () {
            powerRunning--;
            if ((obj.driver !== drv) || (obj.desktop != null) || (powerRunning > 0)) return;
            if (drv.status.connected != true) { failPendingPower('JetKVM session lost'); }
            if (pendingPower.length == 0) { closeJetSession(); }
        }).catch(function (ex) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': power action error, ' + ex); });
    }

    // JetKVM: drop the queued power actions, they can't run
    function failPendingPower(reason) {
        if (pendingPower.length == 0) return;
        parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': power action ' + pendingPower.join(', ') + ' failed, ' + reason);
        pendingPower = [];
    }

    function startVideo() {
        if (obj.driver == null) return;
        if (obj.desktop != null) { obj.desktop.onVideoStarted(); }
        Promise.resolve().then(function () { return obj.driver.startVideo(); }).catch(function (err) { parent.parent.debug('relay', 'IPKVM: startVideo failed, ' + err.message); });
    }

    // Video runs while at least one viewer streams or a recording is active, and stops 10 seconds after that.
    obj.setVideoWanted = function (want) {
        if (want) {
            if (videoStopTimer != null) { clearTimeout(videoStopTimer); videoStopTimer = null; }
            if (obj.videoWanted == false) { obj.videoWanted = true; if ((obj.driver != null) && obj.status.connected) { startVideo(); } }
        } else if (obj.videoWanted && (videoStopTimer == null)) {
            videoStopTimer = setTimeout(function () {
                videoStopTimer = null;
                obj.videoWanted = false;
                if (obj.driver != null) { obj.driver.stopVideo().catch(function () { }); }
            }, 10000);
        }
    }

    // Ask the device for a keyframe, at most every 500ms
    obj.requestKeyframe = function () {
        if (keyframeTimer != null) return;
        const delta = Date.now() - lastKeyframeRequest;
        if (delta < 500) { keyframeTimer = setTimeout(function () { keyframeTimer = null; obj.requestKeyframe(); }, 500 - delta); return; }
        lastKeyframeRequest = Date.now();
        if (obj.driver != null) { obj.driver.requestKeyframe(); }
    }

    obj.getStatus = function () { return obj.status; }

    // Input target for the MeshInputTranslator, survives driver re-creation
    obj.input = {
        get capabilities() { return (obj.driver != null) ? obj.driver.capabilities : {}; },
        sendKey: function (code, down) { if (obj.driver != null) { obj.driver.sendKey(code, down); } },
        sendMouseMove: function (x, y) { if (obj.driver != null) { obj.driver.sendMouseMove(x, y); } },
        sendMouseButton: function (button, down) { if (obj.driver != null) { obj.driver.sendMouseButton(button, down); } },
        sendWheel: function (dx, dy) { if (obj.driver != null) { obj.driver.sendWheel(dx, dy); } },
        releaseAll: function () { if (obj.driver != null) { obj.driver.releaseAll(); } },
        typeText: function (text) { return (obj.driver != null) ? obj.driver.typeText(text) : Promise.resolve(); }
    };

    // Shared desktop session of this device, created on the first viewer. takeOver: the viewer can control the device, a JetKVM
    // session taken over by another client is then taken back.
    obj.getDesktopSession = function (domain, takeOver) {
        if ((obj.started == false) || (parent.managedDevices[obj.nodeid] !== obj)) return null; // Stopped meanwhile (device removed or changed)
        const takeBack = isJet && (takeOver === true);
        if (obj.desktop == null) {
            const wait = isJet && obj.takenOver && (takeBack == false);
            if (isJet && (obj.driver == null)) { setStatus(configError ? statusWith(configError, 'error') : (wait ? statusWith(jetkvm.TAKEN_OVER_MSG, 'takenover') : statusWith('Connecting', 'connecting'))); }
            obj.desktop = require('./meshipkvmdesktop.js').CreateIpKvmDesktop(parent, obj, obj.nodeid, domain);
            if (isJet && (obj.driver == null) && (wait == false)) { if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; } connect(takeBack); }
        } else if (takeBack && obj.takenOver && (obj.driver == null) && (configError == null)) {
            // Viewers that can't take the session back are waiting
            parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': taking the JetKVM session back');
            onDriverStatus(statusWith('Connecting', 'connecting'));
            if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; }
            connect(true);
        }
        if (takeBack && (obj.driver != null) && (obj.driver.status.code === 'takenover')) {
            // A viewer joining is an explicit user action: take the session back from the other JetKVM client
            parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': taking the JetKVM session back');
            obj.driver.reclaim().catch(function (err) { parent.parent.debug('relay', 'IPKVM: reclaim failed, ' + err.message); });
        }
        if (takeBack) { obj.takenOver = false; }
        // A viewer is an explicit user action: retry a device that is down now, not at the end of the retry back-off
        if ((obj.driver == null) && (retryTimer != null) && (configError == null) && ((isJet && obj.takenOver) == false)) { clearTimeout(retryTimer); retryTimer = null; retryDelay = 5000; connect(); }
        return obj.desktop;
    }
    obj.releaseDesktopSession = function (session) {
        if (obj.desktop === session) { obj.desktop = null; }
        session.dispose();
        if (isJet && (obj.desktop == null)) {
            // Queued power actions don't keep a session that is not connected alive, a running one closes the session when done
            if ((obj.driver != null) && (obj.driver.status.connected != true) && (connectedDriver === obj.driver)) { failPendingPower('JetKVM session lost'); }
            if ((pendingPower.length == 0) && (powerRunning == 0)) { closeJetSession(); }
        }
    }

    // Power actions from the web UI: turnon is wake, turnoff has an actiontype (IPKVM_POWER_ACTIONS)
    obj.powerOperation = function (event) {
        var action = null;
        if (event.action == 'turnon') { action = 'on'; }
        else if (event.action == 'turnoff') { action = getIpKvmPowerAction((event.actiontype == null) ? 2 : event.actiontype); }
        if ((action == null) || (obj.started == false) || (configError != null)) return;
        requestPower(action);
    }

    // One power action at a time and at most one every IPKVM_POWER_INTERVAL. Only the latest request waits, it replaces an older one.
    function requestPower(action) {
        const wait = (lastPowerTime + IPKVM_POWER_INTERVAL) - Date.now();
        if (powerBusy || (wait > 0)) {
            if ((powerNext != null) && (powerNext != action)) { parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': power action ' + powerNext + ' replaced by ' + action); }
            powerNext = action;
            if ((powerBusy == false) && (powerTimer == null)) { powerTimer = setTimeout(nextPower, wait); }
            return;
        }
        lastPowerTime = Date.now();
        startPower(action);
    }
    function nextPower() {
        powerTimer = null;
        if ((powerNext == null) || (obj.started == false)) return;
        const action = powerNext;
        powerNext = null;
        requestPower(action);
    }
    function powerDone() {
        powerBusy = false;
        if ((powerNext != null) && (powerTimer == null)) { powerTimer = setTimeout(nextPower, Math.max(0, (lastPowerTime + IPKVM_POWER_INTERVAL) - Date.now())); }
    }

    function startPower(action) {
        if (isJet && (lastPowerCtl == false)) {
            // No ATX/DC power extension seen on this JetKVM, don't take its single session for nothing (bulk wake / power actions)
            parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': power action ' + action + ' ignored, no power control');
            return;
        }
        if (isJet && (obj.takenOver || ((obj.driver != null) && (obj.driver.status.code === 'takenover')))) {
            // Not taking the session back from the other JetKVM client for a power action
            parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': power action ' + action + ' failed, session taken over by another JetKVM client');
            if ((obj.driver == null) && (probeMessage == null) && (obj.status.code !== 'takenover')) { setStatus(statusWith(jetkvm.TAKEN_OVER_MSG, 'takenover')); } // Visible to the users (ipkvmstatus event)
            return;
        }
        if (isJet && ((obj.driver == null) || (obj.driver.status.connected == false))) {
            // JetKVM power control needs the WebRTC session, open one for this action. It runs when the session connects.
            parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': power action ' + action + ' queued');
            pendingPower = [action]; // Only the latest one
            if (obj.driver == null) { if (retryTimer != null) { clearTimeout(retryTimer); retryTimer = null; } connect(); }
            return;
        }
        if (obj.driver == null) return;
        parent.parent.debug('relay', 'IPKVM: ' + obj.name + ': power action ' + action);
        const drv = obj.driver;
        powerBusy = true;
        Promise.resolve().then(function () { return drv.powerAction(action); }).catch(function (err) { parent.parent.debug('relay', 'IPKVM: power action failed, ' + ((err != null) ? err.message : err)); }).then(powerDone);
    }

    return obj;
}


// Mini TCP port router
function CreateMiniRouter(parent, nodeid, targetHost, targetPort) {
    const Net = require('net');
    const WebSocket = require('ws');
    const obj = {};
    const tcpSockets = {}
    obj.tcpServerPort = 0;
    obj.nodeid = nodeid;
    obj.targetHost = targetHost;
    obj.targetPort = targetPort;

    parent.parent.debug('relay', 'MiniRouter: Request relay for ' + obj.targetHost + ':' + obj.targetPort + ' thru ' + nodeid + '.');

    // Close a TCP socket and the coresponding web socket.
    function closeTcpSocket(tcpSocket) {
        if (tcpSockets[tcpSocket]) {
            delete tcpSockets[tcpSocket];
            try { tcpSocket.end(); } catch (ex) { console.log(ex); }
            if (tcpSocket.relaySocket) { try { tcpSocket.relaySocket.close(); } catch (ex) { console.log(ex); } }
            try { delete tcpSocket.relaySocket.tcpSocket; } catch (ex) { }
            try { delete tcpSocket.relaySocket; } catch (ex) { }
        }
    }

    // Close a web socket and the coresponding TCP socket.
    function closeWebSocket(webSocket) {
        const tcpSocket = webSocket.tcpSocket;
        if (tcpSocket) { closeTcpSocket(tcpSocket); }
    }

    // Start the looppback server
    obj.start = function(onReadyFunc) {
        obj.tcpServer = new Net.Server();
        obj.tcpServer.listen(0, 'localhost', function () {
            obj.tcpServerPort = obj.tcpServer.address().port;
            parent.parent.debug('relay', 'MiniRouter: Request for relay ' + obj.targetHost + ':' + obj.targetPort + ' started on port ' + obj.tcpServerPort);
            onReadyFunc(obj.tcpServerPort, obj);
        });
        obj.tcpServer.on('connection', function (socket) {
            tcpSockets[socket] = 1;
            socket.pause();
            socket.on('data', function (chunk) { // Make sure to handle flow control.
                const f = function sendDone() { sendDone.tcpSocket.resume(); }
                f.tcpSocket = this;
                if (this.relaySocket && this.relaySocket.active) { this.pause(); this.relaySocket.send(chunk, f); }
            });
            socket.on('end', function () { closeTcpSocket(this); });
            socket.on('close', function () { closeTcpSocket(this); });
            socket.on('error', function (err) { closeTcpSocket(this); });

            // Encode the device relay cookie. Note that there is no userid in this cookie.
            const domainid = obj.nodeid.split('/')[1];
            const cookie = parent.parent.encodeCookie({ nouser: 1, domainid: domainid, nodeid: obj.nodeid, tcpaddr: obj.targetHost, tcpport: obj.targetPort }, parent.parent.loginCookieEncryptionKey);
            const domain = parent.parent.config.domains[domainid];

            // Setup the correct URL with domain and use TLS only if needed.
            const options = { rejectUnauthorized: false };
            const protocol = (parent.parent.args.tlsoffload) ? 'ws' : 'wss';
            var domainadd = '';
            if ((domain.dns == null) && (domain.id != '')) { domainadd = domain.id + '/' }
            const url = protocol + '://localhost:' + parent.parent.args.port + '/' + domainadd + 'meshrelay.ashx?noping=1&hd=1&auth=' + cookie;  // TODO: &p=10, Protocol 10 is Web-RDP, Specify TCP routing protocol?
            parent.parent.debug('relay', 'MiniRouter: Connection websocket to ' + url);
            socket.relaySocket = new WebSocket(url, options);
            socket.relaySocket.tcpSocket = socket;
            socket.relaySocket.on('open', function () { parent.parent.debug('relay', 'MiniRouter: Relay websocket open'); });
            socket.relaySocket.on('message', function (data) { // Make sure to handle flow control.
                if (!this.active) {
                    if (data == 'c') {
                        // Relay Web socket is connected, start data relay
                        this.active = true;
                        this.tcpSocket.resume();
                    } else {
                        // Could not connect web socket, close it
                        closeWebSocket(this);
                    }
                } else {
                    // Relay more data
                    this._socket.pause();
                    const f = function sendDone() { sendDone.webSocket._socket.resume(); }
                    f.webSocket = this;
                    this.tcpSocket.write(data, f);
                }
            });
            socket.relaySocket.on('close', function (reasonCode, description) { parent.parent.debug('relay', 'MiniRouter: Relay websocket closed'); closeWebSocket(this); });
            socket.relaySocket.on('error', function (err) { parent.parent.debug('relay', 'MiniRouter: Relay websocket error: ' + err); closeWebSocket(this); });
        });
    }

    // Stop the looppback server and all relay sockets
    obj.stop = function () {
        for (var tcpSocket in tcpSockets) { closeTcpSocket(tcpSocket); }
        obj.tcpServer.close();
        obj.tcpServer = null;
    }

    return obj;
}

module.exports.CreateIPKVMManager = CreateIPKVMManager;
module.exports.parseIpKvmDeviceSettings = parseIpKvmDeviceSettings;
module.exports.isIpKvmDevicesGroup = isIpKvmDevicesGroup;
module.exports.isIpKvmDeviceNode = isIpKvmDeviceNode;
module.exports.getIpKvmPowerAction = getIpKvmPowerAction;
module.exports.getIpKvmRelayError = getIpKvmRelayError;
module.exports.KVM_MODEL_DEVICES = KVM_MODEL_DEVICES;
