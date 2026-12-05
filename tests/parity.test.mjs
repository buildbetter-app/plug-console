import assert from 'node:assert/strict';
import fs from 'node:fs';
import { compileGraph } from '../static/model/compiler.js';

// This fixture is intentionally small, but it uses the same legacy snapshot
// fields the old client consumed.  The reference functions below are copied
// from commit 5c0f159's lifecycle and view predicates so the test compares the
// JSON-LD compiler with the old behavior on one immutable snapshot.
const now = '2026-11-29T12:00:00Z';
const DAY = 86400000;
const id = value => `fixture-${value}`;
const item = (name, extra = {}) => ({
  id: id(name), project: extra.project || 'ops', type: 'issue', kind: extra.kind || 'task',
  title: extra.title || name, status: extra.status || 'open', category: extra.category || 'active',
  cls: extra.cls || 'todo', priority: extra.priority ?? 2, labels: extra.labels || [],
  blockedBy: extra.blockedBy || [], blockedHidden: extra.blockedHidden || 0,
  parent: extra.parent || null, template: Boolean(extra.template), readyEligible: extra.readyEligible ?? true,
  lastActivity: extra.lastActivity || '2026-11-29T10:00:00Z', createdAt: extra.createdAt || '2026-11-01T00:00:00Z',
  closedAt: extra.closedAt || null, dueAt: extra.dueAt || null, assignee: extra.assignee || null,
  owner: extra.owner || null, startedAt: extra.startedAt || null,
});

const snapshot = {
  me: 'maya',
  projects: [{ name: 'ops' }, { name: 'sv2' }],
  items: [
    item('waiting-me', { labels: ['waiting:maya'], priority: 2 }),
    item('waiting-me-urgent', { labels: ['waiting:maya'], priority: 1, blockedBy: [id('blocker')] }),
    item('urgent-marked', { status: 'blocked', category: 'wip', cls: 'working', priority: 0 }),
    item('urgent-deferred', { cls: 'frozen', category: 'deferred', priority: 0, blockedBy: [id('blocker')] }),
    item('decision', { kind: 'decision', priority: 2 }),
    item('waiting-other', { labels: ['waiting:alice'] }),
    item('similar-name', { labels: ['waiting:mayal'] }),
    item('waiting-case', { labels: ['WAITING: MaYa '] }),
    item('blank-label', { labels: ['waiting:  '], template: true }),
    item('template', { template: true, labels: ['waiting:maya'] }),
    item('deferred-decision', { kind: 'decision', cls: 'frozen', category: 'deferred' }),
    item('already-claimed', { labels: ['waiting:maya'], cls: 'frozen', category: 'deferred', priority: 0, blockedBy: [id('blocker')] }),
    item('cleanup-marked', { status: 'blocked', category: 'wip', cls: 'working' }),
    item('stale', { status: 'in_progress', category: 'wip', cls: 'working', lastActivity: '2026-11-01T00:00:00Z' }),
    item('moving', { status: 'in_progress', category: 'wip', cls: 'working' }),
    item('blocked-working', { status: 'in_progress', category: 'wip', cls: 'working', blockedBy: [id('blocker')] }),
    item('blocker', { priority: 1 }),
    item('ready'),
    item('parent'),
    item('child', { parent: id('parent') }),
    item('milestone-header', { kind: 'milestone', title: 'm1 · Release', labels: ['milestone', 'milestone:m1'], dueAt: '2026-12-15T00:00:00Z' }),
    item('milestone-member', { labels: ['milestone:m1'] }),
    item('epic', { kind: 'epic', title: 'Epic', project: 'sv2' }),
    item('epic-child', { parent: id('epic'), project: 'sv2', cls: 'done', category: 'done', status: 'closed', closedAt: '2026-11-28T00:00:00Z' }),
    item('done', { cls: 'done', category: 'done', status: 'closed' }),
    item('canceled', { cls: 'canceled', category: 'canceled', status: 'closed' }),
  ],
  feed: [
    { id: id('moving'), project: 'ops', kind: 'comment', time: '2026-11-29T11:00:00Z', text: 'newer', who: 'agent-a' },
    { id: id('moving'), project: 'ops', kind: 'comment', time: '2026-11-29T10:00:00Z', text: 'older', who: 'agent-a' },
    { id: id('ready'), project: 'ops', kind: 'status', time: '2026-11-29T09:00:00Z', from: 'todo', to: 'in_progress', field: 'status' },
  ],
};

