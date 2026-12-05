// Every request is fulfilled from local static assets or synthetic fixtures.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://milestone-bookmarks.test';
const now = new Date().toISOString();
const canonical = id => id.includes('/')
  ? 'urn:plug-console:typed:record:' + encodeURIComponent(id) : 'plug:///' + id;
const gateId = 'workflow/item/g1';
const scopeKey = name => 'project/' + name;
const oldBeta = 'Legacy Beta';
const typedBeta = canonical('beta');
const workspaceView = 'ui/view/milestones';
const projectView = 'ui/view/project/rollups';
const fields = Object.fromEntries(['assignee', 'owner', 'dueAt', 'startedAt', 'closedAt'].map(key => [key, { type: 'string' }]));
const ontology = {
  types: { issue: { fields }, gate: { fields }, project: {}, milestone: { fields } },
  statuses: { open: { category: 'unstarted' } },
  edge_kinds: { belongs_to: {} },
  scope_types: { project: { node_type: 'project' } },
  scope_relations: { in_project: { edge_kind: 'belongs_to', directed: true,
    source_types: ['issue', 'gate', 'milestone'], target_scope_types: ['project'] } },
};
const typedProject = (name, count) => ({ name: scopeKey(name), displayName: name,
  aliases: ['Legacy ' + name[0].toUpperCase() + name.slice(1)], ontology, count, presence: [] });
const issue = (id, project, title, extra = {}) => ({
  id, project, title, type: 'issue', kind: 'task', status: 'open', cls: 'todo',
  category: 'unstarted', priority: 2, revision: 9, labels: ['milestone:M1'], links: [],
  blockedBy: [], blockedHidden: 0, createdAt: now, lastActivity: now, dueAt: now, ...extra,
});
const rows = (project) => [
  issue('i1', project, 'Selected fixture issue'),
  issue(gateId, project, 'Selected fixture gate', { type: 'gate' }),
];
const snapshot = (version, scopeMode, projects, items) => ({
  version, generatedAt: now, projects, items, feed: [], plug: {
    bootId: 'milestone-bookmarks-fixture', incarnation: 'milestone-ledger', revision: 9,
    status: 'live', scopeMode, contractGeneration: scopeMode === 'typed' ? 1 : 0,
    lastOkAt: now, lastCheckAt: now,
  },
});
const legacy = snapshot(1, 'legacy', [{ name: oldBeta, count: 2, presence: [] }], rows(oldBeta));
const typed = snapshot(2, 'typed', [typedProject('alpha', 1), typedProject('beta', 2)], [
  issue('a1', scopeKey('alpha'), 'Other project issue'), ...rows(scopeKey('beta')),
]);
const shared = snapshot(3, 'typed', [typedProject('alpha', 3), typedProject('beta', 2)], [
  ...typed.items, ...rows(scopeKey('alpha')),
]);
const header = snapshot(4, 'typed', [typedProject('beta', 1)], [
  issue('header', scopeKey('beta'), 'Milestone header fixture', { type: 'milestone', kind: 'milestone', labels: [] }),
]);
const changed = snapshot(5, 'typed', typed.projects, [
  ...typed.items.filter(row => row.id !== gateId).map(row => row.id === 'i1' ? { ...row, labels: ['milestone:M2'] } : row),
  issue('replacement', scopeKey('beta'), 'Unrelated replacement under same label'),
]);

const alias = 'm1-ops/%|#é';
const shipping = 'M1-ops/%|#é · Shipping';
const shippingHeader = issue('shipping', scopeKey('beta'), shipping, {
  type: 'milestone', kind: 'milestone', labels: [],
});
const aliasMember = (id, project, title) => issue(id, project, title, { labels: ['milestone:' + alias] });
const originalMember = aliasMember(gateId, scopeKey('beta'), 'Original alias member');
const joinedMember = issue('m1-base', scopeKey('beta'), 'New M1 member');
const otherAliasMember = aliasMember('alpha-alias', scopeKey('alpha'), 'Other scope alias member');
const headerOnly = snapshot(6, 'typed', [typedProject('beta', 1)], [shippingHeader]);
const oneLabel = snapshot(7, 'typed', [typedProject('beta', 2)], [shippingHeader, originalMember]);
const merged = snapshot(8, 'typed', [typedProject('alpha', 1), typedProject('beta', 3)],
  [shippingHeader, originalMember, joinedMember, otherAliasMember]);
const legacyAlias = snapshot(9, 'legacy', [{ name: oldBeta, count: 2, presence: [] }],
  [shippingHeader, originalMember].map(row => ({ ...row, project: oldBeta })));
