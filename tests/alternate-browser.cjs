// Use the running dev frontend with exclusively synthetic API responses.
// SCREENSHOT_DIR=/tmp/incident-browser node tests/alternate-browser.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const origin = process.env.PLUG_CONSOLE_TEST_ORIGIN || 'http://127.0.0.1:7791';
const fixtures = path.join(__dirname, '..', 'fixtures');
const fixture = name => JSON.parse(fs.readFileSync(path.join(fixtures, name), 'utf8'));
const ui = fixture('ui-alternate.jsonld');
const now = new Date().toISOString();
const plug = { bootId: 'fixture', incarnation: 'fixture', revision: 1, status: 'live', lastOkAt: now, lastCheckAt: now };
const snapshot = { version: 1, generatedAt: now, plug, projects: [], items: [], feed: [], discovery: {}, me: 'Maya' };
const domain = {
  ...fixture('data.jsonld'), ontology: fixture('ontology.jsonld'), '@id': 'pl:incident-workspace', '@type': 'pl:DomainGraph',
  'pl:version': snapshot.version, 'pl:incarnation': plug.incarnation, 'pl:revision': plug.revision,
  'pl:generatedAt': now, 'pl:me': snapshot.me,
  'pl:freshness': { bootId: plug.bootId, status: plug.status, lastOkAt: plug.lastOkAt, lastCheckAt: plug.lastCheckAt },
};
const ids = ['pl:incident/INC-101', 'pl:incident/INC-102'];
const titles = ['Elevated API latency', 'Webhook delivery retries'];
const sha = data => crypto.createHash('sha256').update(data).digest('hex');

