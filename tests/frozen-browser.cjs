// Replay two committed frontends against a saved snapshot, without starting a Plug client.
// FROZEN_SNAPSHOT=... OLD_REF=... NEW_REF=... SCREENSHOT_DIR=... node tests/frozen-browser.cjs [--smoke]
// Set PLAYWRIGHT_MODULE and CHROME_PATH to use another existing Playwright/Chrome installation.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const required = key => {
  assert(process.env[key], `Set ${key}.`);
  return process.env[key];
};
const snapshotPath = path.resolve(required('FROZEN_SNAPSHOT'));
const dest = path.resolve(required('SCREENSHOT_DIR'));
const refs = { old: required('OLD_REF'), new: required('NEW_REF') };
const bytes = fs.readFileSync(snapshotPath);
const snap = JSON.parse(bytes);
const byId = new Map(snap.items.map(n => [n.id, n]));
const sha = data => createHash('sha256').update(data).digest('hex');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { maxBuffer: 64 * 1024 * 1024 });
const versions = Object.fromEntries(Object.entries(refs).map(([key, ref]) => [key,
  git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').toString().trim()]));
const json = (file, value) => fs.writeFileSync(path.join(dest, file), JSON.stringify(value, null, 2) + '\n');
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png' };
const workspace = [
  ['inbox','Needs you','Needs you','.row'], ['changes','Changes','Changes','.ev'],
  ['active','In progress','In progress','.row'], ['blocked','Blocked','Blocked','.row'],
  ['milestones','Milestones','Milestones','.mrow'], ['ready','Ready to start','Ready to start','.row'],
  ['issues','All issues','Issues','.row'],
];
const replayRequests = [];
const results = { old: [], new: [] };

function inputs() {
  const assets = {};
  for (const [version, commit] of Object.entries(versions)) {
    const names = git('ls-tree','-r','--name-only',commit,'static/').toString().trim().split('\n');
    assets[version] = new Map(names.map(name => [name.slice('static'.length), git('show', commit + ':' + name)]));
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'plug-frozen-'));
  try {
    const sources = git('ls-tree','--name-only', versions.new).toString().split('\n').filter(name => name.endsWith('.py'));
    sources.push('ui/default.jsonld');
    for (const name of sources) {
      const target = path.join(temp, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, git('show', versions.new + ':' + name));
    }
    const state = path.join(temp,'state');
    fs.mkdirSync(state);
    const projection = `
import json, sys
# Projection is pure. Fail immediately if an import or adapter attempts an RPC.
def offline(event, args):
    if event.startswith('socket.connect') or event == 'socket.getaddrinfo':
        raise RuntimeError('Frozen graph projection attempted a network connection')
sys.addaudithook(offline)
from server import project_domain_graph
json.dump(project_domain_graph(json.load(sys.stdin)), sys.stdout, separators=(',', ':'))
`;
    const graph = execFileSync('python3', ['-B','-c',projection], { cwd: temp, input: bytes,
      env: { PATH: process.env.PATH, PLUG_CONSOLE_STATE: state }, maxBuffer: 64 * 1024 * 1024 });
    const ui = fs.readFileSync(path.join(temp, 'ui/default.jsonld'));
    const nodes = JSON.parse(graph)['@graph'];
    const projects = nodes.filter(n => n['@type'] === 'pl:Project');
    const recordIds = new Map(nodes.filter(n => byId.has(n['pl:fields']?.id)).map(n => [n['@id'], n['pl:fields'].id]));
    const scopes = new Map(projects.map(n => [n['@id'], n['pl:name']]));
    return { assets, graph, ui, projects, recordIds, scopes };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

function replay(version, inputs) {
  return createServer((req,res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const request = { version, method: req.method, path: pathname };
    replayRequests.push(request);
    const send = (status, type, body) => {
      res.writeHead(status, {'Content-Type':type, 'Cache-Control':'no-store', 'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'"});
      res.end(body);
    };
    if (req.method !== 'GET') return send(405, 'text/plain', 'Use GET');
    if (pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control':'no-store' });
      res.write(': frozen snapshot\n\n');
      return;
    }
    if (pathname === '/api/snapshot') return send(200, 'application/json', bytes);
    if (pathname === '/api/status') return send(200, 'application/json', JSON.stringify({ version: snap.version, plug: snap.plug }));
    if (pathname === '/api/graph' && version === 'new') return send(200, 'application/ld+json', inputs.graph);
    if (pathname === '/api/ui-graph' && version === 'new') return send(200, 'application/ld+json', inputs.ui);
    // Snapshot-only evidence cannot reconstruct comment bodies, leases or imported notes.
    // Exercise a record confirmed to have zero comments, without seeding a fictitious history.
    if (pathname === '/api/issue') {
      const id = searchParams.get('id');
      const scope = searchParams.get('scope');
      const project = searchParams.get('project');
      request.selectors = {id, scope, project};
      const useScope = version === 'new';
      const valid = useScope ? scope && !project && inputs.scopes.has(scope) : project && !scope;
      const item = valid && byId.get(useScope ? inputs.recordIds.get(id) : id);
      const selectedName = useScope ? inputs.scopes.get(scope) : project;
      if (item && item.project === selectedName && item.commentCount === 0 && item.historyLoaded) {
        request.recordId = item.id;
        return send(200, 'application/json', JSON.stringify({ id:item.id, project:item.project, revision:item.revision,
          incarnation:snap.plug.incarnation, comments:[], imported:{}, lease:null, leaseCheckedAt:null }));
      }
    }
    const file = pathname === '/' ? '/index.html' : pathname;
    const asset = inputs.assets[version].get(file);
    return asset ? send(200, mime[path.extname(file)] || 'application/octet-stream', asset) : send(404, 'text/plain', 'Absent from frozen inputs');
  });
}

async function sidebar(page) {
  return page.locator('#sidebar a[href]').evaluateAll(links => links.map(a => ({
    href:a.getAttribute('href'), scoped:a.matches('.nav-sub'), label:(a.querySelector('.label') || a).textContent.trim(), count:a.querySelector('.count')?.textContent.trim() || '',
  })));
}

async function metrics(page) {
  return page.evaluate(() => {
    const view = document.querySelector('#view');
    // CSS-disclosed rows remain available through scrolling. Closed groups and
    // records behind the mobile navigation drawer are not displayed in the list.
    const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible' &&
      !el.closest('[hidden],[inert],[aria-hidden="true"]');
    const rows = document.body.classList.contains('nav-open') ? [] : Array.from(view.querySelectorAll('.row,.mrow,.ev')).filter(visible);
    const title = el => el.querySelector('.title,.m-title,.e-title')?.textContent.trim();
    const sample = rows.slice(0, 3).map(el => {
      const event = el.matches('.ev');
      return { kind: event ? 'event' : el.matches('.mrow') ? 'rollup' : 'row', title: title(el),
        id: el.querySelector('.rid')?.textContent.trim() || null,
        activity: event ? el.querySelector('.age')?.getAttribute('title') : null,
        eventKind: event ? el.querySelector('[class*="ek-"]')?.className : null };
    });
    return {
      hash:location.hash, title:document.title, topbar:view.querySelector('.topbar')?.textContent.trim(),
      // Keep adjacent header badges distinct: 17 working and 1 moving must not become "171".
      headerNumbers:Array.from(view.querySelector('.topbar')?.childNodes || [], n => n.textContent).join(' ').match(/\d+/g) || [],
      headline:view.querySelector('.topbar > .count')?.textContent.trim() || '',
      dayTotals:Array.from(view.querySelectorAll('.day .c'), el => el.textContent.trim()),
      groups:Array.from(view.querySelectorAll('.group'), g => ({title:g.querySelector('.g-title')?.textContent.trim(),
        count:g.querySelector('.g-count')?.textContent.trim(), rendered:Array.from(g.querySelectorAll('.row,.mrow,.ev')).filter(visible).length})),
      rendered:rows.length, visibleSample:sample, firstItem:sample[0]?.title,
      tiles:Array.from(view.querySelectorAll('.stat'), t => [t.querySelector('.l')?.textContent, t.querySelector('.n')?.textContent]),
      configErrors:window.plugConsole?.configErrors || [], bodyOverflows:document.documentElement.scrollWidth > innerWidth,
    };
  });
}

async function check(browser, version, inputs, scope) {
  const server = replay(version, inputs);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext({ timezoneId:'UTC', locale:'en-US', deviceScaleFactor:1, serviceWorkers:'block' });
  context.setDefaultTimeout(5500);
  const page = await context.newPage();
  const errors = [];
  await context.route('**/*', route => {
    if (new URL(route.request().url()).origin === origin) return route.continue();
    errors.push('Unexpected external browser request');
    return route.abort('blockedbyclient');
  });
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('response', r => { if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`); });
  await page.clock.setFixedTime(new Date(snap.generatedAt));
  const follow = hash => page.evaluate(h => { location.hash = h; }, hash);
  const rawId = id => inputs.recordIds.get(id) || id;
  const readyView = async (selector, topbarText) => {
    await page.waitForFunction(([selector,text]) => !!document.querySelector('#view ' + selector) &&
      document.querySelector('#view .topbar')?.textContent.toLowerCase().includes(text.toLowerCase()), [selector,topbarText]);
  };
  const smoke = process.argv.includes('--smoke');
  const profiles = smoke ? [[1440,900]] : [[1440,900],[1024,768],[390,844]];
  const themes = smoke ? ['light'] : ['light','dark'];
  try {
    await page.goto(origin, {waitUntil:'load'});
    try {
      await page.waitForFunction(version => document.querySelector('#sidebar a[href]') && (version === 'old' || window.plugConsole?.model),
        version, {timeout:15000});
    } catch (err) {
      const visible = (await page.locator('#view').innerText()).slice(0,240);
      throw new Error(version + ' did not initialize: ' + [visible, ...errors, err.message].join(' | '));
    }
    for (const [width,height] of profiles) for (const theme of themes) {
      await page.setViewportSize({width,height});
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'});
      await page.waitForFunction(theme => document.documentElement.dataset.theme === theme, theme);
      async function shot(route, action, afterCapture) {
        const row = {version,width,height,theme,route,passed:false};
        try {
          const extra = await action();
          await page.evaluate(() => document.fonts.ready);
          Object.assign(row, await metrics(page), extra);
          assert.deepEqual(row.configErrors, []);
          assert.equal(row.bodyOverflows, false, 'Horizontal page overflow');
          assert.deepEqual(errors, [], 'Browser errors');
          row.passed = true;
        } catch (e) {
          Object.assign(row, await metrics(page));
          row.error = e.message;
          row.debug = (await page.locator('#view').innerText()).slice(0,240);
        }
        row.browserErrors = [...errors];
        const png = await page.screenshot({path:path.join(dest,version,`${theme}-${width}x${height}-${route}.png`),animations:'disabled'});
        assert.equal(png.readUInt32BE(16),width);
        assert.equal(png.readUInt32BE(20),height);
        row.screenshotSha256 = sha(png);
        if (row.passed && afterCapture) {
          try { Object.assign(row, await afterCapture(row)); }
          catch (e) { row.passed = false; row.error = e.message; }
        }
        results[version].push(row);
        json(version+'/results.json', results[version]);
      }
      for (const [route,label,title,selector] of workspace) {
        await shot(route, async () => {
          const link = (await sidebar(page)).find(l => l.label === label);
          if (!link) assert(version === 'old' && route === 'ready', `Missing workspace link ${label}`);
          await follow(link?.href || '#/ready');
          await readyView(selector, title);
          assert((await metrics(page)).firstItem, 'Empty first item');
        }, route === 'ready' ? async row => {
          const total = Number(row.headline);
          assert(Number.isInteger(total) && total > 0, 'Missing Ready headline count');
          const ids = () => page.locator('#view .row[data-open]:visible').evaluateAll(elements => elements.map(el => el.dataset.open));
          const initial = await ids();
          if (initial.length < total) {
            const remainder = total - initial.length;
            const more = page.getByRole('button', { name: 'Show ' + remainder + ' more', exact: true });
            assert.equal(await more.count(), 1, 'Missing Ready pagination control for the remaining records');
            await more.click();
            await page.waitForFunction(n => document.querySelectorAll('#view .row[data-open]').length === n, total);
          }
          const complete = (await ids()).map(rawId);
          assert.equal(complete.length, total, 'Ready headline and fully expanded list differ');
          assert.equal(new Set(complete).size, total, 'Ready contains duplicate records');
          assert(complete.every(id => byId.has(id)), 'Ready contains an unknown record');
          if (initial.length < total) {
            // Expansion is page-local. Restore the initial disclosure for later profiles.
            await page.reload({waitUntil:'load'});
            await readyView('.row', 'Ready');
          }
          return {readyIds:complete};
        } : undefined);
        if (route === 'blocked') {
          await shot('blocked-by-issue', async () => {
            await page.locator('#view button, #view [data-layout-link]').filter({hasText:/^(by issue|blocked by issue)$/i}).click();
            await readyView('.row','Blocked');
            assert((await metrics(page)).firstItem, 'Empty blocked-by-issue list');
            assert.equal(await page.locator('#view .g-impact').count(), 0, 'Still showing bottleneck groups');
          });
          const reset = page.locator('#view button, #view [data-layout-link]').filter({hasText:/^(by bottleneck|blocked)$/i});
          await reset.click();
          await page.locator('#view .g-impact').first().waitFor({state:'visible'});
        }
      }
      const nav = await sidebar(page);
      const workspaceCounts = links => Object.fromEntries(links.filter(l => !l.scoped && workspace.some(w => w[1] === l.label)).map(l => [l.label,l.count]));
      const badges = workspaceCounts(nav);
      await shot('sidebar', async () => {
        if (await page.getByRole('button',{name:'Open navigation'}).isVisible()) await page.getByRole('button',{name:'Open navigation'}).click();
        const first = page.locator('#sidebar .nav-item').first();
        const box = await first.boundingBox();
        assert(box && box.x >= 0 && box.x < width && box.y >= 0 && box.y < height, 'Navigation is outside the viewport');
        return {links:nav};
      });
      if (await page.locator('body.nav-open').count()) await page.keyboard.press('Escape');
      const scopeHref = nav.find(l => l.label === scope['pl:name'])?.href;
      let scopedHref;
      await shot('scope', async () => {
        assert(scopeHref, 'Missing scope in sidebar');
        await follow(scopeHref);
        await readyView('.overview .stat', scope['pl:name']);
        assert((await metrics(page)).tiles.length > 0, 'No overview tiles');
        assert.deepEqual(workspaceCounts(await sidebar(page)), badges, 'Scoped overview changed workspace counts');
        scopedHref = (await sidebar(page)).find(l => l.scoped && ['Issues','All issues'].includes(l.label))?.href;
      });
      const visibleRows = () => page.locator('#view .row[data-open]:visible').evaluateAll(rows => rows.map(r => r.dataset.open));
      await shot('scoped-issues', async () => {
        assert(scopedHref, 'Missing scoped Issues navigation');
        await follow(scopedHref);
        await readyView('.row', 'Issues');
        await page.waitForFunction(scope => document.querySelector('#view .topbar')?.textContent.includes(scope), scope['pl:name']);
        const ids = (await visibleRows()).map(rawId);
        assert(ids.length && ids.every(id => byId.get(id)?.project === scope['pl:name']), 'Found records outside the selected scope');
        assert.deepEqual(workspaceCounts(await sidebar(page)), badges);
        if (version === 'new') {
          // Verify compatibility links and opaque identifiers against the same route and rows.
          for (const ref of [scope['@id'],scope['pl:slug'] || scope['pl:name']]) {
            await follow('#/p/' + encodeURIComponent(ref) + '/issues');
            // Let hashchange dispatch before inspecting the newly rendered route.
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
            await readyView('.row',scope['pl:name']);
            assert.deepEqual((await visibleRows()).map(rawId), ids, 'ID/slug scoped row mismatch');
            assert.deepEqual(workspaceCounts(await sidebar(page)), badges);
          }
        }
        return {scopeId:scope['@id'],visibleIds:ids};
      });
      await shot('node', async () => {
        assert(scopedHref);
        await follow(scopedHref);
        await readyView('.row',scope['pl:name']);
        const entry = (await visibleRows()).map(link => ({link, item:byId.get(rawId(link))})).find(({item}) =>
          item?.project === scope['pl:name'] && item.historyLoaded && item.commentCount === 0 && item.cls !== 'working');
        assert(entry,'Need a visible scoped record with complete empty comment history');
        const rows = page.locator('#view .row[data-open]:visible');
        const index = (await visibleRows()).indexOf(entry.link);
        await rows.nth(index).click();
        const full = page.getByRole('link',{name:/open full page/i}).first();
        await full.click();
        const heading = () => page.waitForFunction(title => Array.from(document.querySelectorAll('#view h1,#view h2')).some(h => h.textContent.trim() === title), entry.item.title);
        await heading();
        await page.waitForFunction(() => {
          const detail = document.querySelector('#detail-extra');
          return !!detail && !detail.querySelector('.skeleton,[data-act="retry-detail"]') && detail.textContent.trim().length > 0;
        });
        assert(replayRequests.some(r => r.version === version && r.path === '/api/issue' && r.recordId === entry.item.id),
          'The selected record did not load a verified detail response');
        const linkedHash = await page.evaluate(() => location.hash);
        if (version === 'new') {
          const node = JSON.parse(inputs.graph)['@graph'].find(n => n['pl:fields']?.id === entry.item.id);
          assert(node, 'Selected record has no projected node');
          const parts = linkedHash.split('/');
          const index = parts.findIndex(part => [node['@id'], entry.item.id].includes(decodeURIComponent(part)));
          assert(index >= 0, 'Missing selected record identity in its page link');
          parts[index] = encodeURIComponent(node['@id']);
          await follow(parts.join('/'));
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await heading();
        }
        assert.deepEqual(workspaceCounts(await sidebar(page)), badges);
        return {linkedHash, recordId:entry.item.id, recordTitle:entry.item.title};
      });
      console.log(`${version} ${width}x${height} ${theme} (${results[version].filter(r => !r.passed).length} failures so far)`);
    }
  } finally {
    await context.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function main() {
  assert(!fs.existsSync(dest) || !fs.readdirSync(dest).length, 'Choose a new or empty SCREENSHOT_DIR');
  fs.mkdirSync(dest,{recursive:true});
  for (const version of Object.keys(versions)) fs.mkdirSync(path.join(dest,version));
  const data = inputs();
  const scope = data.projects.sort((a,b) => b['pl:recordCount'] - a['pl:recordCount'])[0];
  assert(scope,'Snapshot must contain a populated scope');
  json('source.json',{ versions, snapshot:snapshotPath, snapshotSha256:sha(bytes), graphSha256:sha(data.graph),
    uiSha256:sha(data.ui), updated:snap.generatedAt, revision:snap.plug.revision, scope:scope['@id'],
    detail:'Snapshot row and verified empty comments. Imported notes and leases are outside this replay.' });
  const playwright = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
  const browser = await playwright.chromium.launch({executablePath:process.env.CHROME_PATH || '/usr/bin/google-chrome', args:['--no-proxy-server','--disable-extensions','--no-first-run']});
  try { for (const version of Object.keys(versions)) await check(browser,version,data,scope); }
  finally { await browser.close(); json('requests.json',replayRequests); }
  const counts = [];
  const semantic = [];
  const comparisons = results.old.map((a,i) => {
    const b = results.new[i];
    assert.deepEqual([a.width,a.height,a.theme,a.route], [b.width,b.height,b.theme,b.route]);
    const differences = {};
    for (const field of ['headline','topbar','groups','rendered','firstItem','tiles','recordId','visibleIds']) {
      if (JSON.stringify(a[field]) !== JSON.stringify(b[field])) differences[field] = [a[field],b[field]];
    }
    if (a.passed && b.passed) {
      const compare = (metric, baseline, candidate) => counts.push({
        width:a.width,height:a.height,theme:a.theme,route:a.route,metric,baseline,candidate,
        match:JSON.stringify(baseline) === JSON.stringify(candidate),
      });
      const semanticCheck = (metric, baseline, candidate) => semantic.push({
        width:a.width, height:a.height, theme:a.theme, route:a.route, metric, baseline, candidate,
        match:JSON.stringify(baseline) === JSON.stringify(candidate),
      });
      if (a.route === 'node') semanticCheck('selected detail ID', a.recordId, b.recordId);
      else if (a.route === 'sidebar') {
        const legacyLabels = workspace.filter(([route]) => route !== 'ready').map(([,label]) => label);
        const labels = row => row.links.map(link => link.label).filter(label => legacyLabels.includes(label)).sort();
        assert.deepEqual(labels(a), [...legacyLabels].sort(), 'Legacy sidebar coverage changed');
        semanticCheck('workspace destinations', labels(a), labels(b));
      }
      else {
        assert(a.visibleSample.length > 0, 'Missing legacy reference sample for ' + a.route);
        semanticCheck('first three disclosed rows', a.visibleSample, b.visibleSample);
      }
      if (['inbox','active','issues','scoped-issues','milestones'].includes(a.route)) {
        semanticCheck('section totals', a.groups.map(g => g.count), b.groups.map(g => g.count));
      }
      if (a.route === 'changes') semanticCheck('displayed events per day', a.dayTotals, b.dayTotals);
      if (a.route === 'ready') semanticCheck('fully expanded Ready IDs', a.readyIds, b.readyIds);
      if (a.route === 'scoped-issues') semanticCheck('ordered disclosed scoped records', a.visibleIds, b.visibleIds);
      if (workspace.some(([route]) => route === a.route) || ['scoped-issues','blocked-by-issue'].includes(a.route)) {
        compare('visible header numbers',a.headerNumbers,b.headerNumbers);
      }
      if (a.route === 'inbox' && snap.me) {
        compare('personal waiting section', a.groups[0]?.title,b.groups[0]?.title);
      }
      if (a.route === 'scope') {
        const tiles = row => [...row.tiles].sort(([x],[y]) => x.localeCompare(y));
        compare('scope tiles',tiles(a),tiles(b));
      }
      if (a.route === 'sidebar') {
        for (const [route,label] of workspace) {
          const legacy = a.links.find(l => l.label === label);
          if (!legacy && route === 'ready') continue; // Legacy exposes Ready through a view, without a sidebar item.
          assert(legacy, 'Missing baseline sidebar item: ' + label);
          compare(route + ' workspace badge',legacy.count,b.links.find(l => l.label === label)?.count);
        }
      }
    }
    return {width:a.width,height:a.height,theme:a.theme,route:a.route,differences};
  });
  json('comparison.json',comparisons);
  json('counts.json',counts);
  json('semantic.json',semantic);
  const failures = [...results.old,...results.new].filter(r => !r.passed);
  const expectedProfiles = process.argv.includes('--smoke') ? 1 : 6;
  const expectedRoutes = [...workspace.map(([route]) => route), 'blocked-by-issue', 'sidebar', 'scope', 'scoped-issues', 'node'];
  const routeKeys = rs => new Set(rs.map(r => [r.width,r.height,r.theme,r.route].join('/')));
  for (const rows of Object.values(results)) {
    assert.equal(rows.length, expectedProfiles * expectedRoutes.length);
    assert.equal(routeKeys(rows).size, rows.length, 'Duplicate route/profile in capture');
    assert.deepEqual([...new Set(rows.map(r => r.route))].sort(), [...expectedRoutes].sort());
  }
  if (!failures.length) {
    assert.equal(counts.length, expectedProfiles * 17, 'Incomplete header or sidebar count checks');
    assert.equal(semantic.length, expectedProfiles * 20, 'Incomplete ordered sample or semantic total checks');
  }
  const countDifferences = [...counts,...semantic].filter(c => !c.match);
  console.log(JSON.stringify({shots:results.old.length + results.new.length, failures:failures.map(r => [r.version,r.route,r.error]),
    countDifferences:countDifferences.map(c => [c.route,c.metric]), directory:dest},null,2));
  process.exitCode = failures.length || countDifferences.length ? 1 : 0;
}

main().catch(e => { console.error(e); process.exitCode = 1; });
