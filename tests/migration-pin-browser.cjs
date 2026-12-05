// Exercise the migration notice and Reload with intercepted, synthetic publications.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://migration-pin.test';
const ui = JSON.parse(readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8'));
const contents = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
const setting = 'PLUG_CONSOLE_SCOPE_MIGRATION_PIN';
const now = new Date().toISOString();
let browser;

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(() => browser?.close());

function publication(version, mode, status, notice) {
  const plug = { incarnation: 'synthetic-ledger', revision: status === 'starting' ? null : 43,
    bootId: 'synthetic-boot', contractGeneration: mode === 'typed' ? 1 : 0, scopeMode: mode,
    status, lastOkAt: status === 'live' ? now : null, assetBuild: 'loaded-build',
    ...(notice ? { scopeMigrationPinNotice: notice } : {}) };
  return { version, plug, projects: [], items: [], feed: [] };
}

async function fixture(t, snapshot) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => context.close());
  await context.addInitScript(() => {
    window.EventSource = class extends EventTarget { constructor() { super(); window.fixtureStream = this; } };
  });
  const errors = [];
  let current, graph, responseOverride, servedBuild = 'loaded-build';
  function replace(next) {
    current = next;
    graph = JSON.parse(execFileSync('python3', ['-IB', '-c', [
      'import json, runpy, sys',
      'def offline(event, args):',
      '    if event.startswith("socket."): raise RuntimeError("Fixture attempted network access")',
      'sys.addaudithook(offline)',
      'graph = runpy.run_path(sys.argv[1])',
      'snapshot = json.load(sys.stdin)',
      'json.dump(graph[snapshot["plug"]["scopeMode"] + "_domain_graph"](snapshot), sys.stdout)',
    ].join('\n'), path.join(root, 'graph.py')], { input: JSON.stringify(next) }));
  }
  replace(snapshot);
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') {
      errors.push('Unexpected request ' + url.pathname);
      return route.abort();
    }
    if (url.pathname === '/api/ui-graph') return route.fulfill({ json: ui });
    if (url.pathname === '/api/snapshot') return route.fulfill(responseOverride || { json: current });
    if (url.pathname === '/api/graph') return route.fulfill({ json: graph });
    const asset = url.pathname === '/' ? '/index.html' : url.pathname;
    const body = readFileSync(path.join(root, 'static', asset));
    return route.fulfill({ body: asset === '/index.html' ? body.toString().replace('__ASSET_BUILD__', servedBuild) : body,
      contentType: contents[path.extname(asset)] });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(2500);
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const waitForGraph = () => page.waitForFunction(version => window.plugConsole?.graph?.['pl:version'] === version, current.version);
  const status = (next) => page.evaluate(data => window.fixtureStream.dispatchEvent(
    new MessageEvent('status', { data: JSON.stringify(data) })), next);
  await page.goto(origin + '/#/issues');
  await waitForGraph();
  return { page, status, async publish(next) { replace(next); await status(next); await waitForGraph(); },
    async disconnect() {
      await page.clock.install();
      await page.evaluate(() => window.fixtureStream.onerror());
    },
    async poll(response, nextBuild) {
      responseOverride = response;
      if (nextBuild) servedBuild = nextBuild;
      const read = page.waitForResponse(res => new URL(res.url()).pathname === '/api/snapshot');
      await page.clock.fastForward(15000);
      await (await read).finished();
    },
  };
}

test('a typed board shows the missing pin notice alongside the Reload prompt', async t => {
  const { page, status } = await fixture(t, publication(1, 'typed', 'live', 'missing'));
  const plug = publication(1, 'typed', 'live', 'missing').plug;
  await status({ version: 1, plug: { ...plug, assetBuild: 'new-build' } });
  await page.getByRole('button', { name: 'Reload', exact: true }).waitFor();
  const notice = page.getByRole('status').filter({ hasText: setting });
  assert.equal(await notice.isVisible(), true, 'the setting is visible on the live board');
  assert.match(await notice.textContent(), /set/i);
});

