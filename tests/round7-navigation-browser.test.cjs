const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const { graph, id, key, plug, snapshot, ui } = require('./round7-navigation-fixture.cjs');

const origin = 'http://round7-navigation.test';
// Typed addresses use the record's own ID and the project's local ID.
const scopePath = (scope, view) => '#/p/' + encodeURIComponent(scope) + '/' + view;
const issuePath = (name, scope) => '#/i/' + encodeURIComponent(name) + '?' + new URLSearchParams({ scope });
const fullScopePath = (scope, view) => '#/p/' + encodeURIComponent(id(scope)) + '/' + view;
const contentTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
let browser;
before(async () => {
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND'] });
});
after(() => browser?.close());

async function fixture(t, domain = graph) {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block', viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const requests = [], errors = [];
  t.after(async () => { await context.close(); assert.deepEqual(errors, []); });
  page.setDefaultTimeout(3500);
  page.on('pageerror', error => errors.push(error.message));
  await context.addInitScript(() => {
    window.EventSource = class extends EventTarget {};
    Object.defineProperty(window, 'indexedDB', { value: undefined });
    const storage = new Map();
    Object.defineProperty(window, 'localStorage', { value: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    } });
  });
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === origin && route.request().method() === 'GET') {
      if (url.pathname === '/api/ui-graph') return route.fulfill({ json: ui });
      if (url.pathname === '/api/snapshot') return route.fulfill({ json: snapshot });
      if (url.pathname === '/api/graph') return route.fulfill({ json: domain });
      if (url.pathname === '/api/issue') {
        const scope = url.searchParams.get('scope'), record = url.searchParams.get('id');
        requests.push([scope, record]);
        const item = snapshot.items.find(item => id(item.id) === record && id(item.project.split('/')[1]) === scope);
        if (item) return route.fulfill({ json: {
          scopeMode: 'typed', contractGeneration: plug.contractGeneration, incarnation: plug.incarnation,
          scopeNode: scope, recordId: record, id: item.id, revision: item.revision, project: item.project,
          comments: [{ time: snapshot.generatedAt, body: 'Read through ' + item.project }],
        } });
        errors.push('Unexpected issue scope or ID');
      }
      const asset = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      const contentType = contentTypes[path.extname(asset)];
      if (contentType) {
        let body = readFileSync(path.join(__dirname, '../static', asset));
        if (asset === 'index.html') body = body.toString().replace('__ASSET_BUILD__', plug.assetBuild);
        return route.fulfill({ body, contentType });
      }
    }
    errors.push('Unhandled fixture request ' + url.pathname);
    return route.abort();
  });
  return {
    page, requests,
    async open(hash) {
      await page.goto(origin + '/' + hash);
      await page.waitForFunction(() => window.plugConsole?.graph?.['pl:version'] === 1);
    },
  };
}

const activity = (surface, scope) => surface.getByText('Read through ' + key(scope), { exact: true }).waitFor();
const relation = (surface, title) => surface.locator('.psec').filter({ has: surface.page().locator('.psec-h').filter({ hasText: title }) });
const titleLink = (surface, title) => surface.getByRole('link', { name: new RegExp(title, 'i') });

test('scoped issue detail links and clicks use the related record’s admitted project', async t => {
  const { page, requests, open } = await fixture(t);
  await open(scopePath('alpha', 'v/all-issues'));
  const view = page.locator('#view'), peek = page.locator('#peek');
  await view.getByText('Alpha subject', { exact: true }).click();
  await activity(peek, 'alpha');
  const related = relation(peek, /^Related/);
  const parent = peek.locator('.props').getByRole('link', { name: 'Beta parent' });
  assert.equal(await parent.getAttribute('href'), issuePath('parent', 'beta'));
  assert.equal(await titleLink(related, 'Beta related').getAttribute('href'), issuePath('peer', 'beta'));
  assert.equal(await titleLink(related, 'Beta incoming').getAttribute('href'), issuePath('incoming', 'beta'));
  assert.equal(await titleLink(related, 'Shared observer').getAttribute('href'), issuePath('shared', 'alpha'));
  const blocker = titleLink(relation(peek, /^Waiting on/), 'Beta blocker');
  assert.equal(await blocker.getAttribute('href'), issuePath('blocker', 'beta'));
  assert.equal(await peek.getByText(/denied|Unreadable control|Missing facts control|Beta without an edge/i).count(), 0);
  assert.equal(await peek.locator('.props').getByRole('link', { name: 'Beta related' }).count(), 0);
  assert.match(await peek.locator('.props').innerText(), /Owner\s+plug:\/\/\/peer/);
  await blocker.click();
  await activity(peek, 'beta');
  assert.deepEqual(requests, [[id('alpha'), id('subject')], [id('beta'), id('blocker')]]);
  const targetUrl = new URL(page.url());
  assert.equal(new URLSearchParams(targetUrl.hash.split('?')[1]).get('peekScope'), 'beta');
  await open(issuePath('parent', 'beta'));
  await activity(view, 'beta');
  const child = titleLink(relation(view, /^Sub-issues/), 'Alpha subject');
  assert.equal(await child.getAttribute('href'), issuePath('subject', 'alpha'));
  await child.click();
  await activity(view, 'alpha');
  assert.equal(new URL(page.url()).hash, issuePath('subject', 'alpha'));
  await titleLink(relation(view, /^Related/), 'Beta incoming').click();
  await activity(view, 'beta');
  assert.equal(new URL(page.url()).hash, issuePath('incoming', 'beta'));
  assert.deepEqual(requests.at(-1), [id('beta'), id('incoming')]);
});

