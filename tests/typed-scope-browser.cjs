// All requests are intercepted at a synthetic origin. The graph is projected
// from in-memory fixtures by the candidate's Python projection.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..'), origin = 'http://typed-scope.test';
const ui = JSON.parse(fs.readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8'));
const time = new Date().toISOString();
const itemId = 'fixture-issue', oldName = 'Old Workspace';
const typedKey = 'project/immutable-scope', typedId = 'plug:///immutable-scope', typedItem = 'plug:///fixture-issue';
const legacyItem = 'plug://legacy/' + itemId;
const item = (project, title) => ({
  id: itemId, project, title, type: 'issue', kind: 'task', status: 'open', cls: 'todo', category: 'unstarted', priority: 2, revision: 9,
  labels: [], links: [], blockedBy: [], blockedHidden: 0, createdAt: time, lastActivity: time,
});
const event = { id: itemId, kind: 'comment', time, who: 'Fixture', text: 'Déjà vu' };
const oldProject = { name: oldName, count: 1, presence: [], presenceOk: true };
const session = { sessionId: 'fixture-session', title: 'Fixture live session', workingOn: [] };
const ontology = {
  scope_types: { project: { node_type: 'project' } },
  scope_relations: { in_project: { edge_kind: 'belongs_to', directed: true, source_types: ['issue', 'gate'],
    target_scope_types: ['project'], membership: { overlay: { mode: 'from_predicate', property: 'primary', equals: true } } } },
};
const newProjects = [
  { ...oldProject, name: typedKey, displayName: 'Renamed Workspace', aliases: [oldName], ontology,
    presence: [session], presenceAt: time },
  { ...oldProject, name: 'project/empty', displayName: 'Visible Empty Scope', aliases: [], count: 0, ontology },
];
function snapshot(version, mode, generation, items, projects, feed) {
  return { version, generatedAt: time, items, projects, feed, plug: {
    bootId: 'fixture-boot', incarnation: 'same-incarnation', revision: 9, scopeMode: mode, contractGeneration: generation,
    status: 'live', lastOkAt: time, lastCheckAt: time,
  } };
}
const legacy = snapshot(10, 'legacy', 0, [item(oldName, 'Old fixture issue')], [oldProject], [{ ...event, project: oldName }]);
const typed = snapshot(11, 'typed', 1, [
  { ...item(typedKey, 'Typed fixture issue'), readCommand: ['plug', '--scope', typedKey, '--json', 'get', itemId] },
], newProjects, [{ ...event, project: typedKey, scopeKeys: [typedKey] }]);
const projections = JSON.parse(execFileSync('python3', ['-IB', '-c', [
  'import json, runpy, sys',
  'def offline(event, args):',
  '    if event.startswith("socket."): raise RuntimeError("this projection is offline")',
  'sys.addaudithook(offline)',
  'graph = runpy.run_path(sys.argv[1])',
  'legacy, typed = json.load(sys.stdin)',
  'json.dump([graph["legacy_domain_graph"](legacy), graph["typed_domain_graph"](typed)], sys.stdout)',
].join('\n'), path.join(root, 'graph.py')], { input: JSON.stringify([legacy, typed]) }));
const [legacyGraph, projectedTyped] = projections;
const { 'pl:scopeMode': scopeMode, 'pl:contractGeneration': contractGeneration, ...typedGraph } = projectedTyped;
typedGraph['pl:source'] = { scopeMode, contractGeneration };
delete typedGraph['pl:freshness'].scopeMode;
delete typedGraph['pl:freshness'].contractGeneration;
const legacyScope = legacyGraph['@graph'].find(node => node['@type'] === 'pl:Project')['@id'];
const changes = graph => graph['@graph'].filter(node => node['@type'] === 'pl:Change');
const scopePath = (id, tail = '') => '#/p/' + encodeURIComponent(id) + tail;
const fileTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const errors = [], requests = [];
  let current = legacy, graph = legacyGraph, graphHold, detailsHold, oldGraphOnce = false;
  let etag = '"fixture-current"', graphPairEtag, afterGraph, presenceRetry, snapshotHold;
  await context.addInitScript(({ legacyScope, read, time }) => {
    window.EventSource = class extends EventTarget { constructor() { super(); window.testStream = this; } };
    // Simulate a completion already queued at the time of cancellation.
    const original = window.fetch;
    window.fetch = (path, options) => original(path, { ...options, signal: undefined });
    if (!localStorage.getItem('typed-fixture-seeded')) {
      localStorage.setItem('typed-fixture-seeded', 'yes');
      localStorage.setItem('plugc.prefs', JSON.stringify({ ontologyScope: legacyScope, showDone: true }));
      localStorage.setItem('plugc.collapsed', JSON.stringify({ ['r:0|' + legacyScope]: true, 'r:0|unmapped': true, 's:activity': true }));
      localStorage.setItem('plugc.read', JSON.stringify({ since: '2026-01-01', ids: {}, events: [read, 'unmapped-event'] }));
    }
  }, { legacyScope, read: changes(legacyGraph)[0]['@id'], time });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') {
      errors.push('Unexpected request ' + url.pathname);
      return route.abort();
    }
    if (url.pathname === '/api/snapshot') {
      if (snapshotHold) {
        const hold = snapshotHold;
        snapshotHold = null;
        await hold.promise;
      }
      return route.fulfill({ json: current, headers: { etag, 'Plug-Snapshot-ETag': etag } });
    }
    if (url.pathname === '/api/graph') {
      const selected = oldGraphOnce ? { ...legacyGraph, 'pl:version': current.version } : graph;
      const pairEtag = graphPairEtag ?? etag;
      oldGraphOnce = false;
      if (graphHold) {
        const hold = graphHold;
        graphHold = null;
        hold.started.resolve();
        await hold.release.promise;
      }
      afterGraph?.();
      return route.fulfill({ json: selected, headers: { 'Plug-Snapshot-ETag': pairEtag } });
    }
    if (url.pathname === '/api/ui-graph') return route.fulfill({ json: ui });
    if (url.pathname === '/api/issue') {
      const scope = url.searchParams.get('scope'), id = url.searchParams.get('id'), project = url.searchParams.get('project');
      requests.push({ scope, id, project });
      if (detailsHold && id === legacyItem) {
        detailsHold.started.resolve();
        await detailsHold.release.promise;
      }
      const marked = id === typedItem;
      return route.fulfill({ json: { id: itemId, revision: 9, incarnation: 'same-incarnation',
        project: marked ? typedKey : oldName,
        ...(marked ? { scopeNode: typedId, recordId: typedItem, contractGeneration: 1 } : {}),
        comments: [{ time, body: marked ? 'Typed activity is current' : 'Stale legacy activity' }],
      } });
    }
    const file = path.join(root, 'static', url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    if (fs.existsSync(file)) return route.fulfill({ path: file, contentType: fileTypes[path.extname(file)] });
    errors.push('Missing fixture asset ' + url.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  const seen = async text => {
    try { await page.getByText(text, { exact: true }).first().waitFor(); }
    catch (error) { throw new Error(`${page.url()}\n${await page.locator('#view').innerText()}`, { cause: error }); }
  };
  const status = publication => page.evaluate(({ version, plug }) => window.testStream.dispatchEvent(
    new MessageEvent('status', { data: JSON.stringify({ version, plug }) })), publication);
  const hasGraph = (version, scopeMode) => page.waitForFunction(({ version, scopeMode }) => {
    const graph = window.plugConsole?.graph;
    return graph?.['pl:version'] === version && (graph['pl:source']?.scopeMode ?? 'legacy') === scopeMode;
  }, { version, scopeMode });
  try {
    detailsHold = { started: deferred(), release: deferred() };
    await page.goto(origin + scopePath('old-workspace') + '?peek=' + encodeURIComponent(legacyItem));
    await hasGraph(10, 'legacy');
    await detailsHold.started.promise;
    await seen('Old fixture issue');

    const lateGraph = graphHold = { started: deferred(), release: deferred() };
    current = { ...legacy, version: 11 };
    graph = { ...legacyGraph, 'pl:version': 11 };
    await status(current);
    await lateGraph.started.promise;

    current = typed;
    graph = typedGraph;
    oldGraphOnce = true;
    await status(typed);
    await page.waitForFunction(() => window.plugConsole.graph === null && !document.querySelector('#peek').textContent);
    detailsHold.release.resolve();
    lateGraph.release.resolve();
    await hasGraph(11, 'typed');
    await seen('Typed activity is current');
    assert.match(page.url(), /#\/p\/immutable-scope(\/|\?|$)/);
    assert.equal(await page.getByText('Stale legacy activity').count(), 0);
    assert.equal(await page.locator('[data-copy^="plug --scope"]').count(), 1);
    assert.deepEqual(requests, [
      { scope: legacyScope, id: legacyItem, project: null },
      { scope: typedId, id: typedItem, project: null },
    ]);
    const saved = await page.evaluate(() => Object.fromEntries(['prefs', 'collapsed', 'read'].map(key => [key, JSON.parse(localStorage.getItem('plugc.' + key))])));
    assert.deepEqual(saved.prefs, { ontologyScope: typedId, ontologyShape: 0, showDone: true });
    assert.deepEqual(saved.collapsed, { ['r:0|' + typedId]: true, 's:activity': true });
    assert.deepEqual(saved.read.events, [changes(typedGraph)[0]['@id']]);

    await status({ ...legacy, version: 30, plug: { ...legacy.plug, status: 'down', error: 'Late legacy heartbeat' } });
    assert.equal(await page.getByText(/Late legacy heartbeat/).count(), 0);
    await page.goto(origin + scopePath(legacyScope, '/v/all-issues'));
    await page.reload();
    await hasGraph(11, 'typed');
    await seen('Typed fixture issue');
    assert.match(page.url(), /#\/p\/immutable-scope(\/|\?|$)/);
    await page.goto(origin + scopePath('project/empty'));
    await seen('Visible Empty Scope');
    assert.match(page.url(), /#\/p\/empty(\/|\?|$)/);
    await page.goto(origin + scopePath('Renamed Workspace'));
    await page.getByText(/unavailable or ambiguous/).waitFor();

    await page.goto(origin + '/#/v/in-progress');
    await hasGraph(11, 'typed');
    await seen(session.title);
    const expired = { ...typed, projects: typed.projects.map(row => row.name === typedKey
      ? { ...row, presence: [], presenceOk: false } : row) };
    graph = structuredClone(typedGraph);
    const scopeNode = graph['@graph'].find(node => node['@id'] === typedId);
    Object.assign(scopeNode, { 'pl:presence': [], 'pl:presenceOk': false });
    Object.assign(scopeNode['pl:fields'], { presence: [], presenceOk: false });
    etag = '"fixture-before-expiry"';
    graphPairEtag = '"fixture-expired"';
    presenceRetry = deferred();
    let graphRead = false;
    afterGraph = () => {
      current = expired;
      etag = graphPairEtag;
      graphRead = true;
      afterGraph = null;
      snapshotHold = presenceRetry;
    };
    const retryRequested = page.waitForRequest(req => graphRead && req.url() === origin + '/api/snapshot');
    await page.evaluate(version => window.testStream.dispatchEvent(new MessageEvent('snapshot', { data: String(version) })), typed.version);
    await retryRequested;
    assert.equal(await page.getByText(session.title, { exact: true }).count(), 1);
    presenceRetry.resolve();
    await seen('Live sessions could not be checked for every project.');
    assert.equal(await page.getByText(session.title, { exact: true }).count(), 0);
    await hasGraph(11, 'typed');
    graphPairEtag = null;

    current = legacy;
    graph = legacyGraph;
    await page.goto(origin + '/?warm-unmapped=1' + scopePath('old-workspace'));
    await hasGraph(10, 'legacy');
    await seen(oldName);
    current = typed;
    graph = structuredClone(typedGraph);
    graph['@graph'].find(node => node['@id'] === typedId)['pl:legacyNames'] = [];
    graph['@graph'].find(node => node['@id'] === 'plug:///empty')['pl:slug'] = 'old-workspace';
    await status(typed);
    await hasGraph(11, 'typed');
    await page.getByText(/unavailable or ambiguous/).waitFor();
    assert.match(page.url(), new RegExp(encodeURIComponent(legacyScope)));
    assert.deepEqual(errors, []);
    console.log('typed browser PASS (same-incarnation rollover, delayed graph/detail/heartbeat, persistence, bookmarks, empty scope, presence expiring between same-version reads)');
  } finally {
    detailsHold?.release.resolve();
    graphHold?.release.resolve();
    presenceRetry?.resolve();
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