const changedAlias = snapshot(10, 'typed', [typedProject('beta', 4)], [
  shippingHeader, { ...originalMember, labels: ['milestone:M1'] }, joinedMember,
  aliasMember('replacement-alias', scopeKey('beta'), 'Replacement alias member'),
]);

const legacyHeaderOnly = snapshot(11, 'legacy', [{ name: oldBeta, count: 1, presence: [] }],
  [{ ...shippingHeader, project: oldBeta }]);
const snapshots = [legacy, typed, shared, header, changed, headerOnly, oneLabel, merged, legacyAlias, changedAlias, legacyHeaderOnly];
const compiledGraphs = JSON.parse(execFileSync('python3', ['-IB', '-c', [
  'import json, runpy, sys',
  'def offline(event, args):',
  '    if event.startswith("socket."): raise RuntimeError("offline fixture")',
  'sys.addaudithook(offline)',
  'graph = runpy.run_path(sys.argv[1])',
  'json.dump([graph[s["plug"]["scopeMode"] + "_domain_graph"](s) for s in json.load(sys.stdin)], sys.stdout)',
].join('\n'), path.join(root, 'graph.py')], { input: JSON.stringify(snapshots) }));
const ui = JSON.parse(readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8'));
const fileTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(() => browser?.close());

async function fixture(t, initial) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  const errors = [];
  t.after(() => assert.deepEqual(errors, []));
  await context.addInitScript(() => {
    window.EventSource = class extends EventTarget { constructor() { super(); window.fixtureStream = this; } };
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && route.request().method() === 'GET') {
      if (url.pathname === '/api/ui-graph') return route.fulfill({ json: ui });
      if (url.pathname === '/api/snapshot') return route.fulfill({ json: initial });
      if (url.pathname === '/api/graph') return route.fulfill({ json: compiledGraphs[snapshots.indexOf(initial)] });
      const file = path.join(root, 'static', url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      if (existsSync(file)) return route.fulfill({ path: file, contentType: fileTypes[path.extname(file)] });
    }
    errors.push('Unexpected request ' + url.href);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(3500);
  page.on('pageerror', error => errors.push(error.message));
  const waitForGraph = () => page.waitForFunction(
    version => window.plugConsole?.graph?.['pl:version'] === version && window.plugConsole.compiled, initial.version);
  return {
    page,
    async open(hash) { await page.goto(origin + '/' + hash); await waitForGraph(); },
    async publish(next) {
      initial = next;
      await page.evaluate(({ version, plug }) => window.fixtureStream.dispatchEvent(
        new MessageEvent('status', { data: JSON.stringify({ version, plug }) })), next);
      await waitForGraph();
    },
  };
}

function milestoneHref(scope, key, view) {
  const query = view ? '?' + new URLSearchParams({ rollupView: view }) : '';
  return '#/m/' + [scope || '-', key].map(encodeURIComponent).join('/') + query;
}
// Reconstruct the opaque IDs emitted by 8977fd2. A row without a primary home
// had an empty cohort and a record partition when its source was a label.
function opaqueLink(view, scope, type, key, { partition, cohort = '', outerScope = scope } = {}) {
  const parts = [view, scope, cohort, type, key];
  if (partition) parts.push(canonical(partition));
  return milestoneHref(outerScope, 'rollup:' + parts.map(encodeURIComponent).join('|'), scope && view);
}
const shown = (page, text) => page.locator('#view').getByText(text, { exact: true });
async function assertMembers(page) {
  assert.equal(await shown(page, 'Selected fixture issue').count(), 1, await page.locator('#view').innerText());
  assert.equal(await shown(page, 'Selected fixture gate').count(), 1);
  assert.equal(await shown(page, 'Other project issue').count(), 0);
}

test('graph#0: a mapped label shortcut opens the selected cohort even when all members are shared', async t => {
  const short = milestoneHref(oldBeta, 'label:m1');
  const warm = await fixture(t, legacy);
  await warm.open(short);
  await assertMembers(warm.page);
  await warm.publish(shared);
  const cold = await fixture(t, shared);
  await cold.open(short);
  for (const browser of [warm, cold]) {
    await assertMembers(browser.page);
    assert.match(new URL(browser.page.url()).hash, /^#\/m\/beta\//);
  }
});

for (const [surface, view, scope] of [['workspace', workspaceView, ''], ['project', projectView, typedBeta]]) {
  test('browser#3: saved typed ' + surface + ' partitions open their current cohort rollup', async t => {
    const current = await fixture(t, typed);
    await current.open(opaqueLink(view, scope, 'label', 'm1', { cohort: typedBeta }));
    await assertMembers(current.page);
    for (const partition of ['i1', gateId]) {
      const saved = await fixture(t, typed);
      await saved.open(opaqueLink(view, scope, 'label', 'm1', { partition }));
      await assertMembers(saved.page);
    }
  });

  test('browser#3: a saved typed ' + surface + ' header opens the same header', async t => {
    const tab = await fixture(t, header);
    await tab.open(opaqueLink(view, scope, 'header', canonical('header')));
    assert.deepEqual(await tab.page.locator('#view h1').allTextContents(), ['Milestone header fixture'],
      await tab.page.locator('#view').innerText());
  });
}

test('browser#3: a stale partition cannot revive a removed record or changed label', async t => {
  const tab = await fixture(t, changed);
  for (const record of ['i1', gateId]) {
    await tab.open(opaqueLink(projectView, typedBeta, 'label', 'm1', { partition: record }));
    await shown(tab.page, 'Not found').waitFor();
  }
});

test('browser#3: a conflicting outer scope cannot open the saved project rollup', async t => {
  const tab = await fixture(t, shared);
  const outerScope = canonical('alpha');
  for (const options of [{ partition: 'i1' }, { cohort: typedBeta }]) {
    await tab.open(opaqueLink(projectView, typedBeta, 'label', 'm1', { ...options, outerScope }));
    await shown(tab.page, 'Not found').waitFor();
  }
});

async function assertMerged(page) {
  assert.deepEqual(await page.locator('#view h1').allTextContents(), [shipping], await page.locator('#view').innerText());
  assert.equal(await shown(page, 'Original alias member').count(), 1);
  assert.equal(await shown(page, 'New M1 member').count(), 1);
  assert.equal(await shown(page, 'Other scope alias member').count(), 0);
}

test('graph#0: a merged encoded label shortcut keeps its selected scope through cutover and reload', async t => {
  const key = 'label:' + alias.toUpperCase();
  const warm = await fixture(t, legacyAlias);
  await warm.open(milestoneHref(oldBeta, key));
  assert.equal(await shown(warm.page, 'Original alias member').count(), 1);
  await warm.publish(merged);
  await assertMerged(warm.page);
  const cold = await fixture(t, merged);
  await cold.open(milestoneHref(oldBeta, key));
  await assertMerged(cold.page);
  // Typed milestone addresses spell the scope by its local ID.
  assert.equal(new URL(cold.page.url()).hash, milestoneHref('beta', key));
  await cold.open(milestoneHref(typedBeta, key));
  await assertMerged(cold.page);
});

test('graph#0: a merged label shortcut without a scope rejects an alias shared by two cohorts', async t => {
  const tab = await fixture(t, merged);
  await tab.open(milestoneHref('', 'label:' + alias));
  assert.equal(await shown(tab.page, 'Not found').count(), 1, await tab.page.locator('#view').innerText());
});

for (const [surface, view, scope, list] of [
  ['workspace', workspaceView, '', '#/milestones'],
  ['project', projectView, typedBeta, '#/p/' + encodeURIComponent(typedBeta) + '/v/project-rollups'],
]) {
  for (const [source, initial] of [['header', headerOnly], ['label', oneLabel]]) {
    test(`browser#3: a saved ${surface} ${source} row resolves after its label buckets merge`, async t => {
      const tab = await fixture(t, initial);
      await tab.open(list);
      const row = tab.page.locator('#view a.mrow').filter({ hasText: shipping });
      const saved = await row.getAttribute('href');
      assert.ok(saved);
      await row.click();
      assert.deepEqual(await tab.page.locator('#view h1').allTextContents(), [shipping]);
      await tab.publish(merged);
      await assertMerged(tab.page);
      const cold = await fixture(t, merged);
      await cold.open(saved);
      await assertMerged(cold.page);
    });
  }

  test(`browser#3: an old encoded ${surface} partition follows a merged alias only while its record still carries it`, async t => {
    const saved = opaqueLink(view, scope, 'label', alias, { partition: gateId });
    const tab = await fixture(t, merged);
    await tab.open(saved);
    await assertMerged(tab.page);
    await tab.publish(changedAlias);
    assert.equal(await shown(tab.page, 'Not found').count(), 1, await tab.page.locator('#view').innerText());
  });
}

test('browser#3: legacy header IDs and parent shortcuts still identify the header after cutover', async t => {
  const old = await fixture(t, legacyHeaderOnly);
  await old.open('#/milestones');
  const row = old.page.locator('#view a.mrow').filter({ hasText: shipping });
  const saved = await row.getAttribute('href');
  assert.ok(saved?.includes('header'));
  await old.open(milestoneHref(oldBeta, 'parent:shipping'));
  assert.deepEqual(await old.page.locator('#view h1').allTextContents(), [shipping]);

  const next = await fixture(t, merged);
  await next.open(saved);
  await assertMerged(next.page);
  await next.open(milestoneHref(oldBeta, 'parent:shipping'));
  await assertMerged(next.page);
});
