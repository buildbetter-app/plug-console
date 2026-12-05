const assert = require('node:assert/strict');
const { test } = require('node:test');
const { now, legacy, alpha, beta, record, secondRecord, item, comment, edit, scope,
  publication, legacyPublication, changeId, fixture } = require('./receipt-browser-fixture.cjs');

const namedComment = (project, id, text) => ({ ...comment(project, id), text });
const thirdRecord = 'third-fixture-record';
const toast = tab => tab.page.locator('#toast');
const waitForToast = (tab, text) => toast(tab).filter({ hasText: text }).waitFor();
async function clickEvent(tab, text) {
  const row = tab.page.locator('#view .ev').filter({ hasText: text });
  await row.click();
  await row.locator('.unread').waitFor({ state: 'detached' });
}
const legacySeed = ids => ({ since: new Date(now - 86_400_000).toISOString(), ids: {}, events: ids });

test('R3-3 an older legacy tab saves its click after passive backfill and a concurrent click', async t => {
  const first = namedComment(legacy, record, 'Older tab comment');
  const backfill = namedComment(legacy, secondRecord, 'Backfilled comment');
  const concurrent = namedComment(legacy, thirdRecord, 'Other tab comment');
  const records = [item(legacy), item(legacy, secondRecord), item(legacy, thirdRecord)];
  const v1 = legacyPublication(1, { items: records, feed: [first] });
  const v2 = legacyPublication(2, { items: records, feed: [first, backfill] });
  const v3 = legacyPublication(3, { items: records, feed: [first, backfill, concurrent] });
  const returnedId = changeId(v2, secondRecord);
  const older = await fixture(t, v1, { saved: { read: legacySeed([returnedId]) } });
  const ahead = await older.openTab();
  await ahead.show(v2);
  const newerProof = await ahead.readState();
  assert.equal(newerProof.publication.version, 2);
  assert.deepEqual(newerProof.events, [returnedId]);
  assert.ok(newerProof.eventFacts[returnedId]);

  let releaseSnapshot;
  const gate = new Promise(resolve => { releaseSnapshot = resolve; });
  await older.page.route('**/api/snapshot', async route => {
    await gate;
    await route.fallback();
  });
  try {
    await older.clickMarkRead();
    assert.doesNotMatch(await toast(older).textContent(), /Marked everything as read/, 'success before current evidence was fetched');
    await older.unread(1);
    assert.deepEqual(await older.readState(), newerProof);

    await ahead.show(v3);
    await clickEvent(ahead, 'Other tab comment');
    const concurrentProof = await ahead.readState();
    const otherId = changeId(v3, thirdRecord);
    assert.equal(concurrentProof.publication.version, 3);
    assert.deepEqual(new Set(concurrentProof.events), new Set([returnedId, otherId]));

    releaseSnapshot();
    await waitForToast(older, 'Marked everything as read');
    await older.unread(0);
    await older.show(v3);
    await older.unread(0, 3);
    assert.match(await toast(older).textContent(), /Marked everything as read/);
    const saved = await older.readState();
    assert.deepEqual(new Set(saved.events), new Set([changeId(v3), returnedId, otherId]));
    assert.deepEqual(saved.publication, concurrentProof.publication);
    for (const id of concurrentProof.events) assert.deepEqual(saved.eventFacts[id], concurrentProof.eventFacts[id]);
    await (await ahead.openTab()).unread(0, 3);
  } finally {
    releaseSnapshot();
  }
});

test('R3-3 a lagging typed tab saves the exact event after a newer boot and generation', async t => {
  const old = namedComment(alpha, record, 'Older tab comment');
  const other = namedComment(alpha, secondRecord, 'Other tab comment');
  const v1 = publication(4, { feed: [old] });
  const v2 = publication(1, {
    bootId: 'next-boot', generation: 2, generatedAt: new Date(now).toISOString(),
    items: [item(alpha), item(alpha, secondRecord)], feed: [old, other],
  });
  const older = await fixture(t, v1);
  const ahead = await older.openTab();
  await ahead.show(v2);
  await clickEvent(ahead, 'Other tab comment');
  const proof = await ahead.readState();
  const otherId = changeId(v2, secondRecord);
  assert.deepEqual(proof.events, [otherId]);

  await older.clickMarkRead();
  await older.show(v2);
  await waitForToast(older, 'Marked everything as read');
  await older.unread(0, 2);
  const saved = await older.readState();
  assert.deepEqual(new Set(saved.events), new Set([changeId(v2), otherId]));
  assert.deepEqual(saved.publication, proof.publication);
  assert.deepEqual(saved.projection, proof.projection);
  assert.deepEqual(saved.eventFacts[otherId], proof.eventFacts[otherId]);
  await (await ahead.openTab()).unread(0, 2);
});

