const assert = require('node:assert/strict');
const { test } = require('node:test');
const { now, legacy, alpha, beta, record, secondRecord, item, comment, scope,
  publication, legacyPublication, changeId, fixture } = require('./receipt-browser-fixture.cjs');

test('inventory#4 translates a legacy receipt after a delayed typed comment and a tab reload', async t => {
  const ui = await fixture(t, legacyPublication());
  await ui.unread(1);
  await ui.markRead();

  await ui.show(publication(2));
  await ui.unread(0, 0);
  await ui.reload();
  const backfilled = publication(3, { feed: [comment(alpha)] });
  await ui.show(backfilled);
  await ui.unread(0);
  assert.deepEqual((await ui.readState()).events, [changeId(backfilled)]);
});

test('fencing#8 keeps an identical canonical receipt across a same-ledger typed restart', async t => {
  const ui = await fixture(t, publication(4, { feed: [comment(alpha)] }));
  await ui.unread(1);
  await ui.markRead();
  const restarted = publication(1, { bootId: 'next-boot', generation: 2, feed: [comment(alpha)] });
  await ui.show(restarted);
  await ui.unread(0);
  assert.deepEqual((await ui.readState()).events, [changeId(restarted)]);
});

test('a typed restart keeps a receipt while its record is visible and history catches up', async t => {
  const ui = await fixture(t, publication(4, { feed: [comment(alpha)] }));
  await ui.markRead();
  const restarted = { bootId: 'next-boot', generation: 2 };
  await ui.show(publication(1, { ...restarted, status: 'starting', projects: [], items: [] }));
  await ui.show(publication(2, restarted));
  await ui.unread(0, 0);
  await ui.reload();
  await ui.show(publication(3, { ...restarted, feed: [comment(alpha)] }));
  await ui.unread(0);
});

test('a cold cutover accepts a stored legacy hash only through the sealed scope mapping', async t => {
  const old = legacyPublication();
  const ui = await fixture(t, publication(2), { saved: {
    read: { since: new Date(now - 86_400_000).toISOString(), ids: {}, events: [changeId(old)] },
    scopeProjection: { mode: 'legacy', incarnation: old.snap.plug.incarnation, generation: 0 },
  } });
  await ui.unread(0, 0);
  await ui.show(publication(3, { feed: [comment(alpha)] }));
  await ui.unread(0);
});

test('a cold cutover carries a ledger-qualified record cutoff through delayed history', async t => {
  const old = legacyPublication();
  const ui = await fixture(t, publication(2), { saved: {
    read: { since: new Date(now - 86_400_000).toISOString(), ids: { [record]: now } },
    scopeProjection: { mode: 'legacy', incarnation: old.snap.plug.incarnation, generation: 0 },
  } });
  await ui.show(publication(3, { feed: [comment(alpha)] }));
  await ui.unread(0);
  await ui.show(publication(4, { feed: [{ ...comment(alpha), time: new Date(now + 1).toISOString() }] }));
  await ui.unread(1);
});

test('a pending legacy receipt is discarded when its mapping or record is revoked', async t => {
  const cases = [
    ['mapping withdrawn', { projects: [scope(alpha)] }],
    ['record withdrawn', { items: [] }],
    ['scope withdrawn', { projects: [scope(beta)], items: [item(beta)] }],
  ];
  for (const [name, revoked] of cases) await t.test(name, async t => {
    const old = legacyPublication();
    const ui = await fixture(t, old);
    await ui.markRead();
    await ui.show(publication(2));
    await ui.show(publication(3, { ...revoked, generation: 2 }));
    assert.equal((await ui.readState()).pendingLegacy, undefined);
    await ui.show(publication(4, { generation: 3, feed: [comment(alpha)] }));
    await ui.unread(1);
  });
});

test('a canonical receipt never follows an occurrence to a newly granted attribution', async t => {
  const ui = await fixture(t, publication(1, { feed: [comment(alpha)] }));
  await ui.markRead();
  const scopes = [scope(alpha, [legacy]), scope(beta)];
  const betaOnly = publication(2, {
    projects: scopes, items: [item(alpha), item(beta)], feed: [comment(beta)],
  });
  await ui.show(betaOnly);
  await ui.unread(1);
  assert.equal(changeId(betaOnly), changeId(publication(3, { feed: [comment(alpha)] })));

  const authorized = publication(3, {
    projects: scopes, items: [item(alpha), item(beta, secondRecord)],
    feed: [comment(alpha), comment(beta, secondRecord)],
  });
  await ui.show(authorized);
  await ui.unread(1, 2);
  await ui.markRead();
  const revoked = publication(4, {
    generation: 2, projects: [scope(beta)], items: [item(beta), item(beta, secondRecord)],
    feed: [comment(beta), comment(beta, secondRecord)],
  });
  await ui.show(revoked);
  await ui.unread(1, 2);
  assert.deepEqual((await ui.readState()).events, [changeId(revoked, secondRecord)]);
});

test('legacy and canonical receipts are both fenced on an incarnation change', async t => {
  const ui = await fixture(t, legacyPublication());
  await ui.markRead();
  await ui.show(publication(2));
  const otherLedger = { incarnation: 'another-ledger', generation: 2, feed: [comment(alpha)] };
  await ui.show(publication(3, otherLedger));
  await ui.unread(1);
  await ui.markRead();
  await ui.show(publication(4, { ...otherLedger, incarnation: 'third-ledger', generation: 3 }));
  await ui.unread(1);
});

test('pending legacy receipts age out with the feed', async t => {
  const ui = await fixture(t, legacyPublication());
  await ui.markRead();
  await ui.show(publication(2));
  assert.ok((await ui.readState()).pendingLegacy);
  await ui.page.clock.setFixedTime(now + 14 * 86_400_000);
  await ui.show(publication(3));
  assert.equal((await ui.readState()).pendingLegacy, undefined);
});
