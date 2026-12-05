const assert = require('node:assert/strict');
const { test } = require('node:test');
const { fixture, item, comment, legacy, legacyPublication, record, secondRecord } = require('./receipt-browser-fixture.cjs');

test('reselecting an open pre-cutover Peek updates its scope hint in the same history entry', async t => {
  const ids = [record, secondRecord];
  const { page } = await fixture(t, legacyPublication(1, {
    items: ids.map(id => item(legacy, id)),
    feed: ids.map(id => ({ ...comment(legacy, id), text: 'Activity for ' + id })),
  }));
  const row = id => page.locator('#view .ev').filter({ hasText: 'Activity for ' + id });
  const peek = page.locator('#peek.open');
  await row(record).click();
  await peek.waitFor();
  // c021046 wrote only the record id. Keep the previous board entry, as an
  // upgraded tab does when it reloads the new assets at this address.
  await page.evaluate(() => {
    const [path, query] = location.hash.split('?');
    const params = new URLSearchParams(query);
    params.delete('peekScope');
    history.replaceState(history.state, '', path + '?' + params);
  });
  await page.reload();
  await peek.waitFor();
  const length = await page.evaluate(() => history.length);
  await row(record).click();
  assert.ok(new URLSearchParams(page.url().split('?')[1]).get('peekScope'));
  assert.equal(await page.evaluate(() => history.length), length);

  await row(secondRecord).click();
  assert.equal(await page.evaluate(() => history.length), length + 1);
  await page.goBack();
  await page.waitForFunction(id => document.querySelector('#peek.open')?.dataset.id === id, record);
  await page.goBack();
  await peek.waitFor({ state: 'hidden' });
  assert.equal(new URL(page.url()).hash, '#/changes');
});