test('a mismatched incarnation is visible while a typed board is starting', async t => {
  const { page, publish } = await fixture(t, publication(1, 'typed', 'starting', 'incarnation_mismatch'));
  await page.getByText('Connecting to Plug', { exact: true }).first().waitFor();
  const notice = page.getByRole('status').filter({ hasText: setting });
  assert.equal(await notice.isVisible(), true, 'the setting is visible before the first board');
  assert.match(await notice.textContent(), /incarnation/i);
  await publish(publication(2, 'typed', 'live'));
  assert.equal(await notice.count(), 0);
});

test('the setting does not appear on a legacy board', async t => {
  const { page } = await fixture(t, publication(1, 'legacy', 'live'));
  assert.equal(await page.locator('#view').getByText(setting).count(), 0);
});

test('a progressing typed board shows its displayed revision during refresh and reports a subsequent outage', async t => {
  const snap = publication(1, 'typed', 'live');
  Object.assign(snap.plug, { status: 'stale', refreshing: true, error: 'refreshing: waiting for a stable blocker revision' });
  const { page, status } = await fixture(t, snap);
  const sidebar = page.locator('.sidebar-foot');
  assert.match(await sidebar.innerText(), /Updating · showing revision 43/);
  assert.match(await page.locator('#view .banner').innerText(), /next revision/);
  const { refreshing, ...binding } = snap.plug;
  await status({ version: snap.version, plug: { ...binding, error: 'unreachable: unable to reach Plug' } });
  await sidebar.getByText('Plug not answering').waitFor();
});

test('R3-5: HTTP fallback notices a new build on an unchanged publication and Reload loads it', async t => {
  const snap = publication(2, 'typed', 'live');
  const { page, disconnect, poll } = await fixture(t, snap);
  const reload = page.getByRole('button', { name: 'Reload', exact: true });
  await disconnect();
  const next = structuredClone(snap);
  next.plug.assetBuild = 'new-build';
  await poll({ json: next }, 'new-build');
  await reload.waitFor();
  await Promise.all([page.waitForEvent('load'), reload.click()]);
  assert.equal(await page.locator('meta[name="plug-console-build"]').getAttribute('content'), 'new-build');
  assert.equal(await reload.count(), 0);
});

test('R3-5: a retired HTTP publication cannot announce an asset update', async t => {
  const snap = publication(2, 'typed', 'live');
  const { page, disconnect, poll } = await fixture(t, snap);
  const old = publication(1, 'typed', 'live');
  old.plug.assetBuild = 'retired-build';
  await disconnect();
  await poll({ json: old });
  await poll({ json: snap });
  assert.equal(await page.getByRole('button', { name: 'Reload', exact: true }).count(), 0);
});

for (const buildSource of ['HTTP snapshot', 'later status frame']) {
  test(`Reload stays available on the model-error screen after a build change via ${buildSource}`, async t => {
    const snap = publication(1, 'typed', 'live');
    const { page, disconnect, poll, status } = await fixture(t, snap);
    const next = publication(2, 'typed', 'live');
    next.plug.bootId = 'replacement-boot';
    if (buildSource === 'HTTP snapshot') next.plug.assetBuild = 'new-build';
    await page.route('**/api/graph', route => route.fulfill({ status: 503, json: { error: 'Graph temporarily unavailable' } }));
    await disconnect();
    await poll({ json: next }, 'new-build');
    await page.getByText("Couldn't load the board", { exact: true }).waitFor();
    const reload = page.getByRole('button', { name: 'Reload', exact: true });
    if (buildSource === 'later status frame') {
      assert.equal(await reload.count(), 0);
      await status({ version: next.version, plug: { ...next.plug, assetBuild: 'new-build' } });
    }
    assert.equal(await reload.count(), 1, 'the build prompt is available while the graph is unavailable');
    assert.equal(await page.getByRole('button', { name: 'Try again' }).isVisible(), true);
    await Promise.all([page.waitForEvent('load'), reload.click()]);
    assert.equal(await page.locator('meta[name="plug-console-build"]').getAttribute('content'), 'new-build');
  });
}