test('shared links prefer the selected admitting project and an unproved parent stays hidden in Peek', async t => {
  const { page, requests, open } = await fixture(t);
  const view = page.locator('#view'), peek = page.locator('#peek');
  await open(scopePath('gamma', 'v/all-issues'));
  await view.getByText('Shared observer', { exact: true }).click();
  await activity(peek, 'gamma');
  const link = titleLink(relation(peek, /^Related/), 'Beta blocker');
  assert.equal(await link.getAttribute('href'), issuePath('blocker', 'gamma'));
  assert.equal(await titleLink(relation(peek, /^Waiting on/), 'Beta blocker').count(), 0);
  await link.click();
  await peek.getByRole('heading', { name: 'Beta blocker', exact: true }).waitFor();
  await activity(peek, 'gamma');
  assert.deepEqual(requests.at(-1), [id('gamma'), id('blocker')]);

  await open(scopePath('alpha', 'v/all-issues'));
  await view.getByText('Alpha with withheld parent', { exact: true }).click();
  await activity(peek, 'alpha');
  assert.equal(await titleLink(peek, 'Beta without an edge').count(), 0);
  assert.equal(await peek.getByText(/denied|Unreadable control/).count(), 0);
});

test('workspace and scoped bottlenecks and milestone detail open their cross-project blocker', async t => {
  const { page, requests, open } = await fixture(t);
  const view = page.locator('#view'), peek = page.locator('#peek');
  for (const route of ['#/blocked', scopePath('alpha', 'v/blocked-bottleneck')]) {
    await open(route);
    const heading = view.locator('.group-head').getByRole('link', { name: 'Beta blocker' });
    assert.equal(await heading.getAttribute('href'), issuePath('blocker', 'beta'));
    await heading.click();
    await activity(peek, 'beta');
    assert.deepEqual(requests.at(-1), [id('beta'), id('blocker')]);
  }
  for (const route of ['#/milestones', scopePath('alpha', 'v/project-rollups')]) {
    await open(route);
    await view.locator('.mrow').filter({ hasText: /m7/i }).click();
    const row = view.locator('.row').filter({ hasText: /Beta blocker.*holds up/i });
    await row.waitFor();
    await row.click();
    await activity(peek, 'beta');
    assert.deepEqual(requests.at(-1), [id('beta'), id('blocker')]);
    assert.equal(await view.getByText(/denied|Unreadable control/i).count(), 0);
  }
});

test('Changes opens the linked target through its own project and withholds unadmitted targets', async t => {
  const change = (target, title) => ({
    '@id': 'urn:change:' + target, '@type': 'pl:Change', 'pl:kind': 'link', 'pl:title': title,
    'pl:time': snapshot.generatedAt, 'pl:scopeNode': { '@id': id('alpha') }, 'pl:target': { '@id': id('subject') },
    'pl:linkTarget': { '@id': id(target) }, 'pl:to': target, 'pl:op': 'added', 'pl:linkKind': 'related',
  });
  const declaration = { '@id': 'urn:plug-console:projection:Change', '@type': 'pl:NodeType', 'pl:name': 'Change',
    'pl:fields': { time: { 'pl:datatype': 'timestamp' }, kind: { 'pl:datatype': 'string' },
      actor: { 'pl:datatype': 'string' }, summary: { 'pl:datatype': 'string' } } };
  const domain = { ...graph, '@graph': [...graph['@graph'], declaration, change('peer', 'Added related issue'),
    change('unverified', 'Unavailable peer')] };
  const { page, requests, open } = await fixture(t, domain);
  for (const hash of ['#/changes', scopePath('alpha', 'v/changes')]) {
    await open(hash);
    const rows = page.locator('#view .ev .e-what');
    assert.ok(await rows.count(), await page.locator('#view').innerText());
    const link = rows.getByRole('link', { name: /Beta related/ });
    assert.equal(await link.count(), 1);
    assert.equal(await link.getAttribute('href'), issuePath('peer', 'beta'));
    assert.equal(await rows.getByText(/unverified|Unreadable control/i).count(), 0);
    await link.click();
    await activity(page.locator('#peek'), 'beta');
    assert.deepEqual(requests.at(-1), [id('beta'), id('peer')]);
  }
});

test('full-ID project and record addresses still open and normalize to readable ones', async t => {
  const { page, open } = await fixture(t);
  await open(fullScopePath('alpha', 'v/all-issues'));
  await page.waitForFunction(() => location.hash.startsWith('#/p/alpha/'));
  assert.equal(new URL(page.url()).hash, scopePath('alpha', 'v/all-issues'));
  await open('#/i/' + encodeURIComponent(id('parent')) + '?' + new URLSearchParams({ scope: id('beta') }));
  await page.waitForFunction(() => /[?&]scope=beta(&|$)/.test(location.hash));
  assert.match(new URL(page.url()).hash, /^#\/i\/[^?]+\?scope=beta$/);
});
