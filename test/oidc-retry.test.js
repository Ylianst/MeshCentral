'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CreateOidcDiscoveryRetry } = require('../oidc-retry.js');

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

test('retries until the operation succeeds', async () => {
    let attempts = 0;
    let errors = 0;
    let succeeded;
    const success = new Promise((resolve) => { succeeded = resolve; });

    const retry = CreateOidcDiscoveryRetry(5, async () => {
        attempts++;
        if (attempts < 3) { throw new Error('issuer unavailable'); }
        succeeded();
    }, () => { errors++; });

    retry.start();
    await success;
    await wait(25);

    assert.equal(attempts, 3);
    assert.equal(errors, 2);
});

test('does not run after being stopped', async () => {
    let attempts = 0;
    const retry = CreateOidcDiscoveryRetry(5, async () => { attempts++; });

    retry.start();
    retry.stop();
    await wait(20);

    assert.equal(attempts, 0);
});
