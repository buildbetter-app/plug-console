const assert = require('node:assert/strict');
const { test } = require('node:test');
const { alpha, beta, fixture, item, legacy, publication, scope } = require('./receipt-browser-fixture.cjs');

test('A second legacy tab preserves the selected Ontology project through cutover', async t => {
  const other = 'Other Synthetic Project';
  const before = publication(1, {
    mode: 'legacy', generation: 0, projects: [scope(legacy), scope(other)], items: [item(legacy)],
  });
  const after = publication(2, { projects: [scope(alpha, [legacy]), scope(beta, [other])] });
  const oldId = before.graph['@graph'].find(node => node['pl:name'] === legacy)['@id'];
  const mappedId = after.graph['@graph'].find(node => node['pl:scopeKey'] === alpha)['@id'];

  const first = await fixture(t, before);
  // A still-open older console may share saved UI preferences.
  await first.page.evaluate(id => localStorage.setItem('plugc.prefs', JSON.stringify({ ontologyScope: id })), oldId);
  const second = await first.openTab();
  const saved = tab => tab.page.evaluate(() => JSON.parse(localStorage.getItem('plugc.prefs')).ontologyScope);
  assert.equal(await saved(second), oldId);
  await first.show(after);
  assert.equal(await saved(first), mappedId, 'the first tab maps the legacy project');

  await second.show(after);
  const fresh = await first.openTab(after);
  assert.equal(await saved(second), mappedId);
  assert.equal(await saved(fresh), mappedId);
  await fresh.page.evaluate(() => { location.hash = '#/ontology'; });
  await fresh.page.locator('.onto').waitFor();
  assert.equal(await fresh.page.locator('#onto-scope').count(), 0);
});
