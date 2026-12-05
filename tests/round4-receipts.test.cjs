const assert = require('node:assert/strict');
const { test } = require('node:test');
const { now, legacy, alpha, record, secondRecord, item, comment,
  publication, legacyPublication, changeId, fixture } = require('./receipt-browser-fixture.cjs');

const thirdRecord = 'third-fixture-record';
const namedComment = (project, id, text) => ({ ...comment(project, id), text });
const readAll = tab => tab.page.locator('#view [data-act="read-all"]');
const row = (tab, text) => tab.page.locator('#view .ev').filter({ hasText: text });
const changedIds = state => new Set(state.events);
const deferred = () => Promise.withResolvers();

test('R4-3 a typed Mark as read survives a 503 without another click or stream event', { timeout: 20_000 }, async t => {
  const first = namedComment(alpha, record, 'Older tab comment');
  const other = namedComment(alpha, secondRecord, 'Newer tab comment');
  const v1 = publication(1, { feed: [first] });
  const v2 = publication(2, { items: [item(alpha), item(alpha, secondRecord)], feed: [first, other] });
  const older = await fixture(t, v1);
  const ahead = await older.openTab();
  await ahead.show(v2);
  await row(ahead, 'Newer tab comment').click();
  await row(ahead, 'Newer tab comment').locator('.unread').waitFor({ state: 'detached' });
  const proof = await ahead.readState();
  assert.deepEqual(proof.events, [changeId(v2, secondRecord)]);

  let graphReads = 0;
  const retry = deferred(), releaseRetry = deferred();
  await older.page.route('**/api/graph', async route => {
    if (++graphReads === 1) return route.fulfill({ status: 503, json: { error: 'One synthetic failure' } });
    retry.resolve();
    await releaseRetry.promise;
    return route.fallback();
  });
  try {
    await older.clickMarkRead();
    await retry.promise;
    assert.deepEqual(await older.readState(), proof, 'no intent was written without a coherent graph');
    await older.unread(1);
    releaseRetry.resolve();
    await older.waitForGraph();
    await readAll(older).waitFor({ state: 'detached', timeout: 3000 });
    await readAll(ahead).waitFor({ state: 'detached' });
    await older.unread(0, 2);
    await ahead.unread(0, 2);
    await (await ahead.openTab()).unread(0, 2);
    assert.deepEqual(changedIds(await older.readState()), new Set([changeId(v2), changeId(v2, secondRecord)]));
    assert.equal(graphReads, 2);
  } finally {
    releaseRetry.resolve();
  }
});

test('R4-3 legacy comment marking skips graph catch-up and preserves migrated localStorage facts', async t => {
  const first = namedComment(legacy, record, 'Older tab comment');
  const other = namedComment(legacy, secondRecord, 'Newer tab comment');
  const records = [item(legacy), item(legacy, secondRecord)];
  const v1 = legacyPublication(1, { items: records, feed: [first] });
  const v2 = legacyPublication(2, { items: records, feed: [first, other] });
  const retained = changeId(v2, secondRecord);
  const older = await fixture(t, v1, { saved: { read: {
    since: new Date(now - 86_400_000).toISOString(), ids: {}, events: [retained],
  } } });
  const ahead = await older.openTab();
  await ahead.show(v2);
  const proof = await ahead.readState();
  assert.equal(proof.publication.version, 2);
  assert.ok(proof.eventFacts[retained]);
  let graphReads = 0;
  await older.page.route('**/api/graph', route => {
    graphReads++;
    return route.fulfill({ status: 503, json: { error: 'Graph unavailable' } });
  });
  await older.clickMarkRead();
  await readAll(older).waitFor({ state: 'detached', timeout: 3000 });
  assert.equal(graphReads, 0);
  await readAll(ahead).waitFor({ state: 'detached' });
  await older.unread(0);
  await ahead.unread(0, 2);
  await (await ahead.openTab()).unread(0, 2);
  const saved = await older.readState();
  assert.deepEqual(changedIds(saved), new Set([changeId(v2), retained]));
  assert.deepEqual(saved.eventFacts[retained], proof.eventFacts[retained]);
});

async function pauseReceiptWrite(tab, id) {
  const session = await tab.cdp();
  await session.send('Debugger.enable');
  const paused = deferred();
  session.once('Debugger.paused', paused.resolve);
  await tab.page.evaluate(id => {
    // Stop the actual renderer after the app has decided what to persist.
    // The baseline writes a localStorage blob. A transactional store attempts a put.
    let stopped = false;
    const shouldPause = value => {
      if (stopped || !(value?.read ?? value)?.events?.includes(id)) return false;
      stopped = true;
      return true;
    };
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'plugc.read' && shouldPause(JSON.parse(value))) debugger;
      return write.call(this, key, value);
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...args) {
      if (shouldPause(value)) debugger;
      return put.call(this, value, ...args);
    };
  }, id);
  return { session, paused: paused.promise };
}

