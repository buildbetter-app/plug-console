// Compare one saved /api/snapshot with the pre-migration client, entirely offline.
// node tests/frozen-parity.mjs SNAPSHOT.json [receipt.json]
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { compileScoped, graphIndex } from '../static/model/compiler.js';

const [, , snapshotPath, receiptPath] = process.argv;
if (!snapshotPath) throw new Error('Supply a saved /api/snapshot JSON file.');
const root = fileURLToPath(new URL('../', import.meta.url));
const bytes = readFileSync(snapshotPath);
const snapshot = JSON.parse(bytes);
const legacyCommit = '5c0f159238af8c22dd0cc4910c408769599c42a7';
const readGit = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trimEnd();
const oldSource = readGit('show', legacyCommit + ':static/app.js');
const ui = JSON.parse(readFileSync(new URL('../ui/default.jsonld', import.meta.url)));
const project = `
import json, os, sys, tempfile
with tempfile.TemporaryDirectory() as directory:
    os.environ['PLUG_CONSOLE_STATE'] = directory
    from server import project_domain_graph
    print(json.dumps(project_domain_graph(json.load(sys.stdin))))
`;
function projectSnapshot(input) {
  return JSON.parse(execFileSync('python3', ['-B', '-c', project], {
    cwd: root, input, maxBuffer: 64 * 1024 * 1024,
  }));
}
const domain = projectSnapshot(bytes);
const index = graphIndex(domain);
const now = snapshot.generatedAt;
class SavedDate extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return Date.parse(now); }
}
// Capture the collections entering the original rendering functions before any
// collapse or pagination. The app still executes the historical view predicates,
// grouping, sorting, and comment coalescing directly from the named commit.
const legacyContext = vm.createContext({
  snapshot, Date: SavedDate, document: { documentElement: { dataset: {} } },
  matchMedia: () => ({ addEventListener() {} }),
  icon: () => '', priorityIcon: () => '', statusIcon: () => '', esc: String, PRIORITY_NAMES: ['Urgent', 'High', 'Medium', 'Low', 'Backlog'],
});
const start = oldSource.indexOf('// ---------------------------------------------------------------- utilities');
const end = oldSource.indexOf('VIEWS.issue =');
if (start === -1 || end === -1) throw new Error('Historical view boundary is missing.');
// Observe the historical presence coverage flag even when the legacy page
// has live sessions and gives no coverage note. Session rows are read from
// the actual markup below so title fallbacks and working-on formatting count.
const presenceAnchor = 'const presenceKnown = projects.length && projects.every((p) => p.presenceOk);';
const historicalViews = oldSource.slice(start, end);
if (!historicalViews.includes(presenceAnchor)) throw new Error('Historical presence coverage is missing.');
const observedViews = historicalViews.replace(presenceAnchor, presenceAnchor + ' capture.presenceComplete = Boolean(presenceKnown);');
const captureLegacy = vm.runInContext(observedViews + `
  S.snap = snapshot;
  S.X = buildIndex(snapshot);
  let capture;
  topbar = (_, options = {}) => { capture.count = options.count; return ''; };
  evHTML = event => { capture.events.push(event); return ''; };
  groupHTML = (key, label, rows) => { capture.groups.push({key, label, rows}); return ''; };
  rowHTML = item => { capture.upNext.push(item.id); return ''; };
  msRow = milestone => { capture.rollups.push(milestone); return ''; };
  (project, route, mode, prefs = {}, me = snapshot.me, source = snapshot) => {
    S.snap = {...source, me};
    S.route = { view: route, project };
    Object.assign(S.prefs, { blockedMode: mode, groupBy: 'status', changesKind: 'all', showDone: false, showFrozen: false, msScope: 'active' }, prefs);
    capture = { groups: [], events: [], rollups: [], upNext: [] };
    capture.html = VIEWS[route]().html;
    return capture;
  }
`, legacyContext);
const legacyLinks = vm.runInContext(`id => ({
    waiting: S.X.byId.get(id).blockedBy,
    holding: S.X.openDependents(id).map(x => x.id),
    children: S.X.kids(id).map(x => x.id),
    related: (S.X.related.get(id) || []).map(x => x.id)
  })`, legacyContext);
