'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'webserver.js'), 'utf8');

// Load the actual route callbacks and IP helpers without starting a server or a relay.
function functionSource(name) {
    const start = source.indexOf('    function ' + name + '(');
    assert.ok(start >= 0, name + ' must exist');
    const end = source.indexOf('\n    }', start);
    assert.ok(end > start, name + ' must have a closing brace');
    return source.slice(start, end + 6);
}

function routeSource(route) {
    const start = source.indexOf("obj.app.ws(url + '" + route + "', function (ws, req) {");
    assert.ok(start >= 0, route + ' must be registered');
    const end = source.indexOf('\n                    });', start);
    assert.ok(end > start, route + ' must have a closing delimiter');
    return source.slice(start, end) + '\n});';
}

function invoke(route, settings, domain, session, defaultUser, clientIp, closeThrows) {
    let handler;
    let relayCalls = 0;
    let closes = 0;
    const obj = {
        app: { ws: (url, callback) => { handler = callback; } },
        args: defaultUser ? { user: 'Fixture' } : {},
        users: { 'user//fixture': {}, 'user//signedin': {} },
        blockedUsers: 0,
        db: {}
    };
    const req = { session: { ...session }, clientIp, connection: {}, url: '/' + route };
    const ws = { close: () => { closes++; if (closeThrows) { throw new Error('closed'); } } };
    const context = vm.createContext({
        obj, parent: { config: { settings }, debug: () => {} },
        getDomain: () => domain, url: '/', console,
        require: (name) => {
            if (name === 'ipcheck') { return require('ipcheck'); }
            assert.equal(name, './apprelays.js');
            return {
                CreateMstscRelay: () => { relayCalls++; },
                CreateSshRelay: () => { relayCalls++; }
            };
        }
    });
    vm.runInContext(functionSource('checkIpAddressEx') + '\n' +
        functionSource('isUserIpAddressAllowed') + '\n' + routeSource(route), context);
    assert.equal(typeof handler, 'function');
    handler(ws, req);
    return { relayCalls, closes, blocked: obj.blockedUsers, session: req.session };
}

const policies = [
    { name: 'server allow list', settings: { userallowedip: ['192.0.2.0/24'] }, domain: {} },
    { name: 'server block list', settings: { userblockedip: ['198.51.100.0/24'] }, domain: {} },
    { name: 'domain allow list', settings: {}, domain: { userallowedip: ['192.0.2.0/24'] } },
    { name: 'domain block list', settings: {}, domain: { userblockedip: ['198.51.100.0/24'] } },
    { name: 'domain block overrides server allow', settings: { userallowedip: ['0.0.0.0/0'] }, domain: { userblockedip: ['198.51.100.0/24'] } },
    { name: 'server block overrides domain allow', settings: { userblockedip: ['198.51.100.0/24'] }, domain: { userallowedip: ['0.0.0.0/0'] } }
];

for (const route of ['mstscrelay.ashx', 'sshrelay.ashx']) {
    for (const policy of policies) {
        for (const existingSession of [false, true]) {
            test(route + ' rejects ' + policy.name + (existingSession ? ' with a session' : ' before default user assignment'), () => {
                const session = existingSession ? { userid: 'user//signedin' } : {};
                const result = invoke(route, policy.settings, { id: '', ...policy.domain }, session, true, '198.51.100.7');
                assert.equal(result.relayCalls, 0);
                assert.equal(result.closes, 1);
                assert.equal(result.blocked, 1);
                assert.deepEqual(result.session, session);
            });
        }
        test(route + ' accepts permitted address with ' + policy.name, () => {
            const result = invoke(route, policy.settings, { id: '', ...policy.domain }, {}, true, '192.0.2.7');
            assert.equal(result.relayCalls, 1);
            assert.equal(result.closes, 0);
            assert.equal(result.blocked, 0);
            assert.equal(result.session.userid, 'user//fixture');
        });
    }
    test(route + ' preserves an allowed existing session without a default user', () => {
        const result = invoke(route, { userallowedip: ['192.0.2.0/24'] }, { id: '' }, { userid: 'user//signedin' }, false, '192.0.2.7');
        assert.equal(result.relayCalls, 1);
        assert.equal(result.session.userid, 'user//signedin');
        assert.equal(result.closes, 0);
    });
    test(route + ' works without IP restrictions', () => {
        const result = invoke(route, {}, { id: '' }, {}, true, '198.51.100.7');
        assert.equal(result.relayCalls, 1);
        assert.equal(result.closes, 0);
    });
    test(route + ' stops when closing a denied connection throws', () => {
        const result = invoke(route, { userallowedip: ['192.0.2.0/24'] }, { id: '' }, {}, true, '198.51.100.7', true);
        assert.equal(result.relayCalls, 0);
        assert.equal(result.blocked, 1);
        assert.deepEqual(result.session, {});
    });
    test(route + ' closes when the domain is missing', () => {
        const result = invoke(route, {}, null, {}, true, '192.0.2.7');
        assert.equal(result.relayCalls, 0);
        assert.equal(result.closes, 1);
        assert.equal(result.blocked, 0);
    });
}