const terminal = record => record.cls === 'done' || record.cls === 'canceled';
const open = record => !terminal(record);
const frozen = record => record.cls === 'frozen';
const markedBlocked = record => record.status === 'blocked';
const blocked = record => open(record) && (record.blockedBy.length > 0 || record.blockedHidden > 0 || markedBlocked(record));
const recordedWorking = record => record.cls === 'working' && !markedBlocked(record);
const state = record => terminal(record) ? record.cls : frozen(record) ? 'frozen' : blocked(record) ? 'blocked' : recordedWorking(record) ? 'working' : 'todo';
const waitingOn = record => record.labels.filter(label => /^waiting:/i.test(label)).map(label => label.slice(8).trim().toLowerCase()).filter(Boolean);
const before = value => Date.parse(value || '') || 0;

function oldNeedsYou() {
  const candidates = snapshot.items.filter(record => open(record) && !record.template);
  const used = new Set();
  const take = records => { records.forEach(record => used.add(record.id)); return records; };
  const mine = take(candidates.filter(record => waitingOn(record).includes(snapshot.me)));
  const stuckAll = candidates.filter(record => !used.has(record.id) && record.priority <= 1 && blocked(record));
  const stuck = take(stuckAll.filter(record => !frozen(record)));
  const decisions = take(candidates.filter(record => !used.has(record.id) && record.kind === 'decision' && !frozen(record)));
  const others = take(candidates.filter(record => !used.has(record.id) && waitingOn(record).some(person => person !== snapshot.me)));
  const cleanup = candidates.filter(record => !used.has(record.id) && ((markedBlocked(record) && !record.blockedBy.length && !record.blockedHidden) || (state(record) === 'working' && before(now) - before(record.lastActivity) > 7 * DAY)));
  return { mine, stuck, parked: stuckAll.length - stuck.length, decisions, others, cleanup };
}

function oldIndex() {
  const byId = new Map(snapshot.items.map(record => [record.id, record]));
  const dependents = new Map();
  for (const record of snapshot.items) if (open(record)) for (const blocker of new Set(record.blockedBy)) {
    if (!dependents.has(blocker)) dependents.set(blocker, []);
    dependents.get(blocker).push(record.id);
  }
  const downstream = root => {
    const seen = new Set();
    const stack = [root];
    while (stack.length) for (const child of dependents.get(stack.pop()) || []) if (child !== root && !seen.has(child)) { seen.add(child); stack.push(child); }
    return seen.size;
  };
  return { byId, downstream };
}

function legacyDomain() {
  const projectIds = new Map(snapshot.projects.map(project => [project.name, `plug://fixture/project/${project.name}`]));
  const nodeId = record => `plug://fixture/${record.id}`;
  const graph = snapshot.projects.map(project => ({
    '@id': projectIds.get(project.name), '@type': 'pl:Project', 'pl:title': project.name,
    'pl:presence': [], 'pl:presenceOk': false,
  }));
  for (const record of snapshot.items) {
    const fields = {
      title: record.title, description: null, status: record.status, priority: record.priority,
      labels: record.labels, readyEligible: record.readyEligible, lastActivity: record.lastActivity,
      createdAt: record.createdAt, startedAt: record.startedAt, dueAt: record.dueAt,
      closedAt: record.closedAt, template: record.template, kind: record.kind,
      assignee: record.assignee, owner: record.owner,
    };
    graph.push({ '@id': nodeId(record), '@type': 'pl:Issue', 'pl:title': record.title, 'pl:template': record.template, 'pl:status': record.status, 'pl:category': record.category, 'pl:lifecycle': record.cls, 'pl:kind': record.kind, 'pl:priority': record.priority, 'pl:labels': record.labels, 'pl:scope': { '@id': projectIds.get(record.project) }, 'pl:fields': fields });
    graph.push({ '@id': `plug://fixture/scope/${record.id}`, '@type': 'pl:Edge', 'pl:from': { '@id': nodeId(record) }, 'pl:to': { '@id': projectIds.get(record.project) }, 'pl:relation': 'scope', 'pl:derived': true });
    for (const blocker of record.blockedBy) graph.push({ '@id': `plug://fixture/block/${blocker}/${record.id}`, '@type': 'pl:Edge', 'pl:from': { '@id': nodeId({ id: blocker }) }, 'pl:to': { '@id': nodeId(record) }, 'pl:relation': 'blocks', 'pl:derived': true });
    if (record.parent) graph.push({ '@id': `plug://fixture/parent/${record.parent}/${record.id}`, '@type': 'pl:Edge', 'pl:from': { '@id': nodeId({ id: record.parent }) }, '@type': 'pl:Edge', 'pl:to': { '@id': nodeId(record) }, 'pl:relation': 'parent-child' });
  }
  for (const event of snapshot.feed) graph.push({ '@id': `plug://fixture/change/${event.time}`, '@type': 'pl:Change', 'pl:kind': event.kind, 'pl:summary': event.text ?? '', 'pl:actor': event.who ?? null, 'pl:time': event.time, 'pl:target': { '@id': nodeId({ id: event.id }) }, 'pl:sourceEvent': event, 'pl:scope': { '@id': projectIds.get(event.project) } });
  return { '@context': { pl: 'https://plug.dev/ontology#', ui: 'https://plug.dev/ui#' }, '@graph': graph };
}

