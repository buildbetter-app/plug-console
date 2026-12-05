const assert = require('node:assert/strict');
const { test } = require('node:test');
const { legacy, alpha, beta, record, secondRecord, item, comment, edit, scope,
  publication, legacyPublication, changeId, fixture } = require('./receipt-browser-fixture.cjs');

const thirdRecord = 'third-fixture-record';
const namedComment = (project, id, text) => ({ ...comment(project, id), text });
const row = (tab, text) => tab.page.locator('#view .ev').filter({ hasText: text });
const toast = tab => tab.page.locator('#toast');
const markButton = tab => tab.page.locator('#view [data-act="read-all"]');
const legacyAssets = process.env.PC_C021046_STATIC;

function scopeHash({ graph }, key) {
  const node = graph['@graph'].find(node => node['pl:scopeKey'] === key);
  return '#/p/' + encodeURIComponent(node['@id']) + '/changes';
}

async function storedIds(tab) {
  return tab.page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('plugc.receipts', 1);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('receipts').objectStore('receipts').get('shared');
        request.onsuccess = () => resolve(request.result.read.events);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  });
}

test('R5-5 a c021046 tab can mark after IndexedDB has initialized', { skip: !legacyAssets }, async t => {
  const first = namedComment(legacy, record, 'Old build comment');
  const second = namedComment(legacy, secondRecord, 'New build comment');
  const v1 = legacyPublication(1, { items: [item(legacy), item(legacy, secondRecord)], feed: [first, second] });
  const old = await fixture(t, v1, { initialAssets: legacyAssets });
  assert.equal((await old.readState()).projection, undefined);
  const reader = await old.openTab();
  assert.deepEqual(await storedIds(reader), []);
  await row(old, first.text).click();
  await row(reader, first.text).locator('.unread').waitFor({ state: 'detached', timeout: 2500 });
  await (await reader.openTab()).unread(1, 2);
  await reader.markRead();
  await toast(reader).filter({ hasText: 'Marked' }).waitFor();
  assert.deepEqual(new Set(await storedIds(reader)), new Set([changeId(v1), changeId(v1, secondRecord)]));
  await old.reload();
  await old.unread(0, 2);
});

test('R5-5 storage notifications retain both legacy writes through a racing mirror and typed restart', {
  skip: !legacyAssets || !!process.env.PC_FIREFOX_PATH, timeout: 15_000,
}, async t => {
  const comments = [
    namedComment(legacy, record, 'First old writer'),
    namedComment(legacy, secondRecord, 'Second old writer'),
    namedComment(legacy, thirdRecord, 'New writer'),
  ];
  const records = comments.map(({ id }) => item(legacy, id));
  const v1 = legacyPublication(1, { items: records, feed: comments });
  const oldA = await fixture(t, v1, { initialAssets: legacyAssets });
  const oldB = await oldA.openTab(v1, { assets: legacyAssets });
  const reader = await oldA.openTab();
  const session = await reader.cdp();
  await session.send('Debugger.enable');
  const paused = Promise.withResolvers();
  session.once('Debugger.paused', paused.resolve);
  await reader.page.evaluate(id => {
    const write = Storage.prototype.setItem;
    let stopped = false;
    Storage.prototype.setItem = function (key, data) {
      if (!stopped && key === 'plugc.read' && JSON.parse(data).events.includes(id)) {
        stopped = true;
        debugger;
      }
      return write.call(this, key, data);
    };
  }, changeId(v1, thirdRecord));
  try {
    await row(reader, comments[2].text).evaluate(element => element.click());
    await paused.promise;
    await row(oldA, comments[0].text).evaluate(element => element.click());
    assert.deepEqual((await oldA.readState()).events, [changeId(v1)]);
    await row(oldB, comments[1].text).evaluate(element => element.click());
    assert.deepEqual((await oldB.readState()).events, [changeId(v1, secondRecord)]);
    await session.send('Debugger.resume');
    await markButton(reader).waitFor({ state: 'detached', timeout: 2500 });
    const ids = comments.map(({ id }) => changeId(v1, id));
    assert.deepEqual(new Set(await storedIds(reader)), new Set(ids));
    assert.deepEqual(new Set((await reader.readState()).events), new Set(ids));
    await oldB.reload();
    await oldB.unread(0, 3);

    const typed = publication(1, { bootId: 'restart', generation: 1,
      generatedAt: new Date().toISOString(), items: comments.map(({ id }) => item(alpha, id)),
      feed: comments.map(({ id, text }) => namedComment(alpha, id, text)),
    });
    await reader.show(typed);
    await reader.unread(0, 3);
    await (await reader.openTab()).unread(0, 3);
    assert.deepEqual(new Set(await storedIds(reader)), new Set(comments.map(({ id }) => changeId(typed, id))));
  } finally {
    await session.detach().catch(() => {});
  }
});

