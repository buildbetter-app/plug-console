// All browser requests are intercepted. The graph projector receives only synthetic snapshots.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { extname, resolve } = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = resolve(__dirname, '..');
const origin = 'http://mapped-bookmarks.test';
const now = new Date().toISOString();
const alphaId = encodeURIComponent('plug:///alpha');
// Typed addresses spell a scope by its local ID; full-ID forms still open.
const alphaToken = 'alpha';
const betaId = encodeURIComponent('plug:///beta');
const ontology = { scope_types: { project: { node_type: 'project' } }, scope_relations: {
  in_project: { edge_kind: 'belongs_to', directed: true, source_types: ['issue'], target_scope_types: ['project'] },
} };
const legacyProjects = ['Issues', 'Beta Team'].map(name => ({ name, count: 1, presence: [], presenceOk: true }));
const titles = ['Alpha work item', 'Beta work item'];
function snapshot(typed) {
  const projects = typed ? ['alpha', 'beta'].map((id, i) => ({ ...legacyProjects[i], name: `project/${id}`,
    displayName: i === 0 ? 'Mapped Alpha' : 'Mapped Beta', aliases: [legacyProjects[i].name], ontology,
  })) : legacyProjects;
  const items = projects.map(({ name }, i) => ({ id: `work-${i}`, title: titles[i], project: name,
    type: 'issue', kind: 'task', status: 'open', cls: 'todo', category: 'unstarted', priority: 2, revision: 9,
    labels: [], links: [], blockedBy: [], blockedHidden: 0, createdAt: now, lastActivity: now,
  }));
  return { projects, items, feed: [], version: typed ? 2 : 1, generatedAt: now, plug: {
    bootId: 'bookmark-fixture', incarnation: 'bookmark-ledger', revision: 9, status: 'live',
    scopeMode: typed ? 'typed' : 'legacy', contractGeneration: Number(typed), lastOkAt: now, lastCheckAt: now,
  } };
}
const legacy = snapshot(false), typed = snapshot(true);
const [legacyGraph, typedGraph] = JSON.parse(execFileSync('python3', ['-IB', '-c', [
  'import json, runpy, sys',
  'def offline(event, args):',
  '    if event.startswith("socket."): raise RuntimeError("offline fixture")',
  'sys.addaudithook(offline)',
  'projector = runpy.run_path(sys.argv[1])',
  'json.dump([projector[s["plug"]["scopeMode"] + "_domain_graph"](s) for s in json.load(sys.stdin)], sys.stdout)',
].join('\n'), resolve(root, 'graph.py')], { input: JSON.stringify([legacy, typed]) }));
const ui = JSON.parse(readFileSync(resolve(root, 'ui/default.jsonld'), 'utf8'));
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(() => browser?.close());

