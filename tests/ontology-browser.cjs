// The dev server supplies static assets only. All API responses come from this fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const origin = process.env.PLUG_CONSOLE_TEST_ORIGIN || 'http://127.0.0.1:7791';
const now = new Date().toISOString();
const plug = { bootId: 'ontology-fixture', incarnation: 'fixture', revision: 1, status: 'live', lastOkAt: now, lastCheckAt: now };
const enumField = { type: 'enum', label: 'Alert level', values: ['low', 'critical'], required: true };
const project = (name, severity, stage) => ({
  name, count: 0, head: 1, fetchedAt: now,
  ontology: {
    statuses: { queued: { category: 'unstarted' }, [stage]: { category: 'wip' }, detached: { category: 'frozen' } },
    types: {
      incident: { workflow: 'triage', fields: { severity } },
      responder: { fields: { incident: { type: 'node_ref', target_types: ['incident'] } } },
    },
    workflows: { triage: { initial: 'queued', slots: { claim: stage }, statuses: ['queued', stage],
      transitions: [{ from: ['queued'], to: stage }, { to: 'queued' }] } },
  },
});
const projects = [project('pager', enumField, 'investigating'), project('service', { type: 'integer' }, 'responding')];
const snapshot = { version: 1, generatedAt: now, me: 'Maya', plug, projects, items: [], feed: [], discovery: {} };

function projectFixture() {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ontology-browser-'));
  try {
    const python = 'import json,sys\nfrom server import project_domain_graph\njson.dump(project_domain_graph(json.load(sys.stdin)), sys.stdout)';
    return JSON.parse(execFileSync('python3', ['-B', '-c', python], {
      cwd: root, input: JSON.stringify(snapshot), env: { PATH: process.env.PATH, PLUG_CONSOLE_STATE: state },
    }));
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
}

async function main() {
  const graph = projectFixture();
  const scopes = Object.fromEntries(graph['@graph'].filter(n => n['@type'] === 'pl:Project').map(n => [n['pl:name'], n['@id']]));
  const ui = JSON.parse(fs.readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8'));
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', args: ['--disable-extensions', '--no-proxy-server'] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const errors = [];
  context.on('page', page => {
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET' && url.origin === origin) {
      if (!url.pathname.startsWith('/api/')) return route.continue();
      switch (url.pathname) {
        case '/api/snapshot': return route.fulfill({ json: snapshot });
        case '/api/status': return route.fulfill({ json: { version: snapshot.version, plug } });
        case '/api/graph': return route.fulfill({ json: graph, contentType: 'application/ld+json' });
        case '/api/ui-graph': return route.fulfill({ json: ui, contentType: 'application/ld+json' });
        case '/api/stream': return route.fulfill({ status: 204 });
      }
    }
    errors.push('Unexpected request ' + route.request().method() + ' ' + url.pathname);
    return route.abort();
  });
  try {
    const page = await context.newPage();
    await page.goto(origin, { waitUntil: 'load' });
    await page.locator('#sidebar').getByRole('link', { name: 'Ontology', exact: true }).click();
    assert.equal(new URL(page.url()).hash, '#/ontology');
    assert.equal(await page.locator('#onto-scope').count(), 0);
    const field = page.locator('.onto-field');
    const card = type => page.locator('.onto-type[data-val="' + type + '"]');
    const revealType = async type => {
      await card(type).click();
      assert.equal(await card(type).getAttribute('aria-pressed'), 'true');
    };

    await page.goto(origin + '/#/p/pager/ontology');
    await revealType('incident');
    assert.equal(await field.count(), 1);
    assert.match(await field.innerText(), /severity/);
    assert.match(await field.innerText(), /Alert level/);
    assert.equal(await field.locator('.of-type').innerText(), 'enum');
    assert.equal(await field.getByLabel('required').count(), 1);
    assert.deepEqual(await field.locator('.chip').allTextContents(), ['low', 'critical']);
    const statuses = page.locator('.onto-status');
    assert.equal(await statuses.count(), 2);
    assert.match(await statuses.filter({ hasText: 'Queued' }).innerText(), /Start/);
    const transitions = await page.locator('.onto-trans[data-transition]').allInnerTexts();
    assert(transitions.some(t => /From any other status\s*→\s*Queued/i.test(t)));
    assert(transitions.some(t => /From\s*Queued\s*→\s*Investigating/i.test(t)));
    await page.getByText('Detached', { exact: true }).waitFor();
    await revealType('responder');
    assert.equal(await field.locator('.of-type').innerText(), 'node_ref');
    assert.match(await field.locator('.of-extra').innerText(), /incident/i);
    await page.goto(origin + '/#/p/service/ontology');
    await revealType('incident');
    assert.equal(await field.locator('.of-type').innerText(), 'integer');
    assert.equal(await field.locator('.chip').count(), 0);
    await page.locator('.onto-raw summary').click();
    const published = JSON.parse(await page.locator('.onto-raw pre').innerText());
    assert.equal(published.scopeId, scopes.service);
    assert.equal(published.workflows[0].slots.claim, 'responding');

    // A fresh tab can open a pre-G scoped bookmark directly.
    const scoped = await context.newPage();
    await scoped.goto(origin + '/#/p/pager/ontology', { waitUntil: 'load' });
    await scoped.locator('.onto-type[data-val="incident"]').click();
    assert.equal(await scoped.locator('#onto-scope').count(), 0);
    assert.equal(await scoped.locator('.onto-field .of-type').innerText(), 'enum');
    assert.equal(await scoped.locator('.onto-status').filter({ hasText: 'Responding' }).count(), 0);
    assert.deepEqual(await scoped.evaluate(() => window.plugConsole.compiled.views.ontology.configErrors), []);
    assert.deepEqual(errors, []);
    console.log('PASS ontology browser: sidebar, scope bookmarks, types, fields, statuses, rules, published declarations and scoped bookmark.');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