// The flat Blocked view now resolves ties by native record ID. Use the
// historical ranks and snapshot data as the independent ordering oracle.
const compareBlocked = vm.runInContext(`(a, b) => isFrozen(a) - isFrozen(b) ||
  prio(a) - prio(b) || S.X.downstream(b.id) - S.X.downstream(a.id) || a.id.localeCompare(b.id)`, legacyContext);
const names = {
  inbox: 'needs-you', changes: 'changes', active: 'in-progress', bottlenecks: 'blocked-bottleneck',
  blocked: 'blocked-by-issue', milestones: 'milestones', ready: 'ready', issues: 'all-issues',
};
const params = { now, me: snapshot.me, groupBy: 'status', msScope: 'active', changesKind: 'all', showDone: false, showFrozen: false };
const short = id => typeof id === 'string' ? id.replace(/^plug:\/\/legacy\//, '') : id;
const ids = rows => rows.map(row => short(row.id));
const sorted = values => [...values].sort();
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const normalizeEvent = (e, id) => [short(id), e.kind, e.time, e.count || 1, e.oldest || null];
const scopeName = id => index.byId.get(id)?.['pl:name'] || id;
function recordRollups(old, fresh, all = false) {
  function summarize(m, legacy) {
    const members = legacy ? m.members.map(n => n.id) : m.children.map(short);
    const stats = legacy ? m.s : m;
    const blockers = m.blockers.map(b => [short(b.id), legacy ? b.n : b.count]);
    return {
      scope: legacy ? m.project : scopeName(m.scopeNode),
      kind: m.kind,
      headerOrLabel: legacy ? m.header?.id || m.value : short(m.header) || m.label,
      members: sorted(members),
      states: ['done', 'canceled', 'working', 'blocked', 'todo', 'frozen'].map(k => stats[k]),
      percent: legacy ? stats.pct : Math.round(100 * (m.progress || 0)),
      pace: m.pace, completedRecently: stats.closed14, due: m.due,
      active: m.active, closed: m.closed, canceled: legacy ? m.canceled : m.headerCanceled,
      externalBlockers: blockers.sort((a, b) => a[0].localeCompare(b[0])),
    };
  }
  const key = m => JSON.stringify([m.scope, m.kind, m.headerOrLabel]);
  const order = (a, b) => key(a).localeCompare(key(b));
  return [
    old.groups.flatMap(group => group.rows).map(m => summarize(m, true)).sort(order),
    fresh.rollups.filter(m => all || m.active).map(m => summarize(m, false)).sort(order),
  ];
}
const checks = [];
function check(scope, view, metric, old, fresh) {
  const pass = equal(old, fresh);
  checks.push({ scope, view, metric, pass, old, fresh });
}
function compareSessions(scope, variant, old, view, graph) {
  const panel = view.collectionPanel;
  check(scope, 'live sessions', variant + ' coverage', old.presenceComplete, panel?.complete);
  const oldRows = [...old.html.matchAll(/<span class="title">([^<]*)<\/span><span class="why">([^<]*)<\/span><span class="tail"><span class="chip proj proj-col" title="Project ([^"]*)"/g)]
    .map(([, title, detail, name]) => [name, title, detail === 'No issue reported' ? '' : detail]);
  const scopeIndex = graphIndex(graph);
  const rows = panel?.rows.map(row => [
    scopeIndex.byId.get(row.scopeNode)?.['pl:name'], row.title, row.detail.join(', '),
  ]);
  check(scope, 'live sessions', variant + ' ordered sessions and work', oldRows, rows);
}
const projectNodes = snapshot.projects.map(project => {
  const node = index.byType.get('Project')?.find(n => n['pl:name'] === project.name);
  if (!node) throw new Error('Missing project node for ' + project.name);
  return node;
});
const scopes = [null, ...projectNodes];
const projectPage = ui['@graph'].find(n => n['@type'] === 'ui:NodePage' && n['@id'].endsWith('/project'));
const issuePage = ui['@graph'].find(n => n['@type'] === 'ui:NodePage' && n['@id'].endsWith('/issue'));
for (const currentNode of scopes) {
  const scope = currentNode?.['pl:name'] || '*';
  const legacyProject = currentNode?.['pl:name'];
  for (const [route, viewId] of Object.entries(names)) {
    const old = captureLegacy(legacyProject, route === 'bottlenecks' ? 'blocked' : route, route === 'bottlenecks' ? 'bottleneck' : 'issue');
    const view = compileScoped(domain, ui, { viewId, params, currentNode }).views[viewId];
    check(scope, route, 'config errors', [], view.configErrors);
    if (route === 'changes') {
      check(scope, route, 'raw events', old.count, view.count);
      check(scope, route, 'displayed events', old.events.length, view.events.length);
      check(scope, route, 'ordered events with merge sizes', old.events.map(e => normalizeEvent(e,e.id)), view.events.map(e => normalizeEvent(e,e.nodeId)));
    } else if (route === 'milestones') {
      check(scope, route, 'active rollups', old.count, view.count);
      check(scope, route, 'rollup members, progress, pace, dates, external blockers', ...recordRollups(old, view));
      const all = compileScoped(domain, ui, { viewId, params: {...params, msScope: 'all'}, currentNode }).views[viewId];
      const oldAll = captureLegacy(legacyProject, route, null, {msScope: 'all'});
      check(scope, route, 'all rollup count', oldAll.count, all.count);
      check(scope, route, 'all rollup details', ...recordRollups(oldAll, all, true));
    } else if (route === 'bottlenecks') {
      const groupsA = old.groups.map(g => [g.key.replace(/^blocked:/, ''), sorted(ids(g.rows))]);
      const groupsB = view.groups.map(g => [short(g.key).replace(/^marked-blocked$/,'marked').replace(/^hidden-blocker$/,'hidden'),sorted(ids(g.rows))]);
      const sortGroups = pairs => pairs.sort((a,b) => a[0].localeCompare(b[0]));
      check(scope, route, 'blocked records', old.count, view.count);
      check(scope, route, 'blocker groups and all direct dependents', sortGroups(groupsA), sortGroups(groupsB));
      const oldDownstream = vm.runInContext('id => S.X.downstream(id)', legacyContext);
      const named = view.groups.filter(g => g.key !== 'marked-blocked' && g.key !== 'hidden-blocker');
      check(scope, route, 'direct and downstream counts',
        named.map(g => [short(g.key), old.groups.find(old => old.key === 'blocked:' + short(g.key))?.rows.length, oldDownstream(short(g.key))]),
        named.map(g => [short(g.key), g.direct, g.downstream]));
    } else if (route === 'inbox' || route === 'active' || route === 'issues') {
      if (route === 'active') compareSessions(scope, 'frozen ledger', old, view, domain);
      // The old view omits the empty third In progress section. Treat that
      // omission as an empty collection, while preserving all inbox sections.
      const oldGroups = [...old.groups];
      const newGroups = route === 'issues' ? view.groups : view.sections;
      if (route === 'active' && oldGroups.length === 2) oldGroups.push({rows: []});
      check(scope, route, 'section counts', oldGroups.map(g => g.rows.length), newGroups.map(s => s.count));
      check(scope, route, 'group membership', oldGroups.map(g => sorted(ids(g.rows))), newGroups.map(s => sorted(ids(s.rows))));
      check(scope, route, 'row order', oldGroups.map(g => ids(g.rows)), newGroups.map(s => ids(s.rows)));
    } else {
      const oldRows = old.groups.flatMap(g => g.rows);
      if (route === 'blocked') oldRows.sort(compareBlocked);
      const oldIds = ids(oldRows);
      const newIds = ids(view.rows);
      check(scope, route, 'count', oldIds.length, view.count);
      check(scope, route, 'row membership', sorted(oldIds), sorted(newIds));
      check(scope, route, 'row order', oldIds, newIds);
    }
  }
  for (const kind of ['created', 'closed', 'comment', 'status']) {
    const old = captureLegacy(legacyProject, 'changes', null, {changesKind: kind});
    const viewId = names.changes;
    const view = compileScoped(domain, ui, { viewId, currentNode, params: {...params, changesKind: kind} }).views[viewId];
    check(scope, 'changes', kind + ' ordered events', old.events.map(e => normalizeEvent(e, e.id)), view.events.map(e => normalizeEvent(e, e.nodeId)));
    check(scope, 'changes', kind + ' raw count', old.count, view.events.reduce((sum, e) => sum + (e.count || 1), 0));
  }
  if (!currentNode) {
    const old = captureLegacy(undefined, 'inbox', null, {}, null);
    const viewId = names.inbox;
    const view = compileScoped(domain, ui, { viewId, params: {...params, me: ''} }).views[viewId];
    check(scope, 'inbox', 'without me', old.groups.map(g => ids(g.rows)), view.sections.map(s => ids(s.rows)));
  }
  const issueGroups = vm.runInContext('groupOptions().map(([value]) => value)', legacyContext);
  const prefVariants = [
    ...issueGroups.filter(v => v !== 'status').map(groupBy => ({groupBy})),
    {showDone: true}, {showFrozen: true}, {showDone: true, showFrozen: true},
  ];
  for (const prefs of prefVariants) {
    const old = captureLegacy(legacyProject, 'issues', null, prefs);
    const viewId = names.issues;
    const view = compileScoped(domain, ui, { viewId, currentNode, params: {...params, ...prefs} }).views[viewId];
    const label = prefs.groupBy || Object.keys(prefs).join(' and ');
    const members = groups => groups.map(g => ids(g.rows));
    // Some layouts use opaque group ids (project references) whose order can
    // legitimately differ from a group sorted by its visible name. Compare
    // every group's ordered rows independently of outer group placement.
    const order = groups => groups.sort((a, b) => (a[0] || '').localeCompare(b[0] || ''));
    check(scope, 'issues', label + ' grouped rows', order(members(old.groups)), order(members(view.groups)));
    check(scope, 'issues', label + ' count', old.groups.reduce((sum, g) => sum + g.rows.length, 0), view.count);
  }
  if (currentNode) {
    const old = captureLegacy(legacyProject, 'project');
    const pageId = projectPage['@id'];
    const page = compileScoped(domain, ui, { pageId, currentNode, params }).nodePages[pageId];
    const tiles = [...old.html.matchAll(/<a class="stat"[^>]*><span class="n[^"]*">(\d+)<\/span><span class="l">([^<]+)/g)].map(match => [match[2], +match[1]]);
    const ordered = pairs => pairs.sort((a, b) => a[0].localeCompare(b[0]));
    check(scope, 'overview', 'tile counts', ordered(tiles), ordered(page.views.filter(v => v.tile).map(v => [v.title, v.count])));
    const next = page.views.find(v => v.id === 'project-ready');
    const feed = page.views.find(v => v.id === 'project-recent');
    const rollups = page.views.find(v => v.id === 'project-rollups');
    check(scope, 'overview', 'up next', old.upNext, ids(next.rows).slice(0, 8));
    check(scope, 'overview', 'recent eight events', old.events.map(e => normalizeEvent(e, e.id)),
      feed.events.slice(0, 8).map(e => normalizeEvent(e, e.nodeId)));
    check(scope, 'overview', 'embedded rollups', ...recordRollups({groups: [{rows: old.rollups}]}, rollups));
  }
}
// The saved ledger may have no live sessions. In a separate tiny fixture use
// three source rows to exercise partial, successful-empty and unavailable
// observations without altering the real snapshot or its reported numbers.
const observedAt = snapshot.generatedAt;
const sessionFixtures = [
  {name: 'busy', presenceOk: true, presence: [
    {sessionId: 'first', displayName: 'Ari', workingOn: [{id: 'record-1'}, 'record-2']},
    {sessionId: 'second', principal: {id: 'Dana'}, workingOn: []},
    {sessionId: 'third'},
  ]},
  {name: 'quiet', presenceOk: true, presence: []},
  {name: 'unavailable', presenceOk: false, presence: [{sessionId: 'outdated'}]},
].map(source => ({...source, presenceAt: observedAt}));
const sample = {...snapshot, items: [], feed: [], plug: {...snapshot.plug, status: 'live', restored: false, error: null}, projects: sessionFixtures};
const sampleGraph = projectSnapshot(JSON.stringify(sample));
const sampleIndex = graphIndex(sampleGraph);
for (const source of [null, ...sessionFixtures]) {
  const scopeNode = source && sampleIndex.byType.get('Project').find(node => node['pl:name'] === source.name);
  const old = captureLegacy(source?.name, 'active', null, {}, snapshot.me, sample);
  const viewId = names.active;
  const view = compileScoped(sampleGraph, ui, {viewId, currentNode: scopeNode, params}).views[viewId];
  compareSessions('fixture/' + (source?.name || '*'), 'controlled example', old, view, sampleGraph);
}
const relations = [
  ['waiting', 'Waiting on'],['holding', 'Holding up'],['children', 'Sub-issues'],['related','Related'],
];
const allPanels = Object.fromEntries(relations.map(([key]) => [key, [[], []]]));
for (const item of snapshot.items) {
  const node = index.byId.get(item.id.startsWith('plug://') ? item.id : 'plug://legacy/' + item.id);
  if (!node) throw new Error('Missing record node for ' + item.id);
  const old = legacyLinks(item.id);
  const pageId = issuePage['@id'];
  const page = compileScoped(domain, ui, { pageId, params, currentNode: node }).nodePages[pageId];
  for (const [key, title] of relations) {
    const fresh = page.resolvedRelations.find(p => p.title === title);
    const hidden = key === 'waiting' ? item.blockedHidden || 0 : 0;
    allPanels[key][0].push([item.id, old[key].length + hidden, sorted(old[key])]);
    allPanels[key][1].push([item.id, fresh?.count, sorted(ids(fresh?.rows || []))]);
  }
}
for (const [key, pair] of Object.entries(allPanels)) check('*','detail',key,...pair);
const failures = checks.filter(c => !c.pass);
const sha = value => createHash('sha256').update(value).digest('hex');
const inputFiles = ['static/model/compiler.js', 'ui/default.jsonld', 'graph.py', 'server.py', 'tests/frozen-parity.mjs'];
const source = {
  before: readGit('rev-parse', legacyCommit), after: readGit('rev-parse', 'HEAD'),
  files: Object.fromEntries(inputFiles.map(path => [path, sha(readFileSync(root + path))])),
  snapshot: sha(bytes), now, revision: snapshot.plug.revision, me: snapshot.me,
  projects: snapshot.projects.length, items: snapshot.items.length, feed: snapshot.feed.length,
};
if (receiptPath) writeFileSync(receiptPath, JSON.stringify({source,checks}, null, 2));
console.log(JSON.stringify({source, checks: checks.length, failures: failures.map(c => [c.scope, c.view, c.metric])}, null, 2));
process.exitCode = failures.length ? 1 : 0;
