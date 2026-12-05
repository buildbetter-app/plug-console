import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileWorkspace, compileScoped, deriveLifecycle, graphIndex } from '../static/model/compiler.js';

const ref = id => ({ '@id': id });
const record = (id, type, props = {}) => ({ '@id': id, '@type': 'pl:' + type, ...props });
const incident = (id, status, props) => record(id, 'Incident', { 'pl:status': status, ...props });
const edge = (id, source, target, relation, properties = {}, derived = false) => record(id, 'Edge', {
  'pl:from': ref(source), 'pl:to': ref(target), 'pl:relation': relation, 'pl:properties': properties, 'pl:derived': derived,
});
function schema(id, scope, categories) {
  const statuses = Object.entries(categories).map(([name, category]) => record(id + '/status/' + name, 'Status', {
    'pl:name': name, 'pl:category': category,
  }));
  const workflow = record(id + '/workflow', 'Workflow', { 'pl:name': 'respond', 'pl:statuses': statuses.map(s => ref(s['@id'])) });
  const type = record(id + '/type', 'NodeType', { 'pl:name': 'Incident', 'pl:workflow': ref(workflow['@id']) });
  const ontology = record(id, 'Ontology', {
    ...(scope && { 'pl:scope': ref(scope) }), 'pl:nodeTypes': [ref(type['@id'])],
    'pl:workflows': [ref(workflow['@id'])], 'pl:statuses': statuses.map(s => ref(s['@id'])),
  });
  return { type, statuses, workflow, ontology, nodes: [ontology, type, workflow, ...statuses] };
}
const readyView = { '@id': 'ui:view/ready', '@type': 'ui:View', 'ui:sourceType': ref('pl:Incident'),
  'ui:layout': 'ui:list', 'ui:filter': { 'ui:derived': 'ready' } };
const ui = { '@graph': [readyView, { ...readyView, '@id': 'ui:view/incidents', 'ui:filter': true }] };
const rowIds = view => view.rows.map(r => r.id).sort();

test('workspace and scope compile use the record’s home ontology, with a separate unscoped base', () => {
  const a = schema('a-schema', 'a', { waiting: 'started', blocked: 'unstarted', elsewhere: 'unstarted' });
  const b = schema('b-schema', 'b', { waiting: 'completed' });
  const base = schema('base-schema', null, { waiting: 'backlog' });
  const nodes = [
    ...a.nodes, ...b.nodes, ...base.nodes, record('a', 'Team'), record('b', 'Team'),
    incident('a-waiting', 'waiting', { 'pl:scope': ref('b'), 'pl:lifecycle': 'done' }),
    incident('b-waiting', 'waiting', { 'pl:lifecycle': 'working' }),
    incident('a-blocked', 'blocked'), incident('orphan', 'waiting'), incident('b-unknown', 'elsewhere'),
    incident('two-policies', 'waiting'), incident('two-homes', 'waiting'),
    incident('explicit', 'waiting', { 'pl:ontology': ref('b-schema') }),
    edge('a-member', 'a-waiting', 'a', 'scope', {home: true}),
    edge('a-shared', 'a-waiting', 'b', 'scope', {home: false}),
    edge('b-member', 'b-waiting', 'b', 'scope', {home: true}),
    edge('a-ready', 'a-blocked', 'a', 'scope', {home: true}),
    edge('b-elsewhere', 'b-unknown', 'b', 'scope', {home: true}),
    edge('ambiguous-a', 'two-policies', 'a', 'scope', {home: true}),
    edge('ambiguous-b', 'two-policies', 'b', 'scope', {home: true}),
    edge('other-home', 'two-homes', 'without-ontology', 'scope', {home: true}),
    edge('effective-home', 'two-homes', 'a', 'scope', {home: true}),
  ];
  for (const graph of [nodes, [...nodes].reverse()]) {
    const domain = { '@graph': graph };
    const result = compileWorkspace(domain, ui);
    assert.deepEqual(result.configErrors, []);
    const lifecycle = Object.fromEntries(result.views.incidents.rows.map(r => [r.id, r.lifecycle]));
    assert.equal(lifecycle['a-waiting'].recordedWorking, true);
    assert.equal(lifecycle['b-waiting'].lifecycle, 'done');
    assert.equal(lifecycle['b-waiting'].recordedWorking, false);
    assert.equal(lifecycle.orphan.lifecycle, 'deferred');
    assert.equal(lifecycle.explicit.lifecycle, 'done');
    assert.equal(lifecycle['b-unknown'].category, null);
    assert.equal(lifecycle['b-unknown'].readyEligible, false);
    assert.equal(lifecycle['two-policies'].category, null);
    assert.equal(lifecycle['two-homes'].recordedWorking, true);
    assert.equal(lifecycle['a-blocked'].markedBlocked, false);
    assert.deepEqual(rowIds(result.views.ready), ['a-blocked']);
    const scoped = compileScoped(domain, ui, { viewId: 'ui:view/ready', currentNode: 'a' });
    assert.deepEqual(rowIds(scoped.viewModels[0]), ['a-blocked']);
  }
});

