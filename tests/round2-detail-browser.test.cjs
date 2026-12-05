// Synthetic graph snapshots and intercepted requests exercise the real browser app.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://round2-detail.test';
const now = new Date().toISOString();
const canonical = name => 'plug:///' + name;
const [alpha, beta, shared] = ['alpha', 'beta', 'shared'].map(canonical);
const local = uri => uri.replace(/^plug:\/\/\//, '');
const board = '#/p/' + encodeURIComponent(local(beta)) + '/v/all-issues';
const peekQuery = '?peek=' + encodeURIComponent(shared);
const recordPath = (id, scope) => '#/i/' + encodeURIComponent(local(id)) + '?' + new URLSearchParams({ scope: local(scope) });
const ontology = {
  scope_types: { project: { node_type: 'project' } },
  scope_relations: { in_project: { edge_kind: 'belongs_to', directed: true,
    source_types: ['issue'], target_scope_types: ['project'] } },
};
const project = name => ({
  name: 'project/' + name.toLowerCase(), displayName: name, count: 2, presence: [], presenceOk: true, ontology,
});
const issue = (id, scope, title, blockedBy) => ({
  id, project: scope, title, type: 'issue', kind: 'task', status: 'open', cls: 'todo',
  category: 'unstarted', priority: 2, revision: 9, labels: [], links: [], blockedBy, blockedHidden: 0,
  createdAt: now, lastActivity: now, readCommand: ['plug', '--scope', scope, '--json', 'get', id],
});
const live = { bootId: 'fixture-boot', incarnation: 'fixture-ledger', revision: 9, status: 'live',
  contractGeneration: 1, lastOkAt: now, lastCheckAt: now, assetBuild: 'fixture-v1' };
const typed = {
  version: 1, generatedAt: now, feed: [], plug: { ...live, scopeMode: 'typed' },
  projects: ['Alpha', 'Beta'].map(project),
  items: [
    issue('shared', 'project/alpha', 'Shared issue', ['alpha-only']),
    issue('alpha-only', 'project/alpha', 'Alpha prerequisite', ['shared']),
    issue('shared', 'project/beta', 'Shared issue', ['beta-only']),
    issue('beta-only', 'project/beta', 'Beta prerequisite', ['shared']),
  ],
};
const moved = {
  ...typed, version: 2,
  projects: typed.projects.map(row => row.name === 'project/beta' ? { ...row, count: 1 } : row),
  items: typed.items.filter(item => item.id !== 'shared' || item.project !== 'project/beta'),
};
const legacy = { ...typed, items: [], projects: [], plug: { ...live, scopeMode: 'legacy' } };
const mismatch = { ...legacy, version: 2, plug: {
  ...legacy.plug, assetBuild: 'fixture-v2', bootId: 'replacement', contractGeneration: 2,
  scopeMode: 'unknown', status: 'down', lastOkAt: null,
  error: 'scope_mode_unknown: legacy mode requires a default project in server.hello',
} };
const inventory = { ...typed, items: [], projects: [], plug: {
  ...typed.plug, status: 'down', lastOkAt: null, error: 'scope_inventory_unqualified: staged inventory is required',
} };
const outage = { ...mismatch, plug: { ...mismatch.plug, error: 'transport: connection refused' } };
const childIds = ['child-00/nested', 'child-01', 'child-02', 'child-03', 'child-04',
  'child-05', 'child-06', 'child-07', 'child-e\u0301', 'child-\u00e9'];
const family = {
  ...typed, projects: [project('Alpha')],
  items: [issue('root', 'project/alpha', 'Parent', []), ...childIds.map(id => ({
    ...issue(id, 'project/alpha', id, []), parent: 'root', blockedHidden: 1,
  }))],
};
const snapshots = [typed, moved, legacy, mismatch, inventory, outage, family];
const graphs = JSON.parse(execFileSync('python3', ['-IB', '-c', [
  'import json, runpy, sys',
  'def offline(event, args):',
  '    if event.startswith("socket."): raise RuntimeError("offline fixture")',
  'sys.addaudithook(offline)',
  'graph = runpy.run_path(sys.argv[1])',
  'json.dump([graph["typed_domain_graph" if s["plug"]["scopeMode"] == "typed" else "legacy_domain_graph"](s) for s in json.load(sys.stdin)], sys.stdout)',
].join('\n'), path.join(root, 'graph.py')], { input: JSON.stringify(snapshots) }));
// The protocol does not require any particular graph publication order.
const familyNodes = graphs.at(-1)['@graph'];
familyNodes.reverse();
// Distinct IDs can compare equal under locale collation. Put the composed
// spelling first in the publication, opposite the final identity tie-breaker.
const composed = 'child-\u00e9';
const mentionsComposed = n => n['pl:fields']?.id === composed || n['pl:to']?.['@id'] === canonical(encodeURIComponent(composed));
familyNodes.sort((a, b) => Number(mentionsComposed(b)) - Number(mentionsComposed(a)));
const ui = JSON.parse(readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8'));
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(() => browser?.close());

async function fixture(t, initial = typed, postComment) {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  let current = initial;
  const requests = [], errors = [];
  await context.addInitScript(() => {
    window.EventSource = class extends EventTarget { constructor() { super(); window.fixtureStream = this; } };
    Object.defineProperty(navigator, 'clipboard', { value: { async writeText(text) { window.copiedText = text; } } });
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (postComment && url.origin === origin && url.pathname === '/api/comments' && route.request().method() === 'POST') {
      return route.fulfill(postComment(route.request().postDataJSON()));
    }
    if (url.origin !== origin || route.request().method() !== 'GET') {
      errors.push('Unexpected request ' + url.pathname);
      return route.abort();
    }
    if (url.pathname === '/api/ui-graph') return route.fulfill({ json: ui });
    if (url.pathname === '/api/snapshot') return route.fulfill({ json: current });
    if (url.pathname === '/api/graph') return route.fulfill({ json: graphs[snapshots.indexOf(current)] });
    if (url.pathname === '/api/issue') {
      const scope = url.searchParams.get('scope'), id = url.searchParams.get('id');
      requests.push([scope, id]);
      const item = current.items.find(item => canonical(item.id) === id && canonical(item.project.split('/')[1]) === scope);
      if (!item) return route.fulfill({ status: 404, json: { error: 'Outside fixture scope' } });
      return route.fulfill({ json: {
        id: item.id, revision: item.revision, incarnation: live.incarnation, project: item.project,
        scopeNode: scope, recordId: id, contractGeneration: live.contractGeneration,
        canComment: Boolean(postComment), comments: [{ time: now, body: 'Activity from ' + item.project }],
      } });
    }
    if (url.pathname.startsWith('/api/')) {
      errors.push('Unexpected API ' + url.pathname);
      return route.abort();
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const contentType = types[path.extname(file)];
    assert.ok(contentType, 'Expected fixture asset ' + file);
    let body = readFileSync(path.join(root, 'static', file));
    if (file === 'index.html') body = body.toString().replace('__ASSET_BUILD__', current.plug.assetBuild);
    return route.fulfill({ body, contentType });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const waitForGraph = () => page.waitForFunction(({ version, bootId }) => {
    const graph = window.plugConsole?.graph;
    return graph?.['pl:version'] === version && graph['pl:freshness']?.bootId === bootId;
  }, { version: current.version, bootId: current.plug.bootId });
  const status = async next => {
    current = next;
    await page.evaluate(({ version, plug }) => window.fixtureStream.dispatchEvent(
      new MessageEvent('status', { data: JSON.stringify({ version, plug }) })), current);
  };
  return {
    page, requests, status,
    async open(hash, search = '') {
      await page.goto(origin + '/' + search + hash);
      await waitForGraph();
    },
    async publish(next) {
      await status(next);
      await waitForGraph();
    },
  };
}

test('Blocked by issue breaks equal ranks by record ID', async () => {
  const { compileWorkspace } = await import('../static/model/compiler.js');
  const rows = compileWorkspace(graphs.at(-1), ui).views['blocked-by-issue'].rows;
  assert.deepEqual(rows.map(row => row.node['pl:fields'].id), childIds);
});

test('Sub-issues breaks ties before truncating the collapsed panel', async t => {
  const { page, open } = await fixture(t, family);
  await open(recordPath(canonical('root'), alpha));
  const panel = page.locator('#view .psec').filter({ has: page.locator('.psec-h', { hasText: 'Sub-issues' }) });
  const more = panel.getByRole('button', { name: 'Show 2 more' });
  await more.waitFor();
  const list = () => panel.locator('.mini-row .rid').allTextContents();
  assert.deepEqual(await list(), childIds.slice(0, 8));
  await more.click();
  assert.deepEqual(await list(), childIds);
});

async function activity(surface) {
  const comment = surface.getByText(/^Activity from project\//);
  await comment.waitFor();
  return comment.textContent();
}

for (const { name, route, source, scope } of [
  { name: 'browser#2 from a different project board', route: board, source: 'alpha', scope: alpha },
  { name: 'A7 workspace variant', route: '#/issues', source: 'beta', scope: beta },
]) {
  test(name + ' agrees with the link, copied command, and full page', async t => {
    const { page, open, requests } = await fixture(t);
    await open(route);
    const surface = page.locator('#peek');
    await page.getByRole('button', { name: /Search/ }).click();
    await page.locator('#pal-input').fill(source + '-only');
    await page.locator('#pal-input').press('Enter');
    await activity(surface);
    const link = surface.getByRole('link', { name: /Shared issue/ }).first();
    const href = await link.getAttribute('href');
    assert.equal(href, recordPath(shared, scope));
    await link.click();
    const comment = await activity(surface);
    const afterClick = requests.at(-1);
    async function relationshipLinks(container, title) {
      const panel = container.locator('.psec').filter({ has: page.locator('.psec-h', { hasText: title }) });
      return panel.getByRole('link', { name: /prerequisite/ }).evaluateAll(links =>
        links.map(link => link.getAttribute('href')).sort());
    }
    const blockers = await relationshipLinks(surface, 'Waiting on');
    const dependents = await relationshipLinks(surface, 'Holding up');
    await surface.getByRole('button', { name: 'Copy plug command' }).click();
    const command = await page.evaluate(() => window.copiedText);
    const fullPage = await surface.getByRole('link', { name: 'Open full page' }).first().getAttribute('href');
    const peekHash = new URL(page.url()).hash;
    const beforeNative = requests.length;
    await open(href, '?native-link');
    const nativeComment = await activity(page.locator('#view'));
    assert.equal(requests.length, beforeNative + 1);
    const nativeRequest = requests.at(-1);
    t.diagnostic(JSON.stringify({ href, afterClick, nativeRequest, comment, nativeComment, blockers, command, fullPage }));
    assert.deepEqual(afterClick, [scope, shared]);
    assert.deepEqual(nativeRequest, afterClick);
    assert.equal(comment, nativeComment);
    assert.deepEqual(blockers, [recordPath(canonical(source + '-only'), scope)]);
    assert.deepEqual(dependents, [recordPath(canonical('alpha-only'), alpha), recordPath(canonical('beta-only'), beta)]);
    assert.deepEqual(await relationshipLinks(page.locator('#view'), 'Waiting on'), blockers);
    assert.deepEqual(await relationshipLinks(page.locator('#view'), 'Holding up'), dependents);
    assert.equal(command, 'plug --scope project/' + source + ' --json get shared');
    assert.equal(fullPage, href);
    await open(peekHash, '?reload-peek');
    assert.equal(await activity(surface), nativeComment);
    await page.keyboard.press('o');
    assert.equal(new URL(page.url()).hash, href);
  });
}

test('graph#2 reports membership loss and stops using detail for the open Peek', async t => {
  const { page, open, publish, requests } = await fixture(t);
  const surface = page.locator('#peek');
  await open(board + peekQuery);
  assert.equal(await activity(surface), 'Activity from project/beta');
  await publish(moved);
  const outcome = surface.getByText(/no longer belongs to|Activity from project\/alpha/);
  await outcome.waitFor();
  const text = await outcome.textContent();
  t.diagnostic(JSON.stringify({ hash: new URL(page.url()).hash, requests, text }));
  assert.deepEqual(requests, [[beta, shared]]);
  assert.match(text, /no longer belongs to Beta/);
  assert.equal(await surface.getByRole('button', { name: 'Copy plug command' }).count(), 0);
  assert.equal(await surface.getByRole('link', { name: 'Open full page' }).count(), 0);
  const lostHash = new URL(page.url()).hash;
  await page.keyboard.press('o');
  assert.equal(new URL(page.url()).hash, lostHash);
  await open(lostHash, '?reload-peek');
  assert.match(await surface.innerText(), /no longer belongs to Beta/);
  assert.deepEqual(requests, [[beta, shared]]);
  await surface.getByRole('button', { name: 'Close', exact: true }).click();
  assert.equal(new URL(page.url()).hash, board);
});

test('graph#2 rejects ambiguous and unavailable explicit Peek scopes without falling back', async t => {
  const { page, open, requests } = await fixture(t, moved);
  const surface = page.locator('#peek');
  const query = scope => '&' + new URLSearchParams({ peekScope: scope });
  for (const suffix of [query(beta), query(canonical('absent')), query(''), query(alpha) + query(beta)]) {
    await open(board + peekQuery + suffix);
    const text = await surface.innerText();
    t.diagnostic(JSON.stringify({ suffix, requests, text }));
    assert.match(text, /no longer belongs to Beta|selected project is unavailable/);
    assert.equal(await surface.getByRole('link', { name: 'Open full page' }).count(), 0);
    assert.deepEqual(requests, []);
  }
});

test('browser#4 renders reload and the scope diagnostic when a new build withholds the board', async t => {
  const { page, open, publish, requests } = await fixture(t, legacy);
  await open('#/issues');
  const reload = page.getByRole('button', { name: 'Reload', exact: true });
  assert.equal(await reload.count(), 0);
  await publish(mismatch);
  const view = await page.locator('#view').innerText();
  const sidebar = await page.locator('#sidebar').innerText();
  const reloadCount = await reload.count();
  t.diagnostic(JSON.stringify({ view, sidebar, reloadCount }));
  assert.equal(reloadCount, 1);
  assert.match(view, /scope_mode_unknown: legacy mode requires a default project in server\.hello/);
  assert.doesNotMatch(view + sidebar, /Can't reach Plug|isn't answering/);
  assert.deepEqual(requests, []);
  await reload.click();
  await page.waitForFunction(() => document.querySelector('meta[name="plug-console-build"]')?.content === 'fixture-v2');
  assert.equal(await reload.count(), 0);
});

test('browser#4 distinguishes inventory failure from transport failure on a cold load', async t => {
  await t.test('inventory', async t => {
    const { page, open } = await fixture(t, inventory);
    await open('#/issues');
    const text = await page.locator('#view').innerText();
    t.diagnostic(text);
    assert.match(text, /project list didn't load completely/);
    assert.doesNotMatch(text, /Can't reach Plug|last complete list/);
  });
  await t.test('transport keeps the outage message', async t => {
    const { page, open } = await fixture(t, outage);
    await open('#/issues');
    assert.match(await page.locator('#view').innerText(), /Can't reach Plug/);
  });
});

test('browser#4 updates the diagnostic on a same-publication status event', async t => {
  const { page, open, status } = await fixture(t, outage);
  const view = page.locator('#view');
  await open('#/issues');
  assert.match(await view.innerText(), /Can't reach Plug/);
  await status(mismatch);
  const text = await view.innerText();
  t.diagnostic(text);
  assert.match(text, /Can't address projects/);
  assert.doesNotMatch(await page.locator('#sidebar').innerText(), /Can't reach Plug/);
});

test('comment drafts follow the scoped issue between Peek and full page and retry one submission', async t => {
  const submissions = [];
  const { page, open } = await fixture(t, typed, data => {
    submissions.push(data);
    return submissions.length === 1 ? { status: 503, json: { error: 'Plug unavailable' } }
      : { json: { revision: 10 } };
  });
  const go = hash => page.evaluate(next => { location.hash = next; }, hash);
  const peek = board + peekQuery + '&' + new URLSearchParams({ peekScope: beta });
  await open(peek);
  const field = page.getByRole('textbox', { name: 'Add a comment' });
  const post = page.getByRole('button', { name: 'Post comment' });
  await field.fill('  ');
  assert.equal(await post.isDisabled(), true);
  const body = 'Check **this**.\nSecond line.';
  await field.fill(body);
  await go(recordPath(shared, alpha));
  await activity(page.locator('#view'));
  assert.equal(await field.inputValue(), '');
  await go(recordPath(shared, beta));
  await page.waitForFunction(expected => document.querySelector('#comment-body')?.value === expected, body);
  await post.click();
  await page.getByText(/Plug unavailable.*retry/).waitFor();
  assert.equal(await field.inputValue(), body);
  await go(peek);
  await activity(page.locator('#peek'));
  await post.click();
  await page.getByText('Comment posted.', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await post.isDisabled(), true);
  assert.equal(await page.locator('#peek .act strong').last().textContent(), 'this');
  assert.equal(submissions.length, 2);
  assert.deepEqual(submissions[0], submissions[1]);
  const { requestId, ...target } = submissions[0];
  assert.match(requestId, /^[a-f0-9]{32}$/);
  assert.deepEqual(target, { bootId: live.bootId, incarnation: live.incarnation, contractGeneration: 1,
    project: 'project/beta', id: 'shared', body });
});
