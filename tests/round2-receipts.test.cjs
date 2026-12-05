const assert = require('node:assert/strict');
const { test } = require('node:test');
const { now, alpha, secondRecord, item, comment, edit,
  publication, legacyPublication, changeId, fixture } = require('./receipt-browser-fixture.cjs');

test('R2-3 an idle legacy tab preserves another tab’s read receipt on refresh', async t => {
  const reader = await fixture(t, legacyPublication());
  const idle = await reader.openTab();
  await reader.unread(1);
  await idle.unread(1);
  await reader.markRead();
  await idle.page.evaluate(() => {
    window.receiptWrites = 0;
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'plugc.read') window.receiptWrites++;
      return setItem.call(this, key, value);
    };
  });

  await idle.show(legacyPublication(2));
  await (await reader.openTab()).unread(0);
  await idle.unread(0);
  assert.equal(await idle.page.evaluate(() => window.receiptWrites), 0, 'writes on an unchanged receipt publication');
});

test('R2-3 two tabs preserve a mapped receipt through cutover and late backfill', async t => {
  const reader = await fixture(t, legacyPublication());
  const idle = await reader.openTab();
  await reader.markRead();
  await reader.show(publication(3));
  await reader.unread(0, 0);

  // The idle tab renders another legacy publication before it catches up.
  await idle.show(legacyPublication(2));
  await idle.show(publication(3));
  await idle.show(publication(4, { feed: [comment(alpha)] }));
  await (await reader.openTab()).unread(0);
  await idle.unread(0);
});

test('R2-5 a different typed title edit reusing the old revision is unread', async t => {
  const abandoned = publication(4, { feed: [edit(alpha, 'Abandoned title')] });
  const reader = await fixture(t, abandoned);
  await reader.unread(1);
  await reader.markRead();
  await reader.page.close();

  const replacement = publication(1, {
    bootId: 'next-boot', generation: 2, feed: [edit(alpha, 'Replacement title')],
  });
  assert.equal(changeId(abandoned), changeId(replacement), 'both branches reused the same change ID');
  const tab = await reader.openTab(replacement);
  await tab.unread(1);
});

test('R2-5 an opaque legacy receipt cannot survive an observed cohort contraction', async t => {
  const old = legacyPublication();
  const ui = await fixture(t, publication(2, { items: [item(alpha), item(alpha, secondRecord)] }), { saved: {
    read: { since: new Date(now - 86_400_000).toISOString(), ids: {}, events: [changeId(old)] },
    scopeProjection: { mode: 'legacy', incarnation: old.snap.plug.incarnation, generation: 0 },
  } });
  await ui.unread(0, 0);
  // Keep the alias and another mapped member visible while withdrawing the record.
  await ui.show(publication(3, { items: [item(alpha, secondRecord)] }));
  await ui.reload();
  await ui.show(publication(4, { items: [item(alpha), item(alpha, secondRecord)], feed: [comment(alpha)] }));
  await ui.unread(1);
});

test('an identical typed edit stays read when backfill refines its observed time', async t => {
  const first = publication(4, { feed: [edit(alpha, 'Kept title')] });
  const reader = await fixture(t, first);
  await reader.markRead();
  const restarted = { bootId: 'next-boot', generation: 2 };
  await reader.show(publication(1, restarted));
  await reader.reload();
  const refined = publication(2, {
    ...restarted, feed: [{ ...edit(alpha, 'Kept title'), time: new Date(now - 90_000).toISOString() }],
  });
  assert.equal(changeId(first), changeId(refined));
  await reader.show(refined);
  await reader.unread(0);
});

test('R2-5 a pre-fingerprint typed receipt cannot acknowledge a revision-only edit on restart', async t => {
  const first = publication(4, { feed: [edit(alpha, 'Abandoned title')] });
  const id = changeId(first);
  const node = first.graph['@graph'].find(node => node['@id'] === id);
  const replacement = publication(1, {
    bootId: 'next-boot', generation: 2, feed: [edit(alpha, 'Replacement title')],
  });
  assert.equal(id, changeId(replacement));

  const ui = await fixture(t, replacement, { saved: {
    read: {
      since: new Date(now - 86_400_000).toISOString(), ids: {}, events: [id],
      projection: { mode: 'typed', incarnation: first.snap.plug.incarnation, generation: 1 },
      eventFacts: { [id]: {
        nodeId: node['pl:target']['@id'], scopes: [node['pl:scope']['@id']], time: Date.parse(node['pl:time']),
      } },
    },
  } });
  await ui.unread(1);
});