test('R3-3 an older legacy click follows the sealed alias only after typed catch-up', async t => {
  const v1 = legacyPublication();
  const v2 = publication(2, { feed: [comment(alpha)] });
  const older = await fixture(t, v1);
  const ahead = await older.openTab();
  await ahead.show(v2);
  const proof = await ahead.readState();
  assert.deepEqual(proof.events, []);

  await older.clickMarkRead();
  await older.show(v2);
  await waitForToast(older, 'Marked everything as read');
  await older.unread(0);
  const saved = await older.readState();
  assert.deepEqual(saved.events, [changeId(v2)]);
  assert.deepEqual(saved.publication, proof.publication);
  assert.deepEqual(saved.projection, proof.projection);
  assert.equal(saved.pendingLegacy, undefined);
});

test('R3-3 a lagging click can acknowledge the exact event without acknowledging a replaced payload or a moved scope', async t => {
  const confirmed = namedComment(alpha, secondRecord, 'Unchanged occurrence');
  const oldAttribution = namedComment(alpha, thirdRecord, 'Moved occurrence');
  const v1 = publication(1, {
    items: [item(alpha), item(alpha, secondRecord), item(alpha, thirdRecord)],
    feed: [edit(alpha, 'Old title'), confirmed, oldAttribution],
  });
  const v2 = publication(2, {
    generation: 2, projects: [scope(alpha, [legacy]), scope(beta)],
    items: [item(alpha), item(alpha, secondRecord), item(beta, thirdRecord)],
    feed: [edit(alpha, 'Different title'), confirmed, namedComment(beta, thirdRecord, 'Moved occurrence')],
  });
  const older = await fixture(t, v1);
  const ahead = await older.openTab();
  await ahead.show(v2);
  const proof = await ahead.readState();
  assert.equal(changeId(v1), changeId(v2), 'title change ID was reused');
  assert.equal(changeId(v1, thirdRecord), changeId(v2, thirdRecord), 'scope changed without changing the ID');

  await older.clickMarkRead();
  await older.show(v2);
  await waitForToast(older, 'Marked 1 change as read');
  await older.unread(2, 3);
  const saved = await older.readState();
  assert.deepEqual(saved.events, [changeId(v2, secondRecord)]);
  assert.deepEqual(saved.publication, proof.publication);
  assert.deepEqual(saved.projection, proof.projection);
  await (await ahead.openTab()).unread(2, 3);
});

test('R3-3 a read intent cannot cross a ledger incarnation', async t => {
  const v1 = publication(1, { feed: [comment(alpha)] });
  const v2 = publication(2, { generation: 2, incarnation: 'other-ledger', feed: [comment(alpha)] });
  const older = await fixture(t, v1);
  const ahead = await older.openTab();
  await ahead.show(v2);
  const proof = await ahead.readState();
  assert.equal(changeId(v1), changeId(v2), 'the new ledger reused the occurrence ID');

  await older.clickMarkRead();
  await older.show(v2);
  await waitForToast(older, 'Could not mark these changes as read');
  await older.unread(1);
  assert.deepEqual(await older.readState(), proof);
});

test('regress:browser#3 unrelated movement preserves only continuously qualified opaque receipts', async t => {
  const v1 = legacyPublication(1, {
    items: [item(legacy), item(legacy, secondRecord), item(legacy, thirdRecord)],
    feed: [comment(legacy), comment(legacy, secondRecord), comment(legacy, thirdRecord)],
  });
  const ui = await fixture(t, publication(2, { items: [item(alpha), item(alpha, secondRecord)] }), { saved: {
    read: legacySeed([changeId(v1), changeId(v1, secondRecord), changeId(v1, thirdRecord)]),
    scopeProjection: { mode: 'legacy', incarnation: v1.snap.plug.incarnation, generation: 0 },
  } });
  await ui.unread(0, 0);

  // A second record leaves its mapped scope. A third arrives only after cutover.
  const projects = [scope(alpha, [legacy]), scope(beta)];
  await ui.show(publication(3, { projects, items: [item(alpha), item(beta, secondRecord), item(alpha, thirdRecord)] }));
  await ui.reload();
  const backfilled = publication(4, {
    projects, items: [item(alpha), item(alpha, secondRecord), item(alpha, thirdRecord)],
    feed: [comment(alpha), comment(alpha, secondRecord), comment(alpha, thirdRecord)],
  });
  await ui.show(backfilled);
  await ui.unread(2, 3);
  assert.deepEqual((await ui.readState()).events, [changeId(backfilled)]);
});