const ui = JSON.parse(fs.readFileSync(new URL('../ui/default.jsonld', import.meta.url)));
const domain = legacyDomain();
const compiled = compileGraph(domain, ui, { me: snapshot.me, groupBy: 'status', params: { me: snapshot.me, groupBy: 'status', changesKind: 'all' }, now });
const byId = Object.fromEntries(compiled.viewModels.map(view => [view.id, view]));

assert.deepEqual(compiled.configErrors, []);
const needs = oldNeedsYou();
assert.deepEqual(byId['needs-you'].sections.map(section => section.count), [needs.mine.length, needs.stuck.length, needs.decisions.length, needs.others.length, needs.cleanup.length]);
for (const [i, expected] of [needs.mine, needs.stuck, needs.decisions, needs.others, needs.cleanup].entries()) {
  assert.deepEqual(byId['needs-you'].sections[i].rows.map(row => row.id).sort(), expected.map(item => 'plug://fixture/' + item.id).sort());
}
assert.equal(byId['needs-you'].sections[1].hiddenCounts.deferred, needs.parked);
assert.equal(byId['needs-you'].sections[2].limit, 6);
assert.deepEqual(byId['needs-you'].headerSections.map(s => s.count), [needs.mine.length, needs.stuck.length]);
assert.deepEqual(byId['in-progress'].headerSections.map(s => s.count), [1, 1, 1]);
assert.equal(byId['needs-you'].sections[4].collapsed, true);
assert.deepEqual(byId['in-progress'].sections.map(section => [section.limit, section.collapsed]), [[50, false], [50, false], [50, true]]);
const unassigned = compileGraph(domain, ui, {now}).views['needs-you'];
assert.equal(unassigned.sections[0].title, 'Waiting on a person');
assert.equal(unassigned.sections[0].description, 'Labelled waiting:<name> in Plug');
assert.equal(unassigned.sections.length, 4);
assert.equal(unassigned.sections[0].count, snapshot.items.filter(record => open(record) && !record.template && waitingOn(record).length).length);
assert.deepEqual(byId['in-progress'].sections.map(section => section.count), [1, 1, 1]);
assert.equal(compiled.manifest.counts.find(count => count.id === 'ui:count/in-progress').value, 2);
assert.equal(byId['ready'].count, snapshot.items.filter(record => open(record) && state(record) === 'todo' && record.readyEligible !== false && !record.template && !snapshot.items.some(child => child.parent === record.id && open(child))).length);
assert.equal(byId['all-issues'].count, snapshot.items.filter(record => !record.template && open(record) && !frozen(record)).length);
assert.deepEqual(byId['all-issues'].groups.map(group => group.count), ['working', 'blocked', 'todo'].map(lifecycle => snapshot.items.filter(record => !record.template && open(record) && !frozen(record) && state(record) === lifecycle).length));

const bottlenecks = byId['blocked-bottleneck'].groups;
assert.equal(bottlenecks[0].key, 'plug://fixture/fixture-blocker');
assert.equal(bottlenecks[0].downstream, oldIndex().downstream(id('blocker')));
assert.ok(bottlenecks.some(group => group.key === 'marked-blocked' && group.node === null));

assert.equal(byId.milestones.rollups.length, 3);
const milestone = byId.milestones.rollups.find(rollup => rollup.kind === 'milestone');
assert.equal(milestone.header, 'plug://fixture/fixture-milestone-header');
assert.equal(milestone.due, '2026-12-15T00:00:00Z');
assert.deepEqual(milestone.children, ['plug://fixture/fixture-milestone-member']);
assert.equal(milestone.progress, 0);

