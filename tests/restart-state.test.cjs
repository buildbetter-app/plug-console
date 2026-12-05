// Replay HTTP publications captured from real console processes against a
// marked loopback Plug fixture. The browser keeps its actual localStorage.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://restart-fixture.test';
const config = fs.readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8');
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

test('inventory#5 keeps only reauthorized typed scope preferences and receipts across a restart', async t => {
  const fixture = JSON.parse(execFileSync('python3', ['-B', '-m', 'tests.test_restart_state', 'marked-browser-publications'],
    { cwd: root, timeout: 30_000 }));
  let current = fixture.before;
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND'],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addInitScript(() => {
    window.EventSource = class extends EventTarget { constructor() { super(); window.fixtureStream = this; } };
  });
  const errors = [];
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') {
      errors.push('Unexpected request ' + url.href);
      return route.abort();
    }
    if (url.pathname === '/api/snapshot') return route.fulfill({ json: current[0] });
    if (url.pathname === '/api/graph') return route.fulfill({ json: current[1] });
    if (url.pathname === '/api/ui-graph') return route.fulfill({ contentType: 'application/ld+json', body: config });
    if (url.pathname === '/') {
      const html = fs.readFileSync(path.join(root, 'static/index.html'), 'utf8');
      return route.fulfill({ contentType: 'text/html', body: html.replace('__ASSET_BUILD__', fixture.before[0].plug.assetBuild) });
    }
    const file = path.join(root, 'static', url.pathname.slice(1));
    if (fs.existsSync(file)) return route.fulfill({ path: file, contentType: mime[path.extname(file)] });
    errors.push('Missing asset ' + url.pathname);
    return route.abort();
  });

  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  const liveGraph = () => page.waitForFunction(({ version, plug }) => {
    const graph = window.plugConsole?.graph;
    return graph?.['pl:version'] === version && graph['pl:freshness']?.bootId === plug.bootId &&
      (plug.status !== 'live' || !!window.plugConsole?.compiled);
  }, current[0]);
  async function goto(route) {
    await page.goto(origin + '/#/' + route);
    await liveGraph();
  }
  async function publish(next) {
    current = next;
    await page.evaluate(({ version, plug }) => window.fixtureStream.dispatchEvent(
      new MessageEvent('status', { data: JSON.stringify({ version, plug }) })), current[0]);
    await liveGraph();
  }

  const oldPicker = page.locator('#onto-scope');
  const mainGroup = page.locator(`#view [data-toggle$=":${fixture.main}"]`);
  const otherGroup = page.locator(`#view [data-toggle$=":${fixture.other}"]`);
  const readAll = page.locator('#view [data-act="read-all"]');
  const unread = page.locator('#view .ev .unread');
  const storage = () => page.evaluate(() => Object.fromEntries(['prefs', 'collapsed', 'read', 'scopeProjection']
    .map(key => [key, JSON.parse(localStorage.getItem('plugc.' + key))])));
  const groupKey = group => group.getAttribute('data-toggle');
  const groupsRoute = 'issues?groupBy=project';
  await goto('ontology');
  assert.equal(await oldPicker.count(), 0);
  // Existing tabs may still have this preference from the pre-G selector.
  await page.evaluate(id => localStorage.setItem('plugc.prefs', JSON.stringify({ ontologyScope: id })), fixture.main);
  await goto(groupsRoute);
  const mainKey = await groupKey(mainGroup), otherKey = await groupKey(otherGroup);
  await mainGroup.click({ position: { x: 6, y: 12 } });
  await otherGroup.click({ position: { x: 6, y: 12 } });
  assert.equal(await mainGroup.getAttribute('aria-expanded'), 'false');
  assert.equal(await otherGroup.getAttribute('aria-expanded'), 'false');
  await goto('changes');
  await readAll.click();
  await readAll.waitFor({ state: 'detached' });
  // The unread UI updates optimistically. Capture the restart state after the receipt transaction commits.
  await page.waitForFunction(() => JSON.parse(localStorage.getItem('plugc.read'))?.events?.length === 2);
  const saved = await storage();
  assert.equal(saved.read.events.length, 2);

  await publish(fixture.starting);
  assert.deepEqual(await storage(), saved, 'withheld startup pair leaves the previous qualified preferences intact');
  await publish(fixture.after);
  await goto('ontology');
  assert.equal(await oldPicker.count(), 0);
  const selectedAfterRestart = (await storage()).prefs.ontologyScope;
  await goto(groupsRoute);
  const expandedAfterRestart = await mainGroup.getAttribute('aria-expanded');
  await goto('changes');
  assert.deepEqual({
    selected: selectedAfterRestart, expanded: expandedAfterRestart, unread: await unread.count(),
  }, { selected: fixture.main, expanded: 'false', unread: 0 });

  await page.reload();
  await liveGraph();
  assert.equal(await unread.count(), 0);
  await publish(fixture.withdrawn);
  const narrower = await storage();
  assert.equal(narrower.prefs.ontologyScope, '');
  assert.equal(narrower.collapsed[mainKey], undefined);
  assert.equal(narrower.collapsed[otherKey], true);
  assert.equal(narrower.read.events.length, 1);

  await publish(fixture.readmitted);
  assert.equal(await unread.count(), 1);
  await goto(groupsRoute);
  assert.equal(await mainGroup.getAttribute('aria-expanded'), 'true');
  assert.equal(await otherGroup.getAttribute('aria-expanded'), 'false');
  assert.deepEqual(errors, []);
});