test('R5-6 a scoped bulk click updates the workspace badge, button and dots together', async t => {
  const v1 = publication(1, {
    projects: [scope(alpha), scope(beta)], items: [item(alpha), item(beta, secondRecord)],
    feed: [comment(alpha), comment(beta, secondRecord)],
  });
  const workspace = await fixture(t, v1);
  const tab = await workspace.openTab(v1, { hash: scopeHash(v1, alpha) });
  const visible = await tab.page.evaluate(() => {
    const badge = () => document.querySelector('.nav-item[href="#/changes"] .count')?.textContent;
    const button = () => document.querySelector('#view [data-act="read-all"]');
    const state = () => [badge(), button()?.textContent ?? null, document.querySelectorAll('#view .ev .unread').length];
    const before = state();
    button().click();
    // Read in the click's task, before IndexedDB can finish in another task.
    return { before, immediate: state(), toast: document.querySelector('#toast').textContent };
  });
  assert.deepEqual(visible.before, ['2', 'Mark 1 as read', 1]);
  assert.deepEqual(visible.immediate, ['1', null, 0]);
  assert.equal(visible.toast, '');
  await toast(tab).filter({ hasText: 'Marked' }).waitFor();
  assert.deepEqual(await storedIds(tab), [changeId(v1)]);
  const other = await tab.openTab(v1, { hash: scopeHash(v1, beta) });
  await other.unread(1);
  assert.equal(await other.page.locator('.nav-item[href="#/changes"] .count').textContent(), '1');
});

test('REG11 opening a legacy feed row immediately marks only that occurrence', async t => {
  const clicked = comment(legacy);
  const v1 = legacyPublication(1, { feed: [clicked, edit(legacy, 'Retitled')] });
  const tab = await fixture(t, v1);
  await tab.unread(2, 2);

  const visible = await row(tab, clicked.text).evaluate(element => {
    element.click();
    return {
      clickedUnread: !!element.querySelector('.unread'),
      remaining: document.querySelectorAll('#view .ev .unread').length,
      button: document.querySelector('#view [data-act="read-all"]')?.textContent,
    };
  });
  assert.deepEqual(visible, { clickedUnread: false, remaining: 1, button: 'Mark 1 as read' });

  const peer = await tab.openTab();
  await peer.unread(1, 2);
  assert.deepEqual(await storedIds(peer), [changeId(v1)]);
});

for (const changed of [false, true]) {
  test('legacy bulk marks ' + (changed ? 'wait for the graph when an edit payload changes' : 'save exact edits without the graph'), async t => {
    const first = namedComment(legacy, record, 'Comment in lagging tab');
    const other = namedComment(legacy, secondRecord, 'Other tab comment');
    const title = { ...edit(legacy, 'Renamed 🌟'), nodeType: 'issue', fieldLabel: 'Title' };
    const records = [item(legacy), item(legacy, secondRecord)];
    const v1 = legacyPublication(1, { items: records, feed: [first, title] });
    const v2 = legacyPublication(2, { items: records, feed: [
      first, changed ? { ...title, to: 'Different title at the same revision' } : title, other,
    ] });
    const ids = ({ graph }) => graph['@graph'].filter(n => n['@type'] === 'pl:Change').map(n => n['@id']);
    assert.deepEqual(ids(v1), ids(v2).slice(0, 2));
    const lagging = await fixture(t, v1);
    const ahead = await lagging.openTab(v2);
    await row(ahead, other.text).click();
    await row(ahead, other.text).locator('.unread').waitFor({ state: 'detached' });

    let graphReads = 0;
    const graphRequested = Promise.withResolvers();
    const release = Promise.withResolvers();
    await lagging.page.route('**/api/graph', async route => {
      graphReads++;
      graphRequested.resolve();
      if (changed) {
        await release.promise;
        return route.fallback();
      }
      return route.fulfill({ status: 503, json: { error: 'Synthetic graph outage' } });
    });
    try {
      await lagging.clickMarkRead();
      if (!changed) {
        await Promise.race([
          toast(lagging).filter({ hasText: 'Marked' }).waitFor(),
          graphRequested.promise.then(() => assert.fail('exact legacy batch requested a graph')),
        ]);
        assert.equal(graphReads, 0);
        assert.deepEqual(new Set(await storedIds(lagging)), new Set(ids(v2)));
        await (await ahead.openTab()).unread(0, 3);
      } else {
        await graphRequested.promise;
        assert.deepEqual(await storedIds(lagging), [changeId(v2, secondRecord)]);
        release.resolve();
        await toast(lagging).filter({ hasText: 'Marked 1 change as read' }).waitFor();
        assert.deepEqual(new Set(await storedIds(lagging)), new Set([changeId(v2), changeId(v2, secondRecord)]));
        await (await ahead.openTab()).unread(1, 3);
      }
    } finally {
      release.resolve();
    }
  });
}

