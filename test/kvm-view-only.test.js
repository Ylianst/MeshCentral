const assert = require('node:assert/strict');
const test = require('node:test');
const viewOnly = require('../agents/modules_meshcore/kvm-view-only');

function forward(messages, connectionCount = 1) {
    const received = [];
    const kvm = { connectionCount, write(data) { received.push(data.toString('hex')); } };
    for (const data of messages) { viewOnly(kvm, data); }
    return received;
}

const refresh = '00060004';
const settings = [
    '000500060132', // JPEG, quality 50
    '0005000802280200', // PNG, 50% scale
    '0005000a042804000032', // WebP, quality 40, 100% scale, 50 ms
    '0008000501', '0008000500', // pause and resume
    '000d00060014', '000d00061388' // frame interval bounds
];

function binary(hex) { return Buffer.from(hex, 'hex'); }

test('a sole viewer can refresh and configure the display', () => {
    const commands = [refresh, ...settings];
    assert.deepEqual(forward(commands.map(binary)), commands);
});

test('a viewer sharing the KVM can refresh but cannot change other viewers’ settings', () => {
    assert.deepEqual(forward([...settings, refresh].map(binary), 2), [refresh]);
});

test('input, unknown commands and nested or concatenated messages are not forwarded', () => {
    const key = '000100060041';
    const blocked = [key, '0002000a000000100020', '000a0004', '000c00060001', '000e0004',
        'ffff0004', '01060004', '001b000800000004' + refresh, refresh + key, '0006000a' + key];
    assert.deepEqual(forward(blocked.map(binary)), []);
});

test('reject malformed settings, truncated frames and non-binary data', () => {
    const invalid = ['', '000600', '00060005', '0006000500', '00050004', '00050007013204',
        '000500060032', '000500060532', '000500060100', '000500060165', '0005000801320000',
        '0005000801320401', '0005000a042804000013', '00080004', '0008000502', '000d00061389'];
    assert.deepEqual(forward([...invalid.map(binary), '\x00\x06\x00\x04', [0, 6, 0, 4]]), []);
});