assert.equal(byId.changes.events.length, 2);
assert.equal(byId.changes.events[0].count, 2);
assert.deepEqual(Object.keys(byId.changes.events[0]).filter(key => key !== 'raw').sort(), ['canceled', 'field', 'fieldLabel', 'from', 'id', 'kind', 'linkKind', 'nodeId', 'observed', 'op', 'scopeNode', 'text', 'time', 'to', 'who', 'count', 'oldest'].sort());
const ref = { '@id': 'plug://fixture/team' };
const fieldChanges = [
  { field: 'team', fieldLabel: 'Response team', from: null, to: ref },
  { field: 'escalated', fieldLabel: 'Escalated', from: true, to: false },
  { field: 'severity', fieldLabel: 'Severity', from: 3, to: 0 },
];
const changes = fieldChanges.map(({ field, fieldLabel, from, to }) => ({
  '@id': 'plug://fixture/change/' + field, '@type': 'pl:Change', 'pl:kind': 'field',
  'pl:field': field, 'pl:fieldLabel': fieldLabel, 'pl:from': from, 'pl:to': to,
  'pl:nodeId': { '@id': 'plug://fixture/fixture-moving' }, 'pl:time': now,
}));
const fieldView = compileGraph({ ...domain, '@graph': [...domain['@graph'], ...changes] }, ui, { now }).views.changes;
for (const expected of fieldChanges) {
  const event = fieldView.events.find(candidate => candidate.field === expected.field);
  assert.deepEqual([event.fieldLabel, event.from, event.to, event.nodeId], [expected.fieldLabel, expected.from, expected.to, 'plug://fixture/fixture-moving']);
}
// The waiting section deliberately omits an explicit reason. The renderer
// falls back to a blocker context for blocked rows or the parent context.
assert.equal(byId['needs-you'].sections[0].rows[0].reason, null);
assert.equal(byId['needs-you'].sections[4].rows.find(row => row.id.endsWith('cleanup-marked')).reason, 'marked-blocked');
assert.equal(byId['in-progress'].sections[2].rows[0].reason, 'blockers');
assert.ok(compiled.manifest.fieldPresentations.length >= 18);
assert.ok(byId['in-progress'].sections[0].rows[0].cells.every(cell => !cell.widget.startsWith('ui:')));
for (const section of byId['in-progress'].sections) {
  assert.ok(section.rows[0].cells.some(cell => cell.field === 'pl:scope' && cell.widget === 'scope'));
}
for (const row of [bottlenecks[0].rows[0], byId['blocked-by-issue'].rows[0], byId.ready.rows[0]]) {
  assert.ok(row.cells.some(cell => cell.field === 'pl:status' && cell.widget === 'status'));
  assert.ok(row.cells.some(cell => cell.field === 'pl:lastActivity' && cell.widget === 'date'));
}
assert.equal(compiled.manifest.sidebar.find(item => item.id === 'ui/nav/project').hrefTemplate, '/p/{slug}');
assert.equal(compiled.manifest.counts.find(count => count.id === 'ui:count/needs-you').value, needs.mine.length);

// Every preference combination covers the exact same visible ids as the legacy list.
const base = snapshot.items.filter(record => !record.template);
for (const showDone of [true, false]) for (const showFrozen of [true, false]) {
  const view = compileGraph(domain, ui, { showDone, showFrozen, now }).views['all-issues'];
  const expected = base.filter(record => (showDone || open(record)) && (showFrozen || !frozen(record)));
  assert.equal(view.countValue, expected.length);
  assert.deepEqual(view.hidden, {
    done: showDone ? 0 : base.filter(terminal).length,
    deferred: showFrozen ? 0 : base.filter(frozen).length,
  });
  assert.deepEqual(view.rows.map(row => row.id).sort(), expected.map(item => 'plug://fixture/' + item.id).sort());
  assert.equal(view.sections.length, 0);
  assert.equal(view.groups.reduce((n, group) => n + group.rows.length, 0), expected.length);
}
const optionLabels = byId['all-issues'].groupOptions;
assert.ok(optionLabels.some(option => option.value === 'ns:waiting' && option.label === 'Label: waiting'));
for (const [groupBy, key] of [['priority', '0'], ['parent', 'plug://fixture/fixture-parent'], ['project', 'plug://fixture/project/ops'], ['scope', 'plug://fixture/project/ops'], ['ns:waiting', 'alice']]) {
  const view = compileGraph(domain, ui, { groupBy, now }).views['all-issues'];
  assert.ok(view.groups.some(group => group.key === key), 'Missing ' + groupBy + ' group ' + key);
  assert.equal(view.groups.reduce((n, group) => n + group.rows.length, 0), view.count);
}
console.log('parity PASS');
