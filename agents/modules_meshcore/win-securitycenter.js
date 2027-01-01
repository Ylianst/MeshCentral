/*
Copyright 2021 Intel Corporation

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

var seccenter = null;
var WSC_SECURITY_PROVIDER_FIREWALL = 0x1;
var WSC_SECURITY_PROVIDER_AUTOUPDATE_SETTINGS = 0x2;
var WSC_SECURITY_PROVIDER_ANTIVIRUS = 0x4;
var WSC_SECURITY_PROVIDER_ANTISPYWARE = 0x8;

var WSC_SECURITY_PROVIDER_HEALTH_GOOD = 0;          // Green pillar in English locales
var WSC_SECURITY_PROVIDER_HEALTH_NOTMONITORED = 1;  // Yellow pillar in English locales
var WSC_SECURITY_PROVIDER_HEALTH_POOR = 2;          // Red pillar in English locales
var WSC_SECURITY_PROVIDER_HEALTH_SNOOZE = 3;        // Yellow pillar in English locales

try
{
    seccenter = require('_GenericMarshal').CreateNativeProxy('Wscapi.dll');
    seccenter.CreateMethod('WscGetSecurityProviderHealth');
    seccenter.CreateMethod('WscRegisterForChanges');
    seccenter.CreateMethod('WscUnRegisterChanges'); 
}
catch(e)
{
}

function statusString(val)
{
    var ret = 'UNKNOWN';

    switch (val)
    {
        case 0:
            ret = 'OK';
            break;
        case 1:
        case 3:
            ret = 'WARNING';
            break;
        case 2:
            ret = 'PROBLEM';
            break;
        default:
            ret = 'UNKNOWN';
            break;
    }
    return (ret);
}
function getStatus()
{
    var ret = { firewall: 'UNKNOWN', antiVirus: 'UNKNOWN', autoUpdate: 'UNKNOWN' };
    if (seccenter != null)
    {
        var status = require('_GenericMarshal').CreateVariable(4);
        if (seccenter.WscGetSecurityProviderHealth(WSC_SECURITY_PROVIDER_FIREWALL, status).Val == 0) { ret.firewall = statusString(status.toBuffer().readUInt32LE()); }
        if (seccenter.WscGetSecurityProviderHealth(WSC_SECURITY_PROVIDER_ANTIVIRUS, status).Val == 0) { ret.antiVirus = statusString(status.toBuffer().readUInt32LE()); }
        if (seccenter.WscGetSecurityProviderHealth(WSC_SECURITY_PROVIDER_AUTOUPDATE_SETTINGS, status).Val == 0) { ret.autoUpdate = statusString(status.toBuffer().readUInt32LE()); }
    }
    return (ret);
}

var CLSID_WSCProductList = '{17072F7B-9ABE-4A74-A261-1EB76B55107A}';
var IID_IWSCProductList = '{722A338C-6E8E-4E72-AC27-1417FB0C81C2}';
var WSC_SECURITY_PRODUCT_STATE_ON = 0;
var WSC_SECURITY_PRODUCT_UP_TO_DATE = 1;

// Both interfaces derive from IDispatch, so its methods come first in the vtable
var DispatchFunctions = ['QueryInterface', 'AddRef', 'Release', 'GetTypeInfoCount', 'GetTypeInfo', 'GetIDsOfNames', 'Invoke'];
var ProductListFunctions = DispatchFunctions.concat(['Initialize', 'get_Count', 'get_Item']);
var ProductFunctions = DispatchFunctions.concat(['get_ProductName', 'get_ProductState', 'get_SignatureStatus', 'get_RemediationPath']);

function checkResult(hr, name)
{
    // A negative HRESULT is a failure, success codes such as S_FALSE are not
    var code = hr.Val >>> 0;
    if (code >= 0x80000000) { throw (name + '() failed: 0x' + code.toString(16)); }
}
function getNumber(obj, ptr, name)
{
    var val = require('_GenericMarshal').CreateVariable(4);
    checkResult(obj.funcs[name](ptr, val), name);
    return (val.toBuffer().readUInt32LE());
}
var oleaut = null;
function getString(obj, ptr, name)
{
    var val = require('_GenericMarshal').CreatePointer();
    checkResult(obj.funcs[name](ptr, val), name);
    var bstr = val.Deref();
    if (bstr.Val == 0) { return (''); }
    try { return (bstr.Wide2UTF8); } finally { oleaut.SysFreeString(bstr); }
}

// Needs windows 8 or later. Throws when the product list is not available, so the caller can fall back
function products(provider)
{
    // Windows 7 does not have this class, and QueryKey() throws when the key is missing
    var reg = require('win-registry');
    reg.QueryKey(reg.HKEY.LocalMachine, 'SOFTWARE\\Classes\\CLSID\\' + CLSID_WSCProductList + '\\InprocServer32');

    var GM = require('_GenericMarshal');
    var COM = require('win-com');
    if (oleaut == null)
    {
        var proxy = GM.CreateNativeProxy('OleAut32.dll');
        proxy.CreateMethod('SysFreeString');
        oleaut = proxy;
    }

    var ret = [];
    var list = COM.createInstance(COM.CLSIDFromString(CLSID_WSCProductList), COM.IIDFromString(IID_IWSCProductList));
    list.funcs = COM.marshalFunctions(list, ProductListFunctions);
    try
    {
        checkResult(list.funcs.Initialize(list, provider ? provider : WSC_SECURITY_PROVIDER_ANTIVIRUS), 'Initialize');
        var count = getNumber(list, list, 'get_Count');
        for (var i = 0; i < count; ++i)
        {
            var item = GM.CreatePointer();
            checkResult(list.funcs.get_Item(list, i, item), 'get_Item');
            var ptr = item.Deref();
			if (ptr.Val == 0) { throw ('get_Item() returned no product'); }
            item.funcs = COM.marshalFunctions(ptr, ProductFunctions);
            try
            {
                ret.push({
                    product: getString(item, ptr, 'get_ProductName'),
                    path: getString(item, ptr, 'get_RemediationPath'),
                    enabled: getNumber(item, ptr, 'get_ProductState') == WSC_SECURITY_PRODUCT_STATE_ON,
                    updated: getNumber(item, ptr, 'get_SignatureStatus') == WSC_SECURITY_PRODUCT_UP_TO_DATE
                });
            }
            finally { item.funcs.Release(ptr); }
        }
    }
    finally { list.funcs.Release(list); }
    return (ret);
}

if (process.platform == 'win32' && seccenter != null)
{
    var j = { status: getStatus, products: products };
    require('events').EventEmitter.call(j, true)
        .createEvent('changed');
    // Windows calls its own SetEvent() here, so no agent callback is used and no windows thread runs agent code or waits for it
    var GM = require('_GenericMarshal');
    j._k32 = GM.CreateNativeProxy('kernel32.dll');
    j._k32.CreateMethod('CloseHandle');
    j._k32.CreateMethod('CreateEventA');
    j._k32.CreateMethod('GetModuleHandleA');
    j._k32.CreateMethod('GetProcAddress');

    j._changeEvent = j._k32.CreateEventA(0, 0, 0, 0);
    j._setEvent = j._k32.GetProcAddress(j._k32.GetModuleHandleA(GM.CreateVariable('kernel32.dll')), GM.CreateVariable('SetEvent'));
    j._descriptors = require('DescriptorEvents');
    j._waiter = j._descriptors.addDescriptor(j._changeEvent, { metadata: 'win-securitycenter' });
    j._waiter.parent = j;
    j._waiter.on('signaled', function (status)
    {
        if (status != 'NONE') { return (false); }
        try { this.parent.emit('changed'); } catch (e) { }
        return (true); // Keep waiting for the next change
    });
    j._H = GM.CreatePointer();
    j._registered = seccenter.WscRegisterForChanges(0, j._H, j._setEvent, j._changeEvent).Val == 0;
    if (j._registered) { j._H = j._H.Deref(); }

    j.on('~', function ()
    {
        if (this._registered) { seccenter.WscUnRegisterChanges(this._H); }
        this._descriptors.removeDescriptor(this._changeEvent);
        this._k32.CloseHandle(this._changeEvent);
    });
    module.exports = j;
}
else
{
    throw ('win-securitycenter not supported on this platform');
}