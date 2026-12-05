// Run with node --test tests/scope-routes-browser.cjs. Every request is fulfilled
// from static assets or synthetic fixtures. No console or Plug server is started.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://scope-routes.test';
const now = new Date().toISOString();
const canonical = name => 'plug:///' + name;
const selector = name => 'project/' + name;
// Typed addresses spell a scope by its local ID and a record by its own ID;
// full node URIs still open (covered by the navigation tests) and normalize.
const readable = token => typeof token === 'string' ? token.replace(/^plug:\/\/\//, '') : token;
const scopePath = (token, prefix = 'p') => '#/' + prefix + '/' + encodeURIComponent(readable(token));
const recordPath = (token, scope) => '#/i/' + encodeURIComponent(readable(token)) +
  (scope === undefined ? '' : '?' + new URLSearchParams({ scope: readable(scope) }));
const ontology = {
  scope_types: { project: { node_type: 'project' } },
  scope_relations: { in_project: { edge_kind: 'belongs_to', directed: true,
    source_types: ['issue'], target_scope_types: ['project'] } },
};
const project = (name, count, alias) => ({
  name: alias ? selector(name) : name, count, presence: [], presenceOk: true,
  ...(alias ? { displayName: name, aliases: [alias], ontology } : {}),
});
const issue = (id, owner, title, extra = {}) => ({
  id, project: owner, title, type: 'issue', kind: 'task', status: 'open',
  cls: 'todo', category: 'unstarted', priority: 2, revision: 9,
  labels: [], links: [], blockedBy: [], blockedHidden: 0, createdAt: now, lastActivity: now,
  ...(owner.startsWith('project/') ? { readCommand: ['plug', '--scope', owner, '--json', 'get', id] } : {}),
  ...extra,
});
function snapshot(version, scopeMode, contractGeneration, projects, items, bootId = 'routes-fixture') {
  return { version, generatedAt: now, projects, items, feed: [], plug: {
    bootId, incarnation: 'routes-ledger', revision: 9, status: 'live',
    scopeMode, contractGeneration, lastOkAt: now, lastCheckAt: now,
  } };
}
const betaName = 'Legacy Beta';
const legacy = snapshot(10, 'legacy', 0, [project(betaName, 1)], [issue('shared', betaName, 'Legacy shared record')]);
const marked = snapshot(11, 'typed', 1, [project('alpha', 2, 'Legacy Alpha'), project('beta', 2, betaName)], [
  issue('shared', selector('alpha'), 'Shared record', { blockedBy: ['alpha-only'], description: 'See beta-only.' }),
  issue('alpha-only', selector('alpha'), 'Alpha prerequisite'),
  issue('shared', selector('beta'), 'Shared record', { blockedBy: ['beta-only'], description: 'See beta-only.' }),
  issue('beta-only', selector('beta'), 'Beta prerequisite'),
]);
const rollback = { ...legacy, version: 1, plug: { ...legacy.plug, bootId: 'routes-restarted' } };
const moved = snapshot(12, 'typed', 1, [project('alpha', 2, 'Legacy Alpha'), project('beta', 1, betaName)],
  marked.items.filter(row => row.id !== 'shared' || row.project !== selector('beta')));
const later = { ...moved, version: 13, plug: { ...moved.plug, revision: 10 },
  items: moved.items.map(row => row.id === 'beta-only' ? { ...row, revision: 10, title: 'Updated Beta prerequisite' } : row) };
const searchLegacy = { ...legacy,
  projects: [...legacy.projects, project('Legacy Alpha', 1)],
  items: [...legacy.items, issue('outside', 'Legacy Alpha', 'Cross-project search record')],
};
const searchTyped = { ...moved, plug: { ...moved.plug, bootId: 'typed-routes-fixture' },
  projects: moved.projects.map(row => row.name === selector('alpha') ? { ...row, count: 3 } : row),
  items: [...moved.items, issue('outside', selector('alpha'), 'Cross-project search record')],
};
const searchAmbiguous = { ...searchTyped,
  projects: [...searchTyped.projects, project('gamma', 1, 'Legacy Gamma')],
  items: [...searchTyped.items, issue('outside', selector('gamma'), 'Cross-project search record')],
};
const [legacyGraph, markedGraph, rollbackGraph, movedGraph, laterGraph, searchLegacyGraph, searchTypedGraph,
  searchAmbiguousGraph] = JSON.parse(execFileSync('python3', ['-IB', '-c', [
  'import json, runpy, sys',
  'def offline(event, args):',
  '    if event.startswith("socket."): raise RuntimeError("offline fixture")',
  'sys.addaudithook(offline)',
  'graph = runpy.run_path(sys.argv[1])',
  'json.dump([graph[s["plug"]["scopeMode"] + "_domain_graph"](s) for s in json.load(sys.stdin)], sys.stdout)',
].join('\n'), path.join(root, 'graph.py')], { input: JSON.stringify([
  legacy, marked, rollback, moved, later, searchLegacy, searchTyped, searchAmbiguous,
]) }));
const legacyBeta = legacyGraph['@graph'].find(node => node['@type'] === 'pl:Project')['@id'];
const beta = canonical('beta'), alpha = canonical('alpha'), shared = canonical('shared');
const legacyAlpha = searchLegacyGraph['@graph'].find(node => node['pl:name'] === 'Legacy Alpha')['@id'];
const outside = canonical('outside'), legacyOutside = 'plug://legacy/outside';
const legacyBoard = scopePath('legacy-beta') + '/v/all-issues';
const oldPeek = id => legacyBoard + '?' + new URLSearchParams({ peek: id, showDone: 'true' });
const crossProjectTitle = 'Cross-project search record';
const betaBoard = scopePath(beta) + '/v/all-issues';
const unavailable = 'This record no longer belongs to beta.';
const ui = JSON.parse(readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8'));
const fileTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(() => browser?.close());

async function fixture(t, { initial = marked, graph = markedGraph, template, workspaceHref } = {}) {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  t.after(() => context.close());
  const config = structuredClone(ui);
  if (template) config['@graph'].find(node => node['ui:hrefTemplate'] === '/p/{slug}')['ui:hrefTemplate'] = template;
  if (workspaceHref) config['@graph'].find(node => node['ui:href'] === '/issues')['ui:href'] = workspaceHref;
  const requests = [], errors = [];
  await context.addInitScript(() => {
    window.EventSource = class extends EventTarget { constructor() { super(); window.fixtureStream = this; } };
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { window.copiedText = text; } } });
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') {
      errors.push('Unexpected request ' + url.pathname);
      return route.abort();
    }
    if (url.pathname === '/api/ui-graph') return route.fulfill({ json: config });
    if (url.pathname === '/api/snapshot') return route.fulfill({ json: initial });
    if (url.pathname === '/api/graph') return route.fulfill({ json: graph });
    if (url.pathname === '/api/issue') {
      const scope = url.searchParams.get('scope'), id = url.searchParams.get('id');
      requests.push([scope, id]);
      const scopeNode = graph['@graph'].find(node => node['@id'] === scope);
      const owner = scopeNode?.['pl:scopeKey'] ?? scopeNode?.['pl:name'];
      const item = initial.items.find(row => row.project === owner && id ===
        (initial.plug.scopeMode === 'typed' ? canonical(row.id) : 'plug://legacy/' + row.id));
      if (!item) return route.fulfill({ status: 404, json: { error: 'Outside fixture scope' } });
      return route.fulfill({ json: {
        id: item.id, revision: 9, incarnation: initial.plug.incarnation, project: owner,
        scopeNode: scope, recordId: id, contractGeneration: initial.plug.contractGeneration,
        comments: [{ time: now, body: 'Activity from ' + owner }],
      } });
    }
    const file = path.join(root, 'static', url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
    if (existsSync(file)) return route.fulfill({ path: file, contentType: fileTypes[path.extname(file)] });
    errors.push('Missing asset ' + url.pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(2500);
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const waitForGraph = () => page.waitForFunction(({ version, bootId }) => {
    const published = window.plugConsole?.graph;
    return published?.['pl:version'] === version && published['pl:freshness']?.bootId === bootId;
  }, { version: initial.version, bootId: initial.plug.bootId });
  return {
    page, requests,
    async open(hash, search = '') { await page.goto(origin + '/' + search + hash); await waitForGraph(); },
    async publish(snapshot, nextGraph) {
      initial = snapshot; graph = nextGraph;
      await page.evaluate(({ version, plug }) => {
        window.fixtureStream.dispatchEvent(new MessageEvent('snapshot', { data: String(version) }));
        window.fixtureStream.dispatchEvent(new MessageEvent('status', { data: JSON.stringify({ version, plug }) }));
      }, snapshot);
      await waitForGraph();
    },
    async heartbeat() {
      await page.evaluate(({ version, plug }) => window.fixtureStream.dispatchEvent(
        new MessageEvent('status', { data: JSON.stringify({ version, plug }) })), initial);
    },
  };
}

test('graph#2: Peek copies the selected scoped command', async t => {
  const { page, open, requests } = await fixture(t);
  await open(scopePath(beta) + '/v/all-issues?peek=' + encodeURIComponent(shared));
  await page.locator('#peek').getByText('Activity from project/beta', { exact: true }).waitFor();
  assert.deepEqual(requests, [[beta, shared]]);
  await page.getByRole('button', { name: 'Copy plug command' }).click();
  assert.equal(await page.evaluate(() => window.copiedText), 'plug --scope project/beta --json get shared');
});

test('graph#2: full-page links preserve the Peek scope on a fresh load', async t => {
  const { page, open, requests } = await fixture(t);
  await open(scopePath(beta) + '/v/all-issues?peek=' + encodeURIComponent(shared));
  await page.locator('#peek').getByText('Activity from project/beta', { exact: true }).waitFor();
  const links = page.locator('#peek').getByRole('link', { name: 'Open full page' });
  const href = await links.first().getAttribute('href');
  assert.deepEqual(await links.evaluateAll(links => links.map(link => link.getAttribute('href'))),
    [recordPath(shared, beta), recordPath(shared, beta)]);
  await open(href, '?cold-detail');
  await page.locator('#view').getByText('Activity from project/beta', { exact: true }).waitFor();
  await page.locator('#view').getByText('Beta prerequisite', { exact: true }).waitFor();
  assert.equal(await page.getByText('Alpha prerequisite', { exact: true }).count(), 0);
  assert.deepEqual(requests, [[beta, shared], [beta, shared]]);
});

test('graph#2: an old ID-only Peek on a typed board pins the board after a record moves', async t => {
  const { page, open, requests } = await fixture(t, { initial: moved, graph: movedGraph });
  await open(betaBoard + '?' + new URLSearchParams({ peek: shared, showDone: 'true' }));
  const hash = new URL(page.url()).hash;
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query);
  const surface = page.locator('#peek');
  const text = await surface.innerText();
  t.diagnostic(JSON.stringify({ hash, requests, text: text.slice(0, 95) }));
  assert.equal(path, betaBoard);
  assert.equal(params.get('peekScope'), readable(beta));
  assert.equal(params.get('showDone'), 'true');
  assert.equal(await surface.getByRole('alert').innerText(), unavailable);
  assert.deepEqual(requests, []);
  await page.keyboard.press('o');
  assert.equal(new URL(page.url()).hash, hash);
  await surface.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(new URL(page.url()).hash, betaBoard + '?showDone=true');
});

test('graph#2: an ID-only workspace Peek still finds the readable project', async t => {
  const { page, open, requests } = await fixture(t, { initial: moved, graph: movedGraph });
  await open('#/issues?' + new URLSearchParams({ peek: shared }));
  const surface = page.locator('#peek');
  await surface.getByText('Activity from project/alpha', { exact: true }).waitFor();
  assert.deepEqual(requests, [[alpha, shared]]);
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('peekScope'), readable(alpha));
});

test('graph#2: a legacy board selection keeps its mapped scope when the record moves at cutover', async t => {
  const { page, open, publish, requests } = await fixture(t, { initial: legacy, graph: legacyGraph });
  const surface = page.locator('#peek');
  await open('#/p/legacy-beta/v/all-issues');
  await page.locator('#view .row').getByText('Legacy shared record', { exact: true }).click();
  await surface.getByText('Activity from Legacy Beta', { exact: true }).waitFor();
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('peekScope'), readable(legacyBeta));
  assert.deepEqual(requests, [[legacyBeta, 'plug://legacy/shared']]);

  await publish(moved, movedGraph);
  const hash = new URL(page.url()).hash;
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query);
  const text = await surface.innerText();
  t.diagnostic(JSON.stringify({ hash, requests, text: text.slice(0, 95) }));
  assert.equal(path, betaBoard);
  assert.equal(params.get('peekScope'), readable(beta));
  assert.equal(params.get('peek'), readable(shared));
  assert.equal(await surface.getByRole('alert').innerText(), unavailable);
  assert.deepEqual(requests, [[legacyBeta, 'plug://legacy/shared']]);
});

async function pickSearch(page) {
  await page.locator('[data-act="palette"]').click();
  await page.locator('#pal-input').fill(crossProjectTitle);
  await page.locator('#pal-list').getByText(crossProjectTitle, { exact: true }).click();
}

for (const warm of [true, false]) {
  test('R4-4: historical cross-project Search bookmark opens its project in a ' +
    (warm ? 'warm' : 'cold') + ' tab', async t => {
    const { page, open, publish, requests } = await fixture(t, warm
      ? { initial: searchLegacy, graph: searchLegacyGraph }
      : { initial: searchTyped, graph: searchTypedGraph });
    const surface = page.locator('#peek');
    await open(oldPeek(legacyOutside));
    if (warm) {
      await surface.getByText('Activity from Legacy Alpha', { exact: true }).waitFor();
      assert.deepEqual(requests, [[legacyAlpha, legacyOutside]]);
      await publish(searchTyped, searchTypedGraph);
    }
    const [path, query] = new URL(page.url()).hash.split('?');
    const params = new URLSearchParams(query);
    assert.equal(path, betaBoard);
    assert.equal(params.get('peek'), readable(outside));
    assert.equal(params.get('peekScope'), readable(alpha));
    assert.equal(params.get('showDone'), 'true');
    await surface.getByText('Activity from project/alpha', { exact: true }).waitFor();
    assert.equal(await surface.locator('[data-peek-unavailable]').count(), 0);
    assert.equal(await surface.getByRole('link', { name: 'Open full page' }).first().getAttribute('href'),
      recordPath(outside, alpha));
    await page.locator('#view').getByText('Beta prerequisite', { exact: true }).waitFor();
    assert.equal(await page.locator('#view').getByText(crossProjectTitle, { exact: true }).count(), 0);
    assert.deepEqual(requests, warm ? [[legacyAlpha, legacyOutside], [alpha, outside]] : [[alpha, outside]]);
  });
}

test('R4-4: a new legacy Search bookmark carries its selected project through warm and cold cutover', async t => {
  const warm = await fixture(t, { initial: searchLegacy, graph: searchLegacyGraph });
  await warm.open(legacyBoard);
  await pickSearch(warm.page);
  await warm.page.locator('#peek').getByText('Activity from Legacy Alpha', { exact: true }).waitFor();
  const bookmark = new URL(warm.page.url()).hash;
  assert.equal(new URLSearchParams(bookmark.split('?')[1]).get('peekScope'), readable(legacyAlpha));
  assert.deepEqual(warm.requests, [[legacyAlpha, legacyOutside]]);
  await warm.publish(searchTyped, searchTypedGraph);
  const cold = await fixture(t, { initial: searchTyped, graph: searchTypedGraph });
  await cold.open(bookmark);
  for (const { page } of [warm, cold]) {
    const surface = page.locator('#peek');
    await surface.getByText('Activity from project/alpha', { exact: true }).waitFor();
    const [path, query] = new URL(page.url()).hash.split('?');
    assert.equal(path, betaBoard);
    assert.equal(new URLSearchParams(query).get('peekScope'), readable(alpha));
    assert.equal(await surface.locator('[data-peek-unavailable]').count(), 0);
  }
  assert.deepEqual(warm.requests, [[legacyAlpha, legacyOutside], [alpha, outside]]);
  assert.deepEqual(cold.requests, [[alpha, outside]]);
});

test('R4-4: a historical scoped bookmark waits for a unique admitted destination', async t => {
  const { page, open, publish, requests } = await fixture(t, { initial: searchAmbiguous, graph: searchAmbiguousGraph });
  const surface = page.locator('#peek');
  for (const id of [legacyOutside, 'plug://legacy/removed']) {
    await open(oldPeek(id));
    const params = new URLSearchParams(new URL(page.url()).hash.split('?')[1]);
    assert.equal(params.get('peekScope'), null);
    assert.equal(await surface.getByRole('link').count(), 0);
    const url = page.url();
    await page.keyboard.press('o');
    assert.equal(page.url(), url);
    assert.deepEqual(requests, []);
  }

  await open(oldPeek(legacyOutside));
  const next = { ...searchTyped, version: 13 };
  await publish(next, { ...searchTypedGraph, 'pl:version': next.version });
  await surface.getByText('Activity from project/alpha', { exact: true }).waitFor();
  assert.equal(await surface.locator('[data-peek-unavailable]').count(), 0);
  assert.deepEqual(requests, [[alpha, outside]]);
});

test('R4-4: only an explicit legacy project can fence an indistinguishable moved bookmark', async t => {
  const { page, open, requests } = await fixture(t, { initial: moved, graph: movedGraph });
  const surface = page.locator('#peek');
  const bookmark = oldPeek('plug://legacy/shared');
  await open(bookmark + '&' + new URLSearchParams({ peekScope: legacyBeta }));
  assert.equal(await surface.getByRole('alert').innerText(), unavailable);
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('peekScope'), readable(beta));
  assert.deepEqual(requests, []);

  await open(bookmark);
  assert.equal(new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('peekScope'), readable(alpha));
  await surface.getByText('Activity from project/alpha', { exact: true }).waitFor();
  assert.deepEqual(requests, [[alpha, shared]]);
});

test('R4-4: fresh typed Search opens its readable project from another board', async t => {
  const { page, open, requests } = await fixture(t, { initial: searchTyped, graph: searchTypedGraph });
  await open(betaBoard);
  await pickSearch(page);
  await page.locator('#peek').getByText('Activity from project/alpha', { exact: true }).waitFor();
  assert.deepEqual(requests, [[alpha, outside]]);
});

test('graph#2: a scoped full page reports lost membership after a move', async t => {
  const { page, open, publish, requests } = await fixture(t);
  const href = recordPath(shared, beta);
  const view = page.locator('#view');
  await open(href);
  await view.getByText('Activity from project/beta', { exact: true }).waitFor();
  await publish(moved, movedGraph);
  const text = await view.innerText();
  t.diagnostic(JSON.stringify({ text, requests }));
  assert.match(text, /This record no longer belongs to beta\./);
  assert.equal(new URL(page.url()).hash, href);
  assert.deepEqual(requests, [[beta, shared]]);
  await open(href, '?cold-after-move');
  assert.match(await view.innerText(), /This record no longer belongs to beta\./);
  assert.deepEqual(requests, [[beta, shared]]);
});

test('browser#5: moving a focused Peek record moves focus to Close', async t => {
  const { page, open, publish } = await fixture(t);
  const surface = page.locator('#peek');
  await open(betaBoard + '?' + new URLSearchParams({ peek: shared, peekScope: beta }));
  await surface.getByText('Activity from project/beta', { exact: true }).waitFor();
  const blocker = surface.getByRole('link', { name: /Beta prerequisite/ }).first();
  await blocker.focus();
  assert.equal(await blocker.evaluate(el => el === document.activeElement), true);

  await publish(moved, movedGraph);
  await surface.getByRole('alert').waitFor();
  const focus = await page.evaluate(() => document.activeElement.outerHTML.slice(0, 160));
  t.diagnostic(focus);
  const close = surface.getByRole('button', { name: 'Close', exact: true });
  assert.equal(await close.evaluate(el => el === document.activeElement), true);
  await publish(later, laterGraph);
  assert.equal(await close.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(new URL(page.url()).hash, betaBoard);
});

test('browser#5: unrelated publications and a heartbeat keep the original Peek alert', async t => {
  const { page, open, publish, heartbeat, requests } = await fixture(t);
  const surface = page.locator('#peek');
  await open(betaBoard + '?' + new URLSearchParams({ peek: shared, peekScope: beta }));
  await surface.getByText('Activity from project/beta', { exact: true }).waitFor();
  const boardControl = page.locator('#view #filter');
  await boardControl.focus();
  await page.evaluate(expected => {
    window.peekAlerts = [];
    new MutationObserver(records => {
      for (const record of records) for (const node of record.addedNodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const alerts = [...node.querySelectorAll('[role="alert"]')];
        if (node.matches('[role="alert"]')) alerts.push(node);
        window.peekAlerts.push(...alerts.filter(alert => alert.textContent.trim() === expected));
      }
    }).observe(document.querySelector('#peek'), { childList: true, subtree: true });
  }, unavailable);

  await publish(moved, movedGraph);
  const alert = surface.getByRole('alert');
  assert.equal(await alert.innerText(), unavailable);
  const afterMove = await page.evaluate(() => window.peekAlerts.length);
  assert.equal(await boardControl.evaluate(el => el === document.activeElement), true);
  await publish(later, laterGraph);
  await heartbeat();
  assert.equal(await boardControl.evaluate(el => el === document.activeElement), true);
  const observed = await alert.evaluate(el => ({
    count: window.peekAlerts.length, sameNode: el === window.peekAlerts[0],
  }));
  t.diagnostic(JSON.stringify({ afterMove, ...observed, requests }));
  assert.equal(afterMove, 1);
  assert.deepEqual(observed, { count: 1, sameNode: true });
  assert.deepEqual(requests, [[beta, shared]]);
});

test('graph#2: keyboard navigation and detail relation links preserve scope', async t => {
  const { page, open, requests } = await fixture(t);
  await open(scopePath(beta) + '/v/all-issues');
  await page.locator('#view [data-nav="' + shared + '"]').focus();
  await page.keyboard.press('o');
  assert.equal(new URL(page.url()).hash, recordPath(shared, beta));
  await page.locator('#view').getByText('Activity from project/beta', { exact: true }).waitFor();
  const blocker = page.locator('#view').getByRole('link', { name: /Beta prerequisite/ });
  assert.equal(await blocker.getAttribute('href'), recordPath(canonical('beta-only'), beta));
  assert.equal(await page.locator('#view .prose .ref[data-open="beta-only"]').getAttribute('href'),
    recordPath(canonical('beta-only'), beta));
  await blocker.click();
  assert.equal(new URL(page.url()).hash, recordPath(canonical('beta-only'), beta));
  await page.locator('#view').getByText('Activity from project/beta', { exact: true }).waitFor();
  assert.deepEqual(requests, [[beta, shared], [beta, canonical('beta-only')]]);
});

test('graph#2: an explicit unavailable or nonmember scope never fetches another scope', async t => {
  const { page, open, requests } = await fixture(t);
  for (const hash of [beta, canonical('missing'), '', 'Legacy Beta'].map(scope => recordPath(canonical('alpha-only'), scope))
    .concat(recordPath(canonical('alpha-only'), alpha) + '&scope=' + encodeURIComponent(beta))) {
    // Alpha-only belongs to Alpha, so even a published Beta alias is not valid.
    await open(hash);
    assert.equal(await page.locator('#view').getByText('Not found', { exact: true }).count() > 0, true);
    assert.equal(await page.getByText('Alpha prerequisite', { exact: true }).count(), 0);
    assert.deepEqual(requests, []);
  }
});

test('fencing#9: custom bookmarks survive delayed rediscovery of the rolled-back scope', async t => {
  const { page, open, publish } = await fixture(t, { initial: legacy, graph: legacyGraph, template: '/teams/{slug}' });
  const original = scopePath('legacy-beta', 'teams');
  await open(original);
  assert.equal(await page.locator('#view').getByText('Not found', { exact: true }).count(), 0);
  await publish(marked, markedGraph);
  assert.equal(new URL(page.url()).hash, scopePath(beta, 'teams'));
  const empty = { ...rollback, projects: [], items: [] };
  await publish(empty, { ...rollbackGraph, '@graph': [] });
  assert.equal(new URL(page.url()).hash, scopePath(beta, 'teams'));
  assert.equal(await page.locator('#view').getByText('Not found', { exact: true }).count() > 0, true);
  await publish({ ...rollback, version: 2 }, { ...rollbackGraph, 'pl:version': 2 });
  assert.equal(new URL(page.url()).hash, original);
  assert.equal(await page.locator('#view').getByText('Not found', { exact: true }).count(), 0);
});

test('fencing#9: rewritten bookmarks recover on warm rollback and rollback with a new boot', async t => {
  for (const next of [{ ...legacy, version: 12, plug: { ...legacy.plug, contractGeneration: 2 } }, rollback]) {
    await t.test('boot ' + next.plug.bootId, async sub => {
      const { page, open, publish } = await fixture(sub, { initial: legacy, graph: legacyGraph });
      await open(scopePath('legacy-beta') + '/v/all-issues?showDone=true');
      await page.getByText('Legacy shared record', { exact: true }).waitFor();
      await publish(marked, markedGraph);
      await page.getByText('Shared record', { exact: true }).waitFor();
      assert.match(new URL(page.url()).hash, /^#\/p\/beta\//);
      const nextGraph = next === rollback ? rollbackGraph : { ...legacyGraph, 'pl:version': next.version,
        'pl:contractGeneration': next.plug.contractGeneration, 'pl:freshness': { ...legacyGraph['pl:freshness'],
          contractGeneration: next.plug.contractGeneration } };
      await publish(next, nextGraph);
      assert.equal(await page.getByText('Legacy shared record', { exact: true }).count(), 1);
      assert.match(new URL(page.url()).hash, /showDone=true/);
    });
  }
});

test('graph#5: cold custom scope bookmarks canonicalize mapped names, slugs and IDs', async t => {
  const { page, open } = await fixture(t, { template: '/teams/{slug}' });
  for (const token of [betaName, 'legacy-beta', legacyBeta]) {
    await open(scopePath(token, 'teams'), '?cold=' + encodeURIComponent(token));
    assert.equal(new URL(page.url()).hash, scopePath(beta, 'teams'));
    assert.equal(await page.locator('#view').getByText('Not found', { exact: true }).count(), 0);
  }
});

test('graph#5: ambiguous custom aliases stay unresolved and canonical entries still work', async t => {
  const graph = structuredClone(markedGraph);
  for (const node of graph['@graph'].filter(node => [alpha, beta].includes(node['@id']))) {
    node['pl:legacyNames'] = ['Colliding Name'];
  }
  const { page, open } = await fixture(t, { graph, template: '/teams/{slug}' });
  const ambiguous = scopePath('colliding-name', 'teams');
  await open(ambiguous);
  assert.equal(new URL(page.url()).hash, ambiguous);
  assert.equal(await page.locator('#view').getByText('Not found', { exact: true }).count() > 0, true);
  await open(scopePath(beta, 'teams'));
  assert.equal(await page.locator('#view').getByText('Not found', { exact: true }).count(), 0);
});

test('graph#5: a declared workspace path owns a colliding staged alias', async t => {
  const { page, open } = await fixture(t, { template: '/teams/{slug}', workspaceHref: '/teams/legacy-beta' });
  await open(scopePath('legacy-beta', 'teams'));
  assert.equal(new URL(page.url()).hash, scopePath('legacy-beta', 'teams'));
  await page.locator('#view').getByText('Alpha prerequisite', { exact: true }).waitFor();
  await page.locator('#view').getByText('Beta prerequisite', { exact: true }).waitFor();
});
