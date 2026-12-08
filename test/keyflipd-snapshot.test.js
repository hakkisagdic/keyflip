import { test } from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { makeCtx } from './helpers.js';
import * as d from '../src/keyflipd.js';

function get(url, headers, method) {
  return new Promise(function (resolve, reject) {
    const u = new URL(url);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: method || 'GET',
        headers: headers || {},
      },
      function (res) {
        let b = '';
        res.on('data', function (c) {
          b += c;
        });
        res.on('end', function () {
          resolve({ status: res.statusCode, body: b, type: res.headers['content-type'], headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise(function (res, rej) {
    resolve = res;
    reject = rej;
  });
  return { promise: promise, resolve: resolve, reject: reject };
}

function samplePanel(tag) {
  return {
    at: '2026-12-08T12:00:00.000Z',
    codexbar: { installed: false },
    rows: [],
    providers: [
      {
        id: 'claude',
        label: 'Claude',
        state: 'ok',
        critical: { used: 12, unit: '%', pool: '7d', resetsAt: null },
        accounts: [],
      },
    ],
    tag: tag,
  };
}

function samplePace(used) {
  return {
    accounts: [
      {
        account: 'acct-a',
        used: used,
        left: 100 - used,
        hoursToReset: 24,
        burnPerHour: 1,
        safeRatePerHour: 2,
        recommendation: 'normal',
        reason: null,
      },
    ],
    next: { account: 'acct-a', reason: 'headroom' },
    desktop: null,
  };
}

test('snapshot single-flight: five concurrent /v1/pace requests trigger deps.pace once and share the 200 body', async function () {
  const ctx = makeCtx();
  let clock = 5000;
  let paceCalls = 0;
  const ui = await d.serveUi(ctx, {
    port: 0,
    warm: false,
    now: function () {
      return clock;
    },
    deps: {
      pace: function () {
        paceCalls++;
        return new Promise(function (resolve) {
          setTimeout(function () {
            resolve(samplePace(25));
          }, 300);
        });
      },
      panel: async function () {
        return samplePanel('p');
      },
      quota: async function () {
        return [];
      },
      loginNotices: function () {
        return [];
      },
    },
  });
  try {
    const responses = await Promise.all([
      get(ui.url + '/v1/pace'),
      get(ui.url + '/v1/pace'),
      get(ui.url + '/v1/pace'),
      get(ui.url + '/v1/pace'),
      get(ui.url + '/v1/pace'),
    ]);
    assert.strictEqual(paceCalls, 1);
    const firstBody = responses[0].body;
    responses.forEach(function (res) {
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body, firstBody);
      assert.match(String(res.headers['x-keyflip-snapshot-age-ms']), /^\d+$/);
    });
    const parsed = JSON.parse(firstBody);
    assert.strictEqual(parsed.accounts[0].used, 25);
  } finally {
    await new Promise(function (r) {
      ui.server.close(r);
    });
  }
});

test('snapshot stale-while-revalidate: returns cached body immediately while refresh is in-flight', async function () {
  const ctx = makeCtx();
  let clock = 10000;
  let panelCalls = 0;
  const events = [];
  const d2 = deferred();
  const ui = await d.serveUi(ctx, {
    port: 0,
    warm: false,
    snapshotTtlMs: 60000,
    now: function () {
      return clock;
    },
    deps: {
      panel: function () {
        panelCalls++;
        if (panelCalls === 1) return Promise.resolve(samplePanel('v1'));
        events.push('refresh-started');
        return d2.promise;
      },
      pace: async function () {
        return samplePace(10);
      },
      quota: async function () {
        return [];
      },
      loginNotices: function () {
        return [];
      },
    },
  });
  try {
    const first = await get(ui.url + '/v1/usage');
    assert.strictEqual(first.status, 200);
    assert.strictEqual(JSON.parse(first.body).tag, 'v1');
    assert.strictEqual(first.headers['x-keyflip-snapshot-age-ms'], '0');

    clock += 65000;
    const staleResp = await get(ui.url + '/v1/usage');
    events.push('response-received');
    assert.strictEqual(staleResp.status, 200);
    assert.strictEqual(JSON.parse(staleResp.body).tag, 'v1');
    assert.strictEqual(staleResp.headers['x-keyflip-snapshot-age-ms'], '65000');
    assert.deepStrictEqual(events, ['refresh-started', 'response-received']);

    const whileInflight = await get(ui.url + '/v1/usage');
    assert.strictEqual(whileInflight.status, 200);
    assert.strictEqual(JSON.parse(whileInflight.body).tag, 'v1');
    assert.strictEqual(panelCalls, 2);

    d2.resolve(samplePanel('v2'));
    await new Promise(function (r) {
      setImmediate(r);
    });
    clock += 500;
    const refreshed = await get(ui.url + '/v1/usage');
    assert.strictEqual(refreshed.status, 200);
    assert.strictEqual(JSON.parse(refreshed.body).tag, 'v2');
    assert.strictEqual(refreshed.headers['x-keyflip-snapshot-age-ms'], '500');
  } finally {
    d2.resolve(samplePanel('cleanup'));
    await new Promise(function (r) {
      ui.server.close(r);
    });
  }
});

test('snapshot failure handling: keeps last good snapshot on refresh error, returns 500 on cold error', async function () {
  const ctx = makeCtx();
  let clock = 20000;
  let panelCalls = 0;
  let paceCalls = 0;
  const panelFailed = deferred();
  const paceFailed = deferred();

  const warmUi = await d.serveUi(ctx, {
    port: 0,
    warm: false,
    snapshotTtlMs: 1000,
    now: function () {
      return clock;
    },
    deps: {
      panel: async function () {
        panelCalls++;
        if (panelCalls === 1) return samplePanel('good');
        panelFailed.resolve();
        throw new Error('panel boom');
      },
      pace: async function () {
        paceCalls++;
        if (paceCalls === 1) return samplePace(33);
        paceFailed.resolve();
        throw new Error('pace boom');
      },
      quota: async function () {
        return [];
      },
      loginNotices: function () {
        return [];
      },
    },
  });
  try {
    const u1 = await get(warmUi.url + '/v1/usage');
    assert.strictEqual(u1.status, 200);
    assert.strictEqual(JSON.parse(u1.body).tag, 'good');

    const p1 = await get(warmUi.url + '/v1/pace');
    assert.strictEqual(p1.status, 200);
    assert.strictEqual(JSON.parse(p1.body).accounts[0].used, 33);

    clock += 5000;
    const u2 = await get(warmUi.url + '/v1/usage');
    assert.strictEqual(u2.status, 200);
    assert.strictEqual(JSON.parse(u2.body).tag, 'good');
    await panelFailed.promise;
    await new Promise(function (r) {
      setImmediate(r);
    });
    const u3 = await get(warmUi.url + '/v1/usage');
    assert.strictEqual(u3.status, 200);
    assert.strictEqual(JSON.parse(u3.body).tag, 'good');

    const p2 = await get(warmUi.url + '/v1/pace');
    assert.strictEqual(p2.status, 200);
    assert.strictEqual(JSON.parse(p2.body).accounts[0].used, 33);
    await paceFailed.promise;
    await new Promise(function (r) {
      setImmediate(r);
    });
    const p3 = await get(warmUi.url + '/v1/pace');
    assert.strictEqual(p3.status, 200);
    assert.strictEqual(JSON.parse(p3.body).accounts[0].used, 33);
  } finally {
    await new Promise(function (r) {
      warmUi.server.close(r);
    });
  }

  const coldUi = await d.serveUi(makeCtx(), {
    port: 0,
    warm: false,
    deps: {
      panel: async function () {
        throw new Error('always fails');
      },
      pace: async function () {
        throw new Error('always fails');
      },
      quota: async function () {
        return [];
      },
      loginNotices: function () {
        return [];
      },
    },
  });
  try {
    const cu = await get(coldUi.url + '/v1/usage');
    assert.strictEqual(cu.status, 500);
    assert.strictEqual(cu.body, 'failed');

    const cp = await get(coldUi.url + '/v1/pace');
    assert.strictEqual(cp.status, 500);
    assert.strictEqual(cp.body, 'failed');
  } finally {
    await new Promise(function (r) {
      coldUi.server.close(r);
    });
  }
});

test('snapshot lifecycle: warms sequentially, serves xbar and state from cache, refreshes and cleans timers on close', async function () {
  const ctx = makeCtx();
  let clock = 30000;
  let panelCalls = 0;
  let paceCalls = 0;
  let quotaCalls = 0;
  const order = [];
  const warmDone = deferred();

  const ui = await d.serveUi(ctx, {
    port: 0,
    snapshotTtlMs: 60000,
    now: function () {
      return clock;
    },
    deps: {
      panel: async function () {
        panelCalls++;
        order.push('start:usage');
        await new Promise(function (r) {
          setImmediate(r);
        });
        order.push('end:usage');
        return samplePanel('warm');
      },
      pace: async function () {
        paceCalls++;
        order.push('start:pace');
        await new Promise(function (r) {
          setImmediate(r);
        });
        order.push('end:pace');
        return samplePace(42);
      },
      quota: async function () {
        quotaCalls++;
        order.push('start:state');
        await new Promise(function (r) {
          setImmediate(r);
        });
        order.push('end:state');
        warmDone.resolve();
        return [{ tool: 'claude', account: 'acct-a', pool: '7d', used: 42, resetsAt: null, source: 'cached' }];
      },
      loginNotices: function () {
        return [];
      },
    },
  });
  try {
    await warmDone.promise;
    await new Promise(function (r) {
      setImmediate(r);
    });
    assert.deepStrictEqual(order, [
      'start:usage',
      'end:usage',
      'start:pace',
      'end:pace',
      'start:state',
      'end:state',
    ]);
    assert.strictEqual(panelCalls, 1);
    assert.strictEqual(paceCalls, 1);
    assert.strictEqual(quotaCalls, 1);

    clock += 1200;
    const u = await get(ui.url + '/v1/usage');
    const x = await get(ui.url + '/v1/usage?format=xbar');
    const p = await get(ui.url + '/v1/pace');
    const s = await get(ui.url + '/api/state');

    [u, x, p, s].forEach(function (res) {
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers['x-keyflip-snapshot-age-ms'], '1200');
    });
    assert.match(x.type, /text\/plain/);
    assert.match(x.body, /^kf 12%/);
    assert.strictEqual(JSON.parse(s.body).pace.accounts[0].used, 42);
    assert.strictEqual(panelCalls, 1);
    assert.strictEqual(paceCalls, 1);
    assert.strictEqual(quotaCalls, 1);
  } finally {
    await new Promise(function (r) {
      ui.server.close(r);
    });
  }

  let tickPanelCalls = 0;
  const secondRun = deferred();
  let unrefCalled = false;
  let clearCalled = false;
  const periodicUi = await d.serveUi(makeCtx(), {
    port: 0,
    snapshotTtlMs: 25,
    setInterval: function (fn, ms) {
      const handle = setInterval(fn, ms);
      return {
        unref: function () {
          unrefCalled = true;
          handle.unref();
        },
        _handle: handle,
      };
    },
    clearInterval: function (wrapped) {
      clearCalled = true;
      clearInterval(wrapped._handle);
    },
    deps: {
      panel: async function () {
        tickPanelCalls++;
        if (tickPanelCalls >= 2) secondRun.resolve();
        return samplePanel('tick-' + tickPanelCalls);
      },
      pace: async function () {
        return samplePace(10);
      },
      quota: async function () {
        return [];
      },
      loginNotices: function () {
        return [];
      },
    },
  });
  await secondRun.promise;
  await new Promise(function (r) {
    periodicUi.server.close(r);
  });
  assert.strictEqual(unrefCalled, true);
  assert.strictEqual(clearCalled, true);
});
