const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const common = readFileSync(join(__dirname, '../public/scripts/common-0.0.1.js'), 'utf8');

function getFunction(source, name, indent = '') {
    const start = source.indexOf(indent + 'function ' + name + '(');
    assert.notEqual(start, -1, name);
    const end = source.indexOf('\n' + indent + '}', start);
    return source.slice(start, end + indent.length + 2);
}

for (const [template, binary] of [
    ['default', true],
    ['default', false],
    ['default3', true],
    ['default3', false],
    ['sharing', false]
]) {
    const view = readFileSync(join(__dirname, '../views', template + '.handlebars'), 'utf8');
    const receive = binary ? 'p13gotFilesBinary' : 'p13gotDownloadBinaryData';
    const helpers = ['d4ToggleLineBreak', 'p13editSaveBack', receive];
    if (view.includes('function p13showDownloadInViewer(')) { helpers.push('p13showDownloadInViewer'); }
    const source = ['ReadInt', 'decode_utf8'].map(name => common.split('\n').find(line => line.startsWith('function ' + name + '(')))
        .concat(helpers.map(name => getFunction(view, name, '        '))).join('\n');

    for (const [encoding, label] of [[1, 'UTF8'], [0, 'RAW']]) {
        test(template + ' ' + (binary ? 'binary' : 'byte string') + ' editor round-trips ' + label, () => {
            const text = '\u041f\u0440\u0438\u0432\u0435\u0442 \u043c\u0438\u0440 \u{1f642} ASCII';
            const bytes = Buffer.from(text, 'utf8');
            const elements = {};
            let saved;
            const context = {
                TextEncoder,
                Q: id => elements[id] ??= {},
                QS: () => ({}),
                QV: () => {},
                EscapeHtml: value => value,
                setDialogMode: () => {},
                setModalContent: () => {},
                showModal: () => {},
                putstore: () => {},
                files: { sendText: () => {} },
                d4EditEncodingVal: encoding,
                d4EditLineBreakVal: 0,
                gdownloadFile: { file: 'test.txt', data: '', tsize: 0, state: 1, tag: 'viewer' },
                p13uploadFileContinue: (value, files) => { saved = files[0]; }
            };
            runInNewContext(source, context);

            // Split the first UTF-8 character across frames.
            for (const [end, payload] of [[0, bytes.subarray(0, 1)], [1, bytes.subarray(1)]]) {
                const frame = Buffer.concat([Buffer.from([1, 0, 0, end]), payload]);
                context[receive](binary ? frame : frame.toString('latin1'));
            }
            context.p13editSaveBack(3, 'test.txt');

            assert.deepEqual(
                { editorText: elements.d4editorarea.value, uploadedBytes: Buffer.from(saved.xdata), uploadSize: saved.size },
                { editorText: encoding ? text : bytes.toString('latin1'), uploadedBytes: bytes, uploadSize: bytes.length }
            );
        });
    }
}
