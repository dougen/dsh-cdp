import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../lib/index.js';

test('host route trust guard', () => {
  const { isLocalHost, isTrustedRequester } = __test ?? {};
  assert.equal(typeof isTrustedRequester, 'function', 'isTrustedRequester must be exported for tests');

  const request = (headers, socket) => ({ headers, socket });
  const host = '127.0.0.1:3080';

  // --- the loopback Host guard keeps working ------------------------------
  assert.equal(isLocalHost(request({ host })), true);
  assert.equal(isLocalHost(request({ host: 'localhost:8080' })), true);
  assert.equal(isLocalHost(request({ host: '[::1]:3080' })), true);
  assert.equal(isLocalHost(request({ host: 'evil.example:3080' })), false);
  assert.equal(isLocalHost(request({})), false);

  // --- shell callers stay allowed -----------------------------------------
  assert.equal(isTrustedRequester(request({ host })), true, 'curl sends no fetch metadata');
  assert.equal(
    isTrustedRequester(request({ host, 'sec-fetch-site': 'none', origin: 'http://127.0.0.1:3080' })),
    true,
    'typing the URL is `none`, not cross-site',
  );

  // --- the panel's own fetch stays allowed --------------------------------
  assert.equal(
    isTrustedRequester(
      request({ host, origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' }),
    ),
    true,
  );

  // --- cross-site requests are refused ------------------------------------
  assert.equal(
    isTrustedRequester(request({ host, 'sec-fetch-site': 'cross-site' })),
    false,
    'a page on another origin must not reach the route',
  );
  assert.equal(
    isTrustedRequester(
      request({ host, 'sec-fetch-site': 'same-site', origin: 'http://127.0.0.1:3080' }),
    ),
    false,
    'same-site is still not same-origin',
  );
  assert.equal(
    isTrustedRequester(request({ host, origin: 'http://evil.example' })),
    false,
    'a foreign Origin is refused even without fetch metadata',
  );
  assert.equal(
    isTrustedRequester(request({ host, origin: 'http://127.0.0.1:9999' })),
    false,
    'a different port is a different origin',
  );
  assert.equal(isTrustedRequester(request({ host, origin: 'not a url' })), false);
  assert.equal(
    isTrustedRequester(request({ host, origin: 'null', 'sec-fetch-site': 'cross-site' })),
    false,
  );
});