// After a valid first load, deliver one new snapshot and a graph whose boot or
// ledger disagrees with it. The visible graph should advance only after retry.
async function checkMixedGeneration(context, field) {
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const next = { ...snapshot, version: 2, plug: { ...plug, revision: 2 } };
  const paired = { ...domain, 'pl:version': next.version, 'pl:revision': next.plug.revision };
  const mixed = field === 'boot'
    ? { ...paired, 'pl:freshness': { ...paired['pl:freshness'], bootId: 'other-boot' } }
    : { ...paired, 'pl:incarnation': 'other-ledger' };
  let phase = 'initial', connected = false, sendEvent;
  const stream = new Promise(resolve => { sendEvent = resolve; });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET' || new URL(route.request().url()).origin !== origin) return route.abort();
    if (path === '/api/snapshot') return route.fulfill({ json: phase === 'initial' ? snapshot : next });
    if (path === '/api/graph') {
      return route.fulfill({ json: phase === 'initial' ? domain : phase === 'mixed' ? mixed : paired, contentType: 'application/ld+json' });
    }
    if (path === '/api/stream') {
      if (connected) return route.fulfill({ status: 204 });
      connected = true;
      await stream;
      return route.fulfill({ contentType: 'text/event-stream', body: 'event: snapshot\ndata: {"version":2}\n\n' });
    }
    return route.fallback();
  });
  try {
    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForFunction(() => window.plugConsole?.compiled && window.plugConsole.graph['pl:version'] === 1);
    phase = 'mixed';
    sendEvent();
    await page.waitForFunction(() => window.plugConsole.graph['pl:version'] === 2 || document.querySelector('#view [data-act="retry-model"]'));
    assert.equal(await page.evaluate(() => window.plugConsole.graph['pl:version']), snapshot.version,
      'The browser accepted a graph with the wrong ' + field);
    const retry = page.locator('#view [data-act="retry-model"]');
    await retry.waitFor();
    phase = 'recovered';
    await retry.click();
    await page.waitForFunction(() => window.plugConsole.graph['pl:version'] === 2 && !document.querySelector('#view [data-act="retry-model"]'));
  } finally {
    sendEvent();
    await page.close();
  }
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--no-proxy-server', '--disable-extensions'] });
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  let emitUpdate;
  const stream = new Promise(resolve => { emitUpdate = resolve; });
  const failures = [], requests = new Set(), errors = [], assets = {}, passed = [];
  let uiReads = 0, uiRevision = 1, uiRejected = false, connected = false;
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('response', async res => {
    const file = new URL(res.url()).pathname;
    if (file.endsWith('.js') || file === '/app.css') assets[file] = sha(await res.body());
  });
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url());
    if (url.origin !== origin || req.method() !== 'GET') {
      errors.push('Unexpected request ' + req.method() + ' ' + url.origin + url.pathname);
      return route.abort();
    }
    if (!url.pathname.startsWith('/api/')) return route.continue();
    requests.add(url.pathname);
    const json = (data, type = 'application/json') => route.fulfill({ status: 200, contentType: type, body: JSON.stringify(data) });
    if (url.pathname === '/api/snapshot') return json(snapshot);
    if (url.pathname === '/api/status') return json({ version: snapshot.version, plug });
    if (url.pathname === '/api/graph') return json(domain, 'application/ld+json');
    if (url.pathname === '/api/ui-graph') {
      uiReads++;
      return json({ ...ui, 'ui:revision': uiRevision, ...(uiRejected ? { 'ui:error': 'duplicate @id ui:view/incidents' } : {}) }, 'application/ld+json');
    }
    if (url.pathname === '/api/stream') {
      if (connected) return route.fulfill({ status: 204 });
      connected = true;
      await stream;
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'event: ui-graph\ndata: {"revision":2}\n\n' });
    }
    errors.push('Unexpected API request ' + url.pathname);
    return route.fulfill({ status: 404 });
  });
  const test = async (name, check) => {
    try { await check(); passed.push(name); }
    catch (e) { failures.push({ name, reason: e.message }); }
  };
  const shot = async name => {
    if (!process.env.SCREENSHOT_DIR) return;
    fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
    await page.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, name + '.png'), animations: 'disabled' });
  };
  const sidebar = text => page.locator('#sidebar a').filter({ has: page.getByText(text, { exact: true }) });
  const rows = page.locator('#view .row');
  try {
    await page.goto(origin, { waitUntil: 'load' });
    await page.waitForFunction(() => window.plugConsole?.compiled?.views?.incidents);
    await test('browser loads graph paired with the fixture snapshot generation', async () => {
      const generation = await page.evaluate(() => {
        const graph = window.plugConsole.graph;
        return [graph['pl:version'], graph['pl:freshness'].bootId, graph['pl:incarnation'], graph['pl:revision']];
      });
      assert.deepEqual(generation, [snapshot.version, plug.bootId, plug.incarnation, plug.revision]);
    });
    await test('workspace opens declared default view', async () => {
      assert.equal(await page.locator('#view .topbar .ttl').innerText(), 'Incidents');
      assert.equal(await rows.count(), 2);
    });
    await test('a cold tab opens its default list when another page has malformed relation panels', async () => {
      const tab = await context.newPage();
      try {
        const badPage = { '@id': 'ui:page/incident', '@type': 'ui:NodePage', 'ui:sourceType': 'pl:Incident',
          'ui:relations': [null, ['pl:edges.related']] };
        await tab.route(origin + '/api/ui-graph', route => route.fulfill({
          contentType: 'application/ld+json', json: { ...ui, '@graph': [...ui['@graph'], badPage] },
        }));
        await tab.route(origin + '/api/stream', route => route.fulfill({ status: 204 }));
        await tab.goto(origin, { waitUntil: 'load' });
        const incidents = tab.locator('#view .row[data-open]');
        await incidents.first().waitFor({ timeout: 5000 });
        assert.deepEqual(await incidents.evaluateAll(rows => rows.map(row => row.dataset.open)), ids);
        const errors = await tab.evaluate(() => window.plugConsole.compiled.configErrors);
        assert.deepEqual(errors.map(e => [e.code, e.view, e.path]), [
          ['invalid_relation_panel', 'incident', 'relations[0]'],
          ['invalid_relation_panel', 'incident', 'relations[1]'],
        ]);
      } finally {
        await tab.close();
      }
    });
    await sidebar('Incidents').click();
    await rows.first().waitFor();
    await test('list contains two active incidents with severity', async () => {
      assert.deepEqual(await rows.evaluateAll(nodes => nodes.map(n => n.dataset.open)), ids);
      assert.deepEqual(await rows.locator('.title').allTextContents(), titles);
      assert.match(await rows.first().innerText(), /critical/i);
      assert.match(await rows.nth(1).innerText(), /high/i);
    });
    await shot('incident-list');
    await sidebar('Teams').click();
    await test('team rows show the on-call field', async () => {
      const values = await rows.allInnerTexts();
      assert.equal(values.length, 2);
      assert.match(values.join('\n'), /Platform/i);
      assert.match(values.join('\n'), /Support/i);
      assert.match(values.join('\n'), /Maya/);
      assert.match(values.join('\n'), /Devon/);
    });
    await sidebar('Incidents').click();
    const route = await page.evaluate(() => location.hash);
    const view = ui['@graph'].find(n => n['@id'] === 'ui:view/incidents');
    view['ui:layout'] = 'ui:board';
    view['ui:groupBy'] = 'pl:severity';
    ui['@graph'].find(n => n['@type'] === 'ui:SidebarSection')['ui:items'].push({ '@id': 'ui:nav/severity' });
    ui['@graph'].push({ '@id': 'ui:nav/severity', '@type': 'ui:NavItem', 'ui:title': 'Severity board', 'ui:view': { '@id': 'ui:view/incident-board' } });
    await page.keyboard.press('j');
    const selected = await page.locator('#view [data-nav].kbd').getAttribute('data-open');
    uiRevision++;
    emitUpdate();
    await sidebar('Severity board').waitFor();
    await page.locator('#view .board-col').first().waitFor();
    await test('UI graph edit preserves route and creates two board columns', async () => {
      assert.equal(await page.evaluate(() => location.hash), route);
      assert.equal(selected, ids[0]);
      assert.equal(await page.locator('#view [data-nav].kbd').getAttribute('data-open'), selected);
      assert(uiReads >= 2, 'Open browser should refetch the edited UI document');
      assert.equal(await page.evaluate(() => window.plugConsole.uiGraph['ui:revision']), uiRevision, 'Browser uses the edited UI graph');
      const cols = await page.locator('#view .board-col').evaluateAll(columns => columns.map(column => ({
        severity: column.getAttribute('aria-label'), ids: Array.from(column.querySelectorAll('.card'), card => card.dataset.open),
        titles: Array.from(column.querySelectorAll('.card-title'), element => element.textContent)
      })));
      assert.deepEqual(cols, ids.map((id, i) => ({ severity: ['critical', 'high'][i], ids: [id], titles: [titles[i]] })));
    });
    await shot('incident-board');
    await sidebar('Severity board').click();
    await test('new sidebar link opens the declared view', async () => {
      assert.equal(await page.locator('#view .topbar .ttl').innerText(), 'By severity');
      assert.equal(await page.locator('#view .board-col').count(), 2);
    });
    await shot('incident-added-navigation');
    await sidebar('Teams').click();
    await test('command palette opens the added navigation item', async () => {
      await page.keyboard.press('Control+k');
      try {
        await page.locator('#pal-input').fill('Severity board');
        await page.getByRole('option', { name: /severity board/i }).click();
        await page.waitForFunction(() => document.querySelector('#view .topbar .ttl')?.textContent === 'By severity');
      } finally {
        await page.keyboard.press('Escape');
      }
    });
    await test('command palette finds an incident by title', async () => {
      await page.keyboard.press('Control+k');
      try {
        await page.locator('#pal-input').fill('API latency');
        const options = page.getByRole('option');
        await options.first().waitFor();
        assert.equal(await options.count(), 1);
        assert.match(await options.first().innerText(), /Elevated API latency/);
      } finally {
        await page.keyboard.press('Escape');
      }
    });
    await test('rejected UI edit keeps valid rows and clears its workspace diagnostic', async () => {
      await sidebar('Incidents').click();
      await page.waitForFunction(() => document.querySelector('#view .topbar .ttl')?.textContent === 'Incidents');
      try {
        uiRejected = true;
        uiRevision++;
        await page.evaluate(() => window.dispatchEvent(new Event('plug-model-refresh')));
        await page.waitForFunction(() => window.plugConsole.configErrors.some(error => error.code === 'ui_graph_invalid'));
        for (const id of ids) await page.locator(`#view [data-open="${id}"]`).first().waitFor();
        assert.deepEqual(await page.evaluate(() => window.plugConsole.compiled.views.incidents.configErrors), []);
        assert.match(await page.locator('body').innerText(), /UI configuration has .*problem/i);
        uiRejected = false;
        uiRevision++;
        await page.evaluate(() => window.dispatchEvent(new Event('plug-model-refresh')));
        await page.waitForFunction(() => !window.plugConsole.configErrors.some(error => error.code === 'ui_graph_invalid'));
        for (const id of ids) await page.locator(`#view [data-open="${id}"]`).first().waitFor();
      } finally {
        if (uiRejected) {
          uiRejected = false;
          uiRevision++;
          await page.evaluate(() => window.dispatchEvent(new Event('plug-model-refresh')));
          await page.waitForFunction(() => !window.plugConsole.configErrors.some(error => error.code === 'ui_graph_invalid'));
        }
      }
    });
    await test('configuration and browser are error-free', async () => {
      assert.deepEqual(await page.evaluate(() => window.plugConsole.configErrors), []);
      assert.deepEqual(errors, []);
    });
    for (const field of ['boot', 'incarnation']) {
      await test('mixed ' + field + ' retains the prior pair until a coherent retry', () => checkMixedGeneration(context, field));
    }
  } catch (error) {
    failures.push({ name: 'browser flow', reason: error.message });
  } finally {
    emitUpdate();
    await context.close();
    await browser.close();
  }
  console.log(JSON.stringify({ passed, failures, requests: [...requests], assets, uiReads }, null, 2));
  process.exitCode = failures.length ? 1 : 0;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
