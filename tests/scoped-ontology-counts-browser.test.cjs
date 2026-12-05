const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { item, ontology, withBoard } = require('./scope-counts-browser-fixture.cjs');

const west = 'project/west', north = 'project/north', east = 'project/east';
const catalogs = { [west]: ontology('completed'), [north]: ontology('completed'), [east]: ontology('active') };
const items = [
  ...[west, north, east].map(scope => item(scope, 'shared', 'Shared issue', { status: 'resolved' })),
  item(west, 'west-only', 'West issue'),
];
const scopeId = key => 'plug:///' + key.split('/')[1];

test('Project badges use the lifecycle of each project list', async () => {
  await withBoard('typed', catalogs, items, '#/issues', async page => {
    const observed = {};
    for (const scope of [west, north, east]) {
      const name = scope.split('/')[1];
      const id = scopeId(scope);
      const badge = page.locator('#sidebar .nav-item').filter({ has: page.locator('.label').getByText(name, { exact: true }) });
      observed[name] = { open: Number(await badge.locator('.count').textContent()) };
      await page.evaluate(id => { location.hash = '#/p/' + encodeURIComponent(id) + '/v/all-issues'; }, id);
      await page.waitForFunction(name => document.querySelector('#sidebar .proj-on .label')?.textContent === name &&
        document.querySelector('#view .topbar .ttl')?.textContent.includes('All issues'), name);
      // The stock All issues list hides terminal rows until Show done is enabled.
      observed[name].visible = await page.locator('#view .row .title').allTextContents();
    }
    assert.deepEqual(observed, {
      west: { open: 1, visible: ['West issue'] },
      north: { open: 0, visible: [] },
      east: { open: 1, visible: ['Shared issue'] },
    });
  });
});

test('Ontology explorer counts shared records in each selected ontology and once per shared shape', async () => {
  await withBoard('typed', catalogs, items, '#/ontology', async page => {
    const observed = {};
    const readIssue = async () => {
      await page.locator('.onto-type[data-val="issue"]').click();
      const resolved = page.locator('.onto-lane').filter({ has: page.getByText('Resolved', { exact: true }) });
      return {
        records: (await page.locator('.onto-type[data-val="issue"] .ot-meta').textContent()).split(' · ')[0],
        count: await resolved.locator('.onto-status').filter({ hasText: 'Resolved' }).locator('.os-n').getAttribute('aria-label'),
        lane: await resolved.locator('h3').textContent(),
      };
    };
    observed.shape = await readIssue();
    for (const scope of [west, north, east]) {
      await page.evaluate(id => { location.hash = '#/p/' + encodeURIComponent(id) + '/ontology'; }, scopeId(scope));
      await page.waitForFunction(id => window.plugConsole.compiled && document.querySelector('.onto')?.dataset.ontology?.includes(encodeURIComponent(id)), scopeId(scope));
      observed[scope] = await readIssue();
    }
    await page.evaluate(id => { location.hash = '#/p/' + encodeURIComponent(id) + '/ontology'; }, scopeId(north));
    await page.waitForFunction(id => document.querySelector('.onto')?.dataset.ontology?.includes(encodeURIComponent(id)), scopeId(north));
    observed.scoped = await readIssue();
    assert.deepEqual(observed, {
      scoped: { records: '1 record', count: '1 record', lane: 'Done' },
      shape: { records: '2 records', count: '1 record', lane: 'Done' },
      [west]: { records: '2 records', count: '1 record', lane: 'Done' },
      [north]: { records: '1 record', count: '1 record', lane: 'Done' },
      [east]: { records: '1 record', count: '1 record', lane: 'Not started' },
    });
  });
});

test('Workspace project badges need only the workspace graph index', async () => {
  const empty = Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['project/empty-' + i, ontology()]));
  const rows = [...items,
    item(north, 'north-done', 'North resolved issue', { status: 'resolved' }),
    item(east, 'east-open', 'East resolved issue', { status: 'resolved' }),
  ];
  await withBoard('typed', { ...catalogs, ...empty }, rows, '#/issues', async page => {
    const observed = {};
    for (const name of ['west', 'north', 'east', 'empty-0']) {
      const badge = page.locator('#sidebar .nav-item').filter({ has: page.locator('.label').getByText(name, { exact: true }) });
      observed[name] = Number(await badge.locator('.count').textContent());
    }
    assert.deepEqual(observed, { west: 1, north: 0, east: 2, 'empty-0': 0 });
    assert.equal(await page.evaluate(() => window.domainIndexBuilds), 1,
      'graph index builds for one workspace publication');
  }, {
    async beforeLoad(page) {
      const compiler = fs.readFileSync(path.join(__dirname, '../static/model/compiler.js'), 'utf8');
      const entry = 'function buildGraphIndex(domain, nodes, edges) {';
      assert.ok(compiler.includes(entry));
      const body = compiler.replace(entry, entry + `
        if (domain?.['pl:version'] != null) window.domainIndexBuilds = (window.domainIndexBuilds ?? 0) + 1;
      `);
      await page.route('**/model/compiler.js', request => request.fulfill({ body, contentType: 'text/javascript' }));
    },
  });
});