test('R5-5 a pre-cutover c021046 tab can mark after the same ledger is typed', { skip: !legacyAssets }, async t => {
  const first = namedComment(legacy, record, 'Comment read after cutover');
  const second = namedComment(legacy, secondRecord, 'Comment read while typed history is delayed');
  const third = namedComment(legacy, thirdRecord, 'Comment in a moved scope');
  const originalEdit = { ...edit(legacy, 'Before cutover'), fieldLabel: 'Title' };
  const oldItems = [item(legacy), item(legacy, secondRecord), item(legacy, thirdRecord)];
  const oldPub = legacyPublication(1, { items: oldItems, feed: [first, second, third, originalEdit] });
  const old = await fixture(t, oldPub, { initialAssets: legacyAssets });
  const current = await old.openTab();
  const projects = [scope(alpha, [legacy]), scope(beta)];
  const items = [item(alpha), item(alpha, secondRecord), item(beta, thirdRecord)];
  const typedFirst = { ...first, project: alpha, scopeKeys: [alpha] };
  const typedSecond = { ...second, project: alpha, scopeKeys: [alpha] };
  const typedThird = { ...third, project: beta, scopeKeys: [beta] };
  const replacedEdit = { ...originalEdit, project: alpha, scopeKeys: [alpha], to: 'Replaced title' };
  const restored = { ...third, project: alpha, scopeKeys: [alpha] };
  const v2 = publication(2, { projects, items: [item(alpha), item(alpha, secondRecord), item(alpha, thirdRecord)],
    feed: [typedFirst, restored, replacedEdit],
  });
  await current.show(v2);
  await current.unread(3, 3);
  await old.unread(4, 4);

  await row(old, first.text).click();
  await row(current, first.text).locator('.unread').waitFor({ state: 'detached', timeout: 2500 });
  assert.deepEqual(await storedIds(current), [changeId(v2)]);
  // Move the third record out of its original admitted scope before the click.
  await current.show(publication(3, { projects, items, feed: [typedFirst, typedThird, replacedEdit] }));
  await old.clickMarkRead();
  await old.unread(0, 4);
  await current.page.waitForFunction(() => JSON.parse(localStorage.getItem('plugc.read')).projection?.mode === 'typed');
  assert.deepEqual(await storedIds(current), [changeId(v2)], 'the second comment still has no typed event');

  const v3 = publication(1, { bootId: 'typed-restart', generation: 2,
    generatedAt: new Date().toISOString(), projects, items: [item(alpha), item(alpha, secondRecord), item(alpha, thirdRecord)],
    feed: [typedFirst, typedSecond, restored, replacedEdit],
  });
  const cold = await current.openTab(v3);
  await cold.unread(2, 4);
  for (const text of [third.text, 'Renamed from']) {
    assert.equal(await row(cold, text).locator('.unread').count(), 1, text);
  }
  assert.deepEqual(new Set(await storedIds(cold)), new Set([changeId(v3), changeId(v3, secondRecord)]));

  const v4 = publication(2, { bootId: 'typed-restart', incarnation: 'new-ledger', generation: 3,
    projects, items: v3.snap.items, feed: v3.snap.feed,
  });
  await cold.show(v4);
  // Replay a write made by the already-open legacy build on the old ledger.
  await old.page.evaluate(() => localStorage.setItem('plugc.read', JSON.stringify({
    since: new Date(0).toISOString(), ids: {},
    events: [...window.plugConsole.graph['@graph'].filter(n => n['@type'] === 'pl:Change').map(n => n['@id'])],
  })));
  await (await cold.openTab()).unread(4, 4);
  assert.deepEqual(await storedIds(cold), []);
});