async function fixture(t, { template, issuesHref, warm = false, graph = typedGraph }) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  const config = structuredClone(ui);
  config['@graph'].find(node => node['@id'] === 'ui/nav/project')['ui:hrefTemplate'] = template;
  if (issuesHref) config['@graph'].find(node => node['@id'] === 'ui/nav/all-issues')['ui:href'] = issuesHref;
  let publication = warm ? legacy : typed;
  const errors = [];
  await context.addInitScript(() => {
    window.EventSource = class extends EventTarget { constructor() { super(); window.fixtureStream = this; } };
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.origin === origin) {
      switch (url.pathname) {
        case '/api/ui-graph': return route.fulfill({ json: config });
        case '/api/snapshot': return route.fulfill({ json: publication });
        case '/api/graph': return route.fulfill({ json: publication === legacy ? legacyGraph : graph });
      }
      const asset = resolve(root, 'static', url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      if (mime[extname(asset)]) return route.fulfill({ path: asset, contentType: mime[extname(asset)] });
    }
    errors.push(`Unexpected request ${url.pathname}`);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const observe = () => page.evaluate(titles => {
    const view = document.querySelector('#view').innerText;
    return { hash: location.hash, title: document.title, items: titles.filter(title => view.includes(title)),
      notFound: view.includes('Not found'),
      errors: window.plugConsole.configErrors.filter(error => ['invalid_route', 'model_compile'].includes(error.code)) };
  }, titles);
  const waitForPublication = () => page.waitForFunction(version => window.plugConsole?.graph?.['pl:version'] === version, publication.version);
  return {
    async open(hash, visit = '') {
      await page.goto(`${origin}/${visit}${hash}`);
      await waitForPublication();
      return observe();
    },
    async cutover() {
      publication = typed;
      await page.evaluate(({ version, plug }) => window.fixtureStream.dispatchEvent(
        new MessageEvent('status', { data: JSON.stringify({ version, plug }) })), typed);
      await waitForPublication();
      return observe();
    },
  };
}

function expectProject(actual, hash, title) {
  assert.deepEqual({ hash: actual.hash, title: actual.title, notFound: actual.notFound },
    { hash, title: `${title} · Plug`, notFound: false }, JSON.stringify(actual));
  assert.deepEqual(actual.errors, []);
}

test('browser#1: a warm mapped project bookmark takes precedence over the implicit Issues alias', async t => {
  const tab = await fixture(t, { template: '/{slug}', issuesHref: '/records', warm: true });
  expectProject(await tab.open('#/issues?showDone=true'), '#/issues?showDone=true', 'Issues');
  const result = await tab.cutover();
  expectProject(result, `#/${alphaToken}?showDone=true`, 'Mapped Alpha');
  assert.ok(!result.items.includes(titles[1]));
});

test('browser#1: a fresh typed tab resolves the same mapped Issues bookmark', async t => {
  const tab = await fixture(t, { template: '/{slug}', issuesHref: '/records' });
  expectProject(await tab.open('#/issues'), `#/${alphaToken}`, 'Mapped Alpha');
});

test('browser#1 control: an explicitly declared Issues path still takes precedence', async t => {
  const tab = await fixture(t, { template: '/{slug}' });
  const view = await tab.open('#/issues');
  assert.equal(view.hash, '#/issues');
  assert.deepEqual(view.items, titles);
  assert.deepEqual(view.errors, []);
});

test('B1: a singleton route template array renders the workspace and the mapped route', async t => {
  const tab = await fixture(t, { template: ['/teams/{slug}'] });
  const view = await tab.open('#/issues');
  assert.deepEqual(view.errors, [], JSON.stringify(view));
  assert.deepEqual(view.items, titles);
  expectProject(await tab.open('#/teams/issues', '?cold'), `#/teams/${alphaToken}`, 'Mapped Alpha');
});

for (const [template, oldPath, canonicalPath] of [
  ['/teams/{slug}', '#/teams/issues', `#/teams/${alphaId}`],
  ['/i/teams/{slug}', '#/i/teams/issues', `#/i/teams/${alphaId}`],
  ['/p/team-{slug}/issues', '#/p/team-issues/issues', `#/p/team-${alphaId}/issues`],
]) {
  test(`graph#5: cold legacy bookmark for ${template} opens the mapped scope`, async t => {
    const before = await fixture(t, { template, warm: true });
    expectProject(await before.open(oldPath), oldPath, 'Issues');
    const after = await fixture(t, { template });
    const readable = canonicalPath.replace(alphaId, alphaToken);
    expectProject(await after.open(canonicalPath), readable, 'Mapped Alpha');
    expectProject(await after.open(oldPath, '?cold'), readable, 'Mapped Alpha');
  });
}

test('graph#5 control: a legacy template alias cannot shadow a canonical scope route', async t => {
  const graph = structuredClone(typedGraph);
  graph['@graph'].find(node => node['@id'] === 'plug:///alpha')['pl:legacyNames'].push('Beta');
  const tab = await fixture(t, { template: '/p/plug%3A%2F%2F%2F{slug}', graph });
  expectProject(await tab.open(`#/p/${betaId}`), `#/p/${betaId}`, 'Mapped Beta');
});

test('ID-only project templates keep implicit workspace bookmarks and resolve the genuine legacy ID', async t => {
  const tab = await fixture(t, { template: '/{@id}', issuesHref: '/records', warm: true });
  const workspace = '#/issues?showDone=true';
  const expectWorkspace = result => {
    assert.equal(result.hash, workspace);
    assert.deepEqual(result.items, titles);
    assert.deepEqual(result.errors, []);
  };
  expectWorkspace(await tab.open(workspace));
  expectWorkspace(await tab.cutover());

  const cold = await fixture(t, { template: '/{@id}', issuesHref: '/records' });
  expectWorkspace(await cold.open(workspace));
  const legacyId = legacyGraph['@graph'].find(node => node['pl:name'] === 'Issues')['@id'];
  const legacyProject = '#/' + encodeURIComponent(legacyId);
  const legacyTab = await fixture(t, { template: '/{@id}', issuesHref: '/records', warm: true });
  expectProject(await legacyTab.open(legacyProject), legacyProject, 'Issues');
  expectProject(await legacyTab.cutover(), '#/' + alphaId, 'Mapped Alpha');
  expectProject(await cold.open(legacyProject), '#/' + alphaId, 'Mapped Alpha');
  expectProject(await cold.open('#/beta-team', '?alias'), '#/' + betaId, 'Mapped Beta');
  expectProject(await cold.open('#/Beta%20Team'), '#/' + betaId, 'Mapped Beta');
  expectProject(await cold.open('#/' + betaId), '#/' + betaId, 'Mapped Beta');
});