for (const { origin, secure } of [
  { origin: 'http://receipt-fixture.test', secure: false },
  { origin: 'http://127.0.0.1:18080', secure: true },
  { origin: 'http://100.64.0.23:18080', secure: false },
]) {
  test('R4-3 simultaneous receipt writes survive at ' + origin, { timeout: 20_000 }, async t => {
    const first = namedComment(alpha, record, 'Older tab comment');
    const fence = namedComment(alpha, secondRecord, 'Fence comment');
    const other = namedComment(alpha, thirdRecord, 'Interleaved comment');
    const options = { items: [item(alpha), item(alpha, secondRecord), item(alpha, thirdRecord)] };
    const v1 = publication(1, { ...options, feed: [first] });
    const v2 = publication(2, { ...options, feed: [first, fence, other] });
    const older = await fixture(t, v1, { origin });
    const ahead = await older.openTab();
    assert.deepEqual(await older.page.evaluate(() => [isSecureContext, !!navigator.locks]), [secure, secure]);
    await ahead.show(v2);
    await row(ahead, 'Fence comment').click();
    await row(ahead, 'Fence comment').locator('.unread').waitFor({ state: 'detached' });
    assert.deepEqual((await ahead.readState()).events, [changeId(v2, secondRecord)]);

    const { session, paused } = await pauseReceiptWrite(older, changeId(v2));
    const click = older.clickMarkRead();
    try {
      const pause = await paused;
      assert.match(pause.callFrames[0].functionName, /(?:setItem|put)/);
      // B executes its click while A is paused between its shared read and write.
      // With transactions B queues behind A; with localStorage B's write finishes now.
      await row(ahead, 'Interleaved comment').evaluate(element => element.click());
      const during = await ahead.readState();
      t.diagnostic(JSON.stringify({ during: during.events, secure, webLocks: secure }));
      await session.send('Debugger.resume');
      await click;
      await older.waitForGraph();
      await older.page.locator('#toast').filter({ hasText: 'Marked' }).waitFor();
      await readAll(ahead).waitFor({ state: 'detached', timeout: 3000 });
      const saved = await ahead.readState();
      assert.deepEqual(changedIds(saved), new Set([record, secondRecord, thirdRecord].map(id => changeId(v2, id))));
      await older.unread(0, 3);
      await ahead.unread(0, 3);
      await (await ahead.openTab()).unread(0, 3);
    } finally {
      await session.detach().catch(() => {});
      await click.catch(() => {});
    }
  });
}

test('R4-3 a blocked IndexedDB open still presents the board', async t => {
  const tab = await fixture(t, legacyPublication(), { init: () => {
    IDBFactory.prototype.open = () => {
      const request = new EventTarget();
      setTimeout(() => request.onblocked?.(), 0);
      return request;
    };
  } });
  await tab.unread(1);
});

test('R4-3 a denied IndexedDB open and denied localStorage still present the unread board', async t => {
  const tab = await fixture(t, legacyPublication(), { init: () => {
    const denied = () => { throw new DOMException('Synthetic storage denial', 'SecurityError'); };
    IDBFactory.prototype.open = denied;
    Storage.prototype.getItem = denied;
    Storage.prototype.setItem = denied;
  } });
  await tab.unread(1);
  await tab.clickMarkRead();
  await tab.page.locator('#toast').filter({ hasText: 'Could not mark' }).waitFor();
  await tab.unread(1);
});

test('R4-3 an aborted receipt write stays unread and sends no peer notification', async t => {
  const v1 = publication(1, { feed: [comment(alpha)] });
  const reader = await fixture(t, v1);
  const peer = await reader.openTab();
  const before = await peer.readState();
  await peer.page.evaluate(() => {
    window.receiptNotifications = 0;
    window.receiptProbe = new BroadcastChannel('plugc.read');
    window.receiptProbe.onmessage = () => window.receiptNotifications++;
    window.addEventListener('storage', event => {
      if (event.key === 'plugc.read') window.receiptNotifications++;
    });
  });
  await reader.page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      request.addEventListener('success', () => this.transaction.abort(), { once: true });
      return request;
    };
  });
  await reader.clickMarkRead();
  await reader.page.locator('#toast').filter({ hasText: 'Could not mark' }).waitFor();
  assert.deepEqual(await reader.readState(), before);
  assert.deepEqual(await peer.readState(), before);
  await reader.unread(1);
  await peer.unread(1);
  await (await peer.openTab()).unread(1);
  assert.equal(await peer.page.evaluate(() => window.receiptNotifications), 0);
});