test('Ready requires an eligible type, its active workflow, and membership of the exact active status', () => {
  const cases = [
    ['ok', () => {}, true],
    ['archived type', s => { s.type['pl:archived'] = true; }],
    ['disabled type', s => { s.type['pl:readyEligible'] = false; }],
    ['degraded type', s => { s.type['pl:degraded'] = true; }],
    ['unknown type', s => { s.type['pl:name'] = 'Other'; }],
    ['missing workflow', s => { s.type['pl:workflow'] = ref('unknown'); }],
    ['archived workflow', s => { s.workflow['pl:archived'] = true; }],
    ['empty workflow', s => { s.workflow['pl:statuses'] = []; }],
    ['nonmember', s => { s.workflow['pl:statuses'] = [ref(s.statuses[1]['@id'])]; }],
    ['archived status', s => { s.statuses[0]['pl:archived'] = true; }],
    ['undeclared status', s => { s.ontology['pl:statuses'] = [ref(s.statuses[1]['@id'])]; }],
    ['per-record exclusion', (_, node) => { node['pl:readyEligible'] = false; }],
  ];
  for (const [label, change, expected = false] of cases) {
    const s = schema('schema', null, { New: 'unstarted', new: 'unstarted' });
    const node = incident('test', 'New', { 'pl:readyEligible': true });
    change(s, node);
    const domain = { '@graph': [node, ...s.nodes] };
    assert.equal(deriveLifecycle(node, domain).readyEligible, expected, label);
    assert.deepEqual(rowIds(compileWorkspace(domain, ui).views.ready), expected ? ['test'] : [], label);
  }
});

test('recorded work, deferral, marked blockers and terminal outcomes use ontology categories', () => {
  const s = schema('schema', null, { w: 'started', q: 'triage', b: 'backlog', f: 'completed', x: 'canceled', c: 'done' });
  for (const status of s.statuses.filter(x => ['f', 'c'].includes(x['pl:name']))) status['pl:outcome'] = 'failure';
  const nodes = ['w', 'q', 'b', 'f', 'x', 'c'].map(name => incident(name, name));
  const domain = { '@graph': [...s.nodes, ...nodes, edge('blocks', 'q', 'w', 'blocks', {}, true)] };
  const rows = Object.fromEntries(compileWorkspace(domain, ui).views.incidents.rows.map(r => [r.id, r.lifecycle]));
  assert.deepEqual([rows.w.lifecycle, rows.w.recordedWorking, rows.w.effectiveBlockers.length], ['blocked', true, 1]);
  assert.deepEqual([rows.q.lifecycle, rows.q.readyEligible], ['todo', false]);
  assert.deepEqual([rows.b.lifecycle, rows.b.readyEligible], ['deferred', false]);
  assert.deepEqual([rows.f.lifecycle, rows.x.lifecycle, rows.c.lifecycle], ['done', 'canceled', 'canceled']);
  const cached = incident('cached', 'unseen', { 'pl:lifecycle': 'todo', 'pl:readyEligible': true });
  assert.equal(deriveLifecycle(cached, {}).readyEligible, true);
  assert.equal(deriveLifecycle(incident('unknown', 'unseen'), {}).readyEligible, false);
  assert.equal(deriveLifecycle(incident('bad-cache', 'triage', { 'pl:category': 'triage', 'pl:readyEligible': true }), {}).readyEligible, false);
  assert.equal(deriveLifecycle(nodes[0], domain, graphIndex(domain)), rows.w);
});

test('native type keys distinguish records even when the legacy display class is identical', () => {
  const s = schema('schema', null, { queued: 'active' });
  s.type['pl:name'] = 'incident';
  const other = { ...s.type, '@id': 'other-type', 'pl:name': 'Incident', 'pl:readyEligible': false };
  s.ontology['pl:nodeTypes'].push(ref(other['@id']));
  const eligible = incident('ok', 'queued', { 'pl:typeKey': 'incident' });
  const disabled = incident('disabled', 'queued', { 'pl:typeKey': 'Incident' });
  const missing = incident('missing', 'queued', { 'pl:typeKey': 'INCIDENT' });
  assert.deepEqual(rowIds(compileWorkspace({ '@graph': [...s.nodes, other, eligible, disabled, missing] }, ui).views.ready), ['ok']);
});
