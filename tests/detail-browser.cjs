// Replay synthetic issue properties and project closure navigation on the dev frontend.
// SCREENSHOT_DIR=/tmp/plug-detail-browser node tests/detail-browser.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const origin = process.env.PLUG_CONSOLE_TEST_ORIGIN || 'http://127.0.0.1:7791';
const date = day => `2026-11-${String(day).padStart(2, '0')}T12:00:00Z`;
const now = date(29);
const project = 'fixture-delivery', other = 'fixture-design', noClosures = 'fixture-operations';
const plug = { bootId: 'fixture-boot', incarnation: 'fixture-store', revision: 8, status: 'live', lastOkAt: now, lastCheckAt: now };
const item = (id, title, data = {}) => ({
  id, title, project, revision: 8, type: 'issue', status: 'open', cls: 'todo', category: 'active', priority: 2,
  labels: [], links: [], blockedBy: [], blockedHidden: 0, createdAt: date(17), lastActivity: date(27),
  readyEligible: true, historyLoaded: true, commentCount: 0, ...data,
});
const parent = item('fx-parent', 'Deliver the winter release');
const comment = { who: 'Asha Reed', time: date(23), body: 'Worker schedule verified in the release fixture.' };
const closed = item('fx-child', 'Restore worker scheduling', {
  parent: parent.id, kind: 'bug', assignee: 'Asha Reed', owner: 'release duty', status: 'closed', category: 'done', cls: 'done',
  revision: 6, commentCount: 1, labels: ['area:workers'], startedAt: date(18), dueAt: date(26), closedAt: date(25), createdAt: date(13),
});
const sparse = item('fx-minimal', 'Review deployment notes');
const foreign = item('fx-other', 'Refresh navigation labels', { project: other, status: 'closed', category: 'done', cls: 'done', closedAt: date(24) });
const old = item('fx-old', 'Retire obsolete job', { status: 'closed', category: 'done', cls: 'done', closedAt: date(8) });
const operations = item('fx-ops', 'Check rotation notes', { project: noClosures });
const records = [parent, closed, sparse, foreign, old, operations];
const change = (node, kind, day) => ({ project: node.project, id: node.id, kind, time: date(day) });
const snapshot = {
  version: 8, generatedAt: now, me: 'Maya', plug, discovery: {}, items: records,
  projects: [project, other, noClosures].map(name => ({ name, count: records.filter(n => n.project === name).length, head: 8, fetchedAt: now,
    statuses: { open: { category: 'active' }, closed: { category: 'done', outcome: 'success' } } })),
  feed: [
    change(sparse, 'created', 28), { ...change(parent, 'comment', 27), text: 'Fixture comment' },
    { ...change(operations, 'status', 26), from: 'backlog', to: 'open' },
    change(closed, 'closed', 25), change(foreign, 'closed', 24), change(old, 'closed', 8),
  ],
};
function projection() {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'plug-detail-fixture-'));
  try {
    const script = [
      'import json, sys',
      'def offline(event, args):',
      '    if event.startswith("socket."): raise RuntimeError("Unexpected network call during fixture projection")',
      'sys.addaudithook(offline)',
      'from server import project_domain_graph',
      'json.dump(project_domain_graph(json.load(sys.stdin)), sys.stdout)',
    ].join('\n');
    return JSON.parse(execFileSync('python3', ['-B', '-c', script], { cwd: root, input: JSON.stringify(snapshot),
      env: { PATH: process.env.PATH, PLUG_CONSOLE_STATE: state } }));
  } finally { fs.rmSync(state, { recursive: true, force: true }); }
}
async function main() {
  const graph = projection(), ui = JSON.parse(fs.readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8'));
  const projects = graph['@graph'].filter(n => n['@type'] === 'pl:Project');
  const scopes = new Map(projects.map(n => [n['@id'], n['pl:name']]));
  const projectedRecords = new Map();
  for (const node of graph['@graph']) {
    const record = records.find(row => row.id === node['pl:fields']?.id && row.project === scopes.get(node['pl:scope']?.['@id']));
    if (record) projectedRecords.set(node['@id'], record);
  }
  assert.equal(projectedRecords.size, records.length, 'Every fixture record should have an ID and a matching scope in the domain graph');
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--disable-extensions', '--no-proxy-server'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], passed = [], failures = [], evidence = {}, detailRequests = [];
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await context.route('**/*', route => {
    const request = route.request(), url = new URL(request.url());
    const json = (obj, contentType = 'application/json') => route.fulfill({ json: obj, contentType });
    if (url.origin !== origin || request.method() !== 'GET') { errors.push('Unexpected request to ' + url.pathname); return route.abort(); }
    switch (url.pathname) {
      case '/api/snapshot': return json(snapshot);
      case '/api/graph': return json(graph, 'application/ld+json');
      case '/api/ui-graph': return json(ui, 'application/ld+json');
      case '/api/status': return json({ version: snapshot.version, plug });
      case '/api/stream': return route.fulfill({ status: 204 });
      case '/api/issue': {
        const scope = url.searchParams.get('scope'), id = url.searchParams.get('id');
        const legacyProject = url.searchParams.get('project');
        detailRequests.push({ scope, id, project: legacyProject });
        const reject = (status, error) => route.fulfill({ status, json: { error } });
        if (legacyProject !== null) return reject(400, 'Projected fixture records must be opened with a canonical scope and record ID');
        if (!scopes.has(scope) || !id) return reject(400, 'Unknown fixture scope or missing record ID');
        const node = projectedRecords.get(id);
        if (!node || node.project !== scopes.get(scope)) return reject(404, 'Record is absent from this fixture scope');
        return json({ id: node.id, project: node.project, revision: node.revision, incarnation: plug.incarnation,
          comments: node === closed ? [comment] : [], versionTime: null, imported: {}, lease: null, leaseCheckedAt: null });
      }
      default: if (!url.pathname.startsWith('/api/')) return route.continue();
    }
    errors.push('Unexpected fixture request ' + url.pathname);
    return route.fulfill({ status: 404 });
  });
  const test = async (name, check) => {
    try { await check(); passed.push(name); } catch (err) { failures.push({ name, reason: err.message }); }
  };
  const capture = async name => {
    if (!process.env.SCREENSHOT_DIR) return;
    fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, name + '.png'), animations: 'disabled' });
  };
  const goto = async hash => {
    await page.evaluate(hash => { location.hash = hash; }, hash);
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  const fullProperties = {
    Status: /closed/i, Priority: /medium|normal/i, Type: /issue/i, Kind: /bug/i, Project: /fixture-delivery/,
    Parent: /Deliver the winter release/, Labels: /area:workers/, Assignee: /Asha Reed/, Owner: /release duty/,
    Created: /Nov(?:ember)? 13/, 'Last activity': /Nov(?:ember)? 27/, Started: /Nov(?:ember)? 18/, Due: /Nov(?:ember)? 26/, Closed: /Nov(?:ember)? 25/,
  };
  const readProperties = async (selector, key) => {
    const rows = await page.locator(selector + ' .props dt').evaluateAll(terms => terms.map(term => {
      const cell = term.nextElementSibling, link = cell.querySelector('a');
      return { label: term.textContent.trim(), value: cell.innerText, title: cell.querySelector('[title]')?.title,
        link: link ? { text: link.textContent.trim(), target: link.dataset.open || link.getAttribute('href') } : null };
    }));
    evidence[key] = rows;
    return Object.fromEntries(rows.map(row => [row.label, row]));
  };
  const checkProps = async (selector, key, node) => {
    await page.locator(selector + ' h2').filter({ hasText: node.title }).waitFor();
    const props = await readProperties(selector, key);
    if (node === sparse) {
      for (const label of ['Kind','Parent','Labels','Assignee','Owner','Started','Due','Closed']) assert.equal(props[label], undefined, 'Empty ' + label + ' is hidden');
      for (const label of ['Status','Priority','Type','Project','Created','Last activity']) assert(props[label], 'Missing ' + label);
    } else {
      const mismatches = [];
      for (const [label, value] of Object.entries(fullProperties)) {
        const property = props[label];
        if (!property || !value.test([property.value, property.title].join(' '))) mismatches.push(label + ': ' + (property?.value || '(absent)'));
      }
      const parentLink = props.Parent?.link;
      if (parentLink?.text !== parent.title || !/(?:^|\/)fx-parent$/.test(decodeURIComponent(parentLink.target))) {
        mismatches.push('Parent link: ' + JSON.stringify(parentLink || null));
      }
      assert.deepEqual(mismatches, [], 'Incorrect issue detail properties');
    }
  };
  try {
    await page.clock.setFixedTime(new Date(now));
    await page.goto(origin + '/#/changes', { waitUntil: 'load' });
    await page.waitForFunction(() => window.plugConsole?.compiled?.manifest);
    await test('detail workspace loads the graph from the fixture snapshot generation', async () => {
      const generation = await page.evaluate(() => {
        const graph = window.plugConsole.graph;
        return [graph['pl:version'], graph['pl:freshness'].bootId, graph['pl:incarnation'], graph['pl:revision']];
      });
      assert.deepEqual(generation, [snapshot.version, plug.bootId, plug.incarnation, plug.revision]);
    });
    for (const [node, label] of [[closed, 'complete'], [sparse, 'sparse']]) {
      await goto('#/changes');
      await page.locator('#view .ev').filter({ hasText: node.title }).first().click();
      await test(label + ' properties in Peek', () => checkProps('#peek', label + '-peek', node));
      if (node === closed) {
        await test('Peek displays the comment from the selected record revision', async () => {
          await page.locator('#peek #detail-extra').getByText(comment.body, { exact: true }).waitFor();
          assert.notEqual(closed.revision, plug.revision, 'Fixture record revision must differ from the ledger head');
        });
      }
      await capture(label + '-peek');
      await page.locator('#peek').getByRole('link', { name: 'Open full page' }).first().click();
      await test(label + ' properties on full page', () => checkProps('#view', label + '-full', node));
      await capture(label + '-full');
      if (node === closed) {
        await test('parent property opens its named issue', async () => {
          const property = page.locator('#view .props dt').filter({ hasText: /^Parent$/ });
          await property.locator('xpath=following-sibling::dd[1]').getByRole('link', { name: parent.title, exact: true }).click();
          await page.locator('#view').getByRole('heading', { name: parent.title, exact: true }).waitFor();
          assert.match(decodeURIComponent(await page.evaluate(() => location.hash)), /fx-parent$/);
        });
      }
    }
    await test('opening each projected record requests its canonical ID and scope', async () => {
      const expectedIds = [...projectedRecords].filter(([, row]) => [closed, sparse, parent].includes(row)).map(([id]) => id);
      assert.deepEqual([...new Set(detailRequests.map(req => req.id))].sort(), expectedIds.sort(), 'Missing or unexpected detail record');
      for (const request of detailRequests) {
        assert.equal(request.project, null, 'Projected records must use only the canonical scope selector');
        assert.equal(scopes.get(request.scope), projectedRecords.get(request.id).project, 'The requested scope must contain the requested record');
      }
    });
    await goto('#/changes');
    const kindButtons = page.locator('#view button[data-pref="changesKind"]');
    const kinds = await kindButtons.evaluateAll(buttons => buttons.map(button => button.dataset.val));
    assert.deepEqual([...kinds].sort(), ['all','closed','comment','created','status'],
      'Exercise all five available Changes filter selections.');
    const tile = page.locator('#view .stat').filter({ hasText: 'Closed in 14 days' });
    const activeKind = page.locator('#view .seg button.on[data-pref="changesKind"]');
    evidence.closureTile = [];
    for (const [scope, expectedTitles] of [[project, [closed.title]], [noClosures, []]]) {
      for (const priorKind of kinds) {
        await test(scope + ': closure tile after ' + priorKind, async () => {
          await goto('#/changes');
          await page.locator('#view button[data-pref="changesKind"][data-val="' + priorKind + '"]').click();
          assert.equal(await activeKind.getAttribute('data-val'), priorKind, 'Selected starting filter');
          assert(await page.locator('#view .ev').count(), 'Starting workspace filter has at least one fixture event');

          // Use the actual sidebar navigation and the tile's own click handler.
          await page.locator('#sidebar a.nav-item').filter({ has: page.getByText(scope, { exact: true }) }).click();
          const overviewHash = await page.evaluate(() => location.hash.split('?')[0]);
          const scopedNode = projects.find(node => node['pl:name'] === scope);
          const scopeRef = decodeURIComponent(overviewHash.slice('#/p/'.length));
          assert([scopedNode['@id'], scopedNode['pl:slug']].includes(scopeRef), 'Sidebar selects the right project');
          const tileCount = Number(await tile.locator('.n').innerText());
          assert.equal(tileCount, expectedTitles.length, 'Recent closures in this project');

          await tile.click();
          const destination = await page.evaluate(() => location.hash.split('?')[0]);
          const scopedChanges = /^#\/p\/([^/]+)\/changes$/.exec(destination);
          assert(scopedChanges, 'Tile opens the scoped Changes route');
          assert([scopedNode['@id'], scopedNode['pl:slug']].includes(decodeURIComponent(scopedChanges[1])), 'Tile preserves the selected scope');
          const currentKind = await activeKind.getAttribute('data-val');
          const titles = await page.locator('#view .ev .e-title').allInnerTexts();
          const events = await page.locator('#view .ev .e-what').allInnerTexts();
          const header = await page.locator('#view .topbar .count').first().innerText();
          evidence.closureTile.push({ scope, priorKind, tileCount, destination, currentKind, header, titles, events });
          assert.equal(currentKind, 'closed', 'Closure filter overrides the prior selection');
          assert.equal(header, String(tileCount), 'Feed count equals tile count');
          assert.deepEqual(titles, expectedTitles, 'Feed contains only this scope’s recent closures');
          assert.deepEqual(events, expectedTitles.map(() => 'Closed'));
          if (!tileCount) await page.getByText('No changes', { exact: true }).waitFor();
          if (priorKind === 'all') await capture(tileCount ? 'closed-changes' : 'empty-closed-changes');
        });
      }
    }
    await test('no browser or config errors', async () => {
      assert.deepEqual(await page.evaluate(() => window.plugConsole.configErrors), []);
      assert.deepEqual(errors, []);
    });
  } catch (err) { failures.push({ name: 'fixture browser flow', reason: err.message }); }
  finally { await context.close(); await browser.close(); }
  evidence.detailRequests = detailRequests;
  console.log(JSON.stringify({ passed, failures, evidence }, null, 2));
  process.exitCode = failures.length ? 1 : 0;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
