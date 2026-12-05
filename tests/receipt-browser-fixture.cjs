// Intercept every browser request at a synthetic origin. Real console graph
// projections and the Changes view exercise the receipt storage end to end.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, firefox } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const now = Date.now();
const time = new Date(now - 60_000).toISOString();
const legacy = 'Synthetic Legacy';
const alpha = 'project/fixture-alpha';
const beta = 'project/fixture-beta';
const record = 'fixture-record';
const secondRecord = 'second-fixture-record';
const ontology = { scope_types: { project: { node_type: 'project' } } };
const changesUI = fs.readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8');
const fileTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

const item = (project, id = record) => ({
  id, project, title: id, type: 'issue', kind: 'task', status: 'open', cls: 'todo', labels: [], links: [],
  blockedBy: [], blockedHidden: 0, revision: 9, createdAt: time, lastActivity: time,
});
const comment = (project, id = record) => ({
  id, project, kind: 'comment', time, who: 'Fixture', text: 'Déjà lu', scopeKeys: [project],
});
const edit = (project, to, from = 'Previous title') => ({
  id: record, project, kind: 'field', field: 'title', fieldType: 'string', from, to,
  revision: 9, time, scopeKeys: [project],
});
const scope = (name, aliases = []) => ({ name, aliases, ontology, count: 1, presence: [] });
function publication(version, {
  mode = 'typed', generation = 1, bootId = 'first-boot', incarnation = 'fixture-ledger',
  projects = [scope(alpha, [legacy])], items = [item(alpha)], feed = [], status = 'live', generatedAt = time,
} = {}) {
  const snap = { version, generatedAt, projects, items, feed, plug: {
    bootId, incarnation, revision: 9, scopeMode: mode, contractGeneration: generation, status,
    lastOkAt: status === 'live' ? time : null,
  } };
  const graph = JSON.parse(execFileSync('python3', ['-IB', '-c', [
    'import json, runpy, sys',
    'def offline(event, args):',
    '    if event.startswith("socket."): raise RuntimeError("this projection is offline")',
    'sys.addaudithook(offline)',
    'graph = runpy.run_path(sys.argv[1])',
    'snap = json.load(sys.stdin)',
    'json.dump(graph[snap["plug"]["scopeMode"] + "_domain_graph"](snap), sys.stdout)',
  ].join('\n'), path.join(root, 'graph.py')], { input: JSON.stringify(snap) }));
  return { snap, graph };
}
const legacyPublication = (version = 1, options = {}) => publication(version, {
  mode: 'legacy', generation: 0, projects: [scope(legacy)], items: [item(legacy)], feed: [comment(legacy)], ...options,
});
const changeId = ({ graph }, id = record) => graph['@graph'].find(
  node => node['@type'] === 'pl:Change' && node['pl:sourceEvent'].id === id)['@id'];

async function fixture(t, current, { saved, init, initialAssets, origin = 'http://receipt-fixture.test' } = {}) {
  const firefoxPath = process.env.PC_FIREFOX_PATH;
  const browser = firefoxPath
    ? await firefox.launch({ executablePath: firefoxPath })
    : await chromium.launch({
      executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
      args: ['--no-proxy-server', '--disable-extensions', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
    });
  t.after(() => browser.close());
  // Firefox rejects intercepted navigations when offline. The route below
  // supplies every response and aborts any request beyond the fixture.
  const context = await browser.newContext({ offline: !firefoxPath, serviceWorkers: 'block',
    ...(firefoxPath ? { viewport: null } : {}) });
  const errors = [];
  const assetsByPage = new WeakMap();
  if (init) await context.addInitScript(init);
  await context.addInitScript(({ saved }) => {
    window.EventSource = class extends EventTarget { constructor() { super(); window.testStream = this; } };
    if (saved && !localStorage.getItem('plugc.read')) {
      for (const [key, value] of Object.entries(saved)) localStorage.setItem('plugc.' + key, JSON.stringify(value));
    }
  }, { saved });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') {
      errors.push('Unexpected request ' + url.href);
      return route.abort();
    }
    if (url.pathname === '/api/snapshot') return route.fulfill({ json: current.snap });
    if (url.pathname === '/api/issue') return route.fulfill({ status: 503, json: { error: 'Synthetic fixture has no detail endpoint' } });
    if (url.pathname === '/api/graph') return route.fulfill({ json: current.graph });
    if (url.pathname === '/api/ui-graph') return route.fulfill({ contentType: 'application/ld+json', body: changesUI });
    const file = path.join(assetsByPage.get(route.request().frame().page()), url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    if (fs.existsSync(file)) return route.fulfill({ path: file, contentType: fileTypes[path.extname(file)] });
    errors.push('Missing fixture asset ' + url.pathname);
    return route.abort();
  });
  async function openTab(next = current, { assets = path.join(root, 'static'), hash = '#/changes' } = {}) {
    current = next;
    const page = await context.newPage();
    assetsByPage.set(page, assets);
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    const readAll = page.locator('#view [data-act="read-all"]');
    async function waitForGraph() {
      const { snap, graph } = current;
      await page.waitForFunction(({ version, bootId, status }) => {
        const graph = window.plugConsole?.graph;
        return graph?.['pl:version'] === version && graph['pl:freshness']?.bootId === bootId &&
          (status !== 'live' || !!window.plugConsole?.compiled);
      }, { version: graph['pl:version'], bootId: snap.plug.bootId, status: snap.plug.status });
      assert.deepEqual(errors, []);
    }
    await page.goto(origin + '/' + hash);
    await waitForGraph();
    return {
      page, openTab, waitForGraph,
      cdp: () => context.newCDPSession(page),
      async show(next) {
        current = next;
        const { version, plug } = next.snap;
        await page.evaluate(data => window.testStream.dispatchEvent(new MessageEvent('status', { data: JSON.stringify(data) })),
          { version, plug });
        await waitForGraph();
      },
      async reload() { await page.reload(); await waitForGraph(); },
      clickMarkRead: () => readAll.click(),
      async markRead() { await readAll.click(); await readAll.waitFor({ state: 'detached' }); },
      async unread(expected, rows = 1) {
        assert.equal(await page.locator('#view .ev').count(), rows, 'visible change rows');
        assert.equal(await page.locator('#view .ev .unread').count(), expected, 'unread change rows');
        assert.equal(await readAll.count(), expected ? 1 : 0);
        if (expected) assert.equal(await readAll.textContent(), 'Mark ' + expected + ' as read');
      },
      readState: () => page.evaluate(() => JSON.parse(localStorage.getItem('plugc.read'))),
    };
  }
  return openTab(current, { assets: initialAssets });
}

module.exports = { now, time, legacy, alpha, beta, record, secondRecord, item, comment, edit, scope,
  publication, legacyPublication, changeId, fixture };
