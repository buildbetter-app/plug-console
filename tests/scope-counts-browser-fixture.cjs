const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const root = path.resolve(__dirname, '..');
const origin = 'http://scope-counts.test';
const ui = JSON.parse(fs.readFileSync(path.join(root, 'ui/default.jsonld'), 'utf8'));
const time = new Date().toISOString();
const fileTypes = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };

function ontology(category = 'active') {
  return {
    types: { issue: { workflow: 'work' }, gate: { workflow: 'work' }, project: {} },
    workflows: { work: { initial: 'doing', statuses: ['doing', 'resolved'] } },
    statuses: { doing: { category: 'active' }, resolved: { category } },
    scope_types: { project: { node_type: 'project' } },
    scope_relations: {
      in_project: {
        directed: true, edge_kind: 'belongs_to', source_types: ['issue', 'gate'], target_scope_types: ['project'],
        membership: { active: { min: 1, max: 3 }, overlay: { mode: 'selected' } },
      },
    },
    edge_kinds: { belongs_to: {} },
  };
}

function item(project, id, title, { type = 'issue', status = 'doing' } = {}) {
  // The status name is stored data. Its category comes from each scope's ontology.
  return { project, id, title, type, status, kind: 'task', revision: 9, priority: 2, labels: [], links: [],
    blockedBy: [], blockedHidden: 0, createdAt: time, lastActivity: time };
}

async function withBoard(mode, catalogs, items, route, check, { beforeLoad } = {}) {
  const snapshot = {
    version: 1, generatedAt: time, items, feed: [],
    projects: Object.entries(catalogs).map(([name, ontology]) => ({
      name, displayName: name.replace(/^project\//, ''), ontology, count: items.filter(row => row.project === name).length,
    })),
    plug: { bootId: 'scope-counts', incarnation: 'fixture-ledger', revision: 9, scopeMode: mode,
      contractGeneration: mode === 'typed' ? 1 : 0, status: 'live', lastOkAt: time, lastCheckAt: time },
  };
  const graph = JSON.parse(execFileSync('python3', ['-IB', '-c', [
    'import json, runpy, sys',
    'def offline(event, args):',
    '    if event.startswith("socket."): raise RuntimeError("offline fixture")',
    'sys.addaudithook(offline)',
    'project = runpy.run_path(sys.argv[1])[sys.argv[2] + "_domain_graph"]',
    'json.dump(project(json.load(sys.stdin)), sys.stdout)',
  ].join('\n'), path.join(root, 'graph.py'), mode], { input: JSON.stringify(snapshot) }));

  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome',
    args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.route('**/*', request => {
      const url = new URL(request.request().url());
      if (url.origin !== origin || request.request().method() !== 'GET') {
        errors.push('Unexpected request ' + url.pathname);
        return request.abort();
      }
      if (url.pathname === '/api/snapshot') return request.fulfill({ json: snapshot });
      if (url.pathname === '/api/graph') return request.fulfill({ json: graph });
      if (url.pathname === '/api/ui-graph') return request.fulfill({ json: ui });
      if (url.pathname === '/api/stream') return request.fulfill({ status: 204 });
      const file = path.join(root, 'static', url.pathname === '/' ? 'index.html' : url.pathname.slice(1));
      if (fs.existsSync(file)) return request.fulfill({ path: file, contentType: fileTypes[path.extname(file)] });
      errors.push('Unexpected path ' + url.pathname);
      return request.abort();
    });
    await beforeLoad?.(page);
    await page.goto(origin + '/' + route);
    await page.locator('#view #scroller').waitFor();
    try {
      await check(page);
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      throw new Error(`${page.url()}\n${await page.locator('#view').innerText()}\n${errors.join('\n')}`, { cause: error });
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

module.exports = { item, ontology, withBoard };
