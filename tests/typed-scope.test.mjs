import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { buildNodePageModel, buildViewModel, compileScoped, compileWorkspace, deriveLifecycle, graphIndex, homeScopeId, scopeMemberships } from '../static/model/compiler.js';
import { legacyDigest, legacyScopeId, legacyScopeSlug } from '../static/model/scope-identity.js';

const id = name => 'plug:///' + name;
const ref = name => ({ '@id': id(name) });
const scope = name => ({
  ...ref(name), '@type': 'pl:Project', 'pl:typeKey': 'Project',
  'pl:scopeKey': 'delivery/' + name, 'pl:legacyNames': ['old ' + name],
});
const issue = (name, fields = {}) => ({
  ...ref(name), '@type': 'pl:Issue', 'pl:typeKey': 'incident', 'pl:status': 'open',
  'pl:labels': ['milestone:M1'], 'pl:fields': { id: name }, ...fields,
});
const edge = (from, to, relation = 'roster', properties = {}) => ({
  '@id': `edge:${from}/${to}/${relation}`, '@type': 'pl:Edge',
  'pl:from': ref(from), 'pl:to': ref(to), 'pl:relation': relation, 'pl:kind': 'belongs-to', 'pl:properties': properties,
});
const policy = {
  '@id': 'fixture:ontology', '@type': 'pl:Ontology',
  'pl:scopeTypes': { delivery: { node_type: 'Project' } },
  'pl:scopeRelations': { roster: { edge_kind: 'belongs-to', source_types: ['incident'], target_scope_types: ['delivery'],
    membership: { overlay: { mode: 'from_predicate', property: 'primaryAssignment', equals: 'owner' } } } },
};
const graph = (...nodes) => ({ 'pl:source': { scopeMode: 'typed', contractGeneration: 8 }, '@graph': [policy, ...nodes] });
const uiView = (key, extra) => ({ '@id': 'ui:view/' + key, '@type': 'ui:View', 'ui:sourceType': 'pl:Issue', ...extra });
const uiGraph = (...views) => ({ '@graph': [{ '@id': 'ui:workspace', '@type': 'ui:Workspace' }, ...views] });
const cohortMember = (from, to, relation = 'roster') => ({
  ...edge(from, to, relation), 'pl:membership': true, 'pl:derived': true, 'pl:source': 'history.query',
});

test('legacy bookmark aliases use the deployed digest and slug formats', () => {
  for (const name of ['Old Team 1', 'Jalapeño', '🔧 legacy', 'x'.repeat(80)]) {
    assert.equal(legacyDigest(name), createHash('sha256').update(name).digest('hex').slice(0, 24));
    assert.equal(legacyScopeId(name), 'plug://legacy/project/' + legacyDigest(name));
  }
  assert.equal(legacyScopeSlug('  Old Team 1!  '), 'old-team-1');
});

test('typed membership uses exact selector, source type, relation key, kind and overlay predicate', () => {
  const domain = graph(scope('a'), scope('b'), issue('primary'), issue('secondary'), issue('unrelated'), issue('wrong-kind'),
    issue('wrong-type', { 'pl:typeKey': 'Incident' }), { ...ref('decoy'), '@type': 'pl:Project' },
    edge('primary', 'a', 'roster', { primaryAssignment: 'owner' }), edge('secondary', 'a', 'roster', { home: true }),
    edge('unrelated', 'a', 'belongs-to'), edge('wrong-type', 'a'),
    { ...edge('wrong-kind', 'a'), 'pl:kind': 'plain-link' }, edge('unrelated', 'decoy'));
  const visible = uiView('members', { 'ui:scope': 'ui:currentNode', 'ui:scopeEdges': 'scope' });
  assert.deepEqual(buildViewModel(visible, domain, { currentNode: id('a') }).rows.map(row => row.id), [id('primary'), id('secondary')]);
  const index = graphIndex(domain);
  assert.equal(homeScopeId(index.byId.get(id('primary')), index), id('a'));
  assert.equal(homeScopeId(index.byId.get(id('secondary')), index), null);
  assert.deepEqual(scopeMemberships(index.byId.get(id('unrelated')), index), []);
  assert.deepEqual(buildViewModel(visible, domain, { currentNode: id('b') }).rows, []);
});

test('stock project membership uses in_project, belongs_to and boolean primary', () => {
  const stockScope = { ...scope('a'), 'pl:scopeKey': 'project/a', 'pl:typeKey': 'project' };
  const stockOntology = { ...policy,
    'pl:scopeTypes': { project: { node_type: 'project' } },
    'pl:scopeRelations': { in_project: { edge_kind: 'belongs_to', directed: true,
      source_types: ['issue', 'gate'], target_scope_types: ['project'],
      membership: { predicates: [{ property: 'primary', equals: true, min: 0, max: 1 }],
        overlay: { mode: 'from_predicate', property: 'primary', equals: true } },
    } },
  };
  const names = ['primary', 'secondary', 'string-true', 'ordinary-link', 'ordinary-exact', 'cohort-only'];
  const items = names.map(name => issue(name, { 'pl:typeKey': name === 'secondary' ? 'gate' : 'issue' }));
  const link = (name, properties, relation = 'in_project') =>
    ({ ...edge(name, 'a', relation, properties), 'pl:kind': 'belongs_to' });
  const domain = { ...graph(), '@graph': [stockScope, stockOntology, ...items,
    link('primary', { primary: true }), link('secondary', { home: true, primary: false }),
    link('string-true', { primary: 'true' }), link('ordinary-link', { primary: true }, 'belongs_to'),
    { ...link('ordinary-exact', { primary: true }), 'pl:membership': false },
    { ...link('cohort-only', {}), 'pl:membership': true, 'pl:derived': true, 'pl:source': 'history.query' },
  ] };
  const visible = uiView('members', { 'ui:scope': 'ui:currentNode' });
  assert.deepEqual(buildViewModel(visible, domain, { currentNode: id('a') }).rows.map(row => row.id),
    names.filter(name => !name.startsWith('ordinary-')).map(id));
  const index = graphIndex(domain);
  assert.equal(homeScopeId(index.byId.get(id('primary')), index), id('a'));
  for (const name of names.slice(1)) assert.equal(homeScopeId(index.byId.get(id(name)), index), null, name);
});

test('a scope without the blocker observation keeps its opaque blocker count', () => {
  const access = (name, facts) => ({ [id(name)]: facts });
  const member = (name, to) => ({ ...edge(name, to), 'pl:membership': true, 'pl:derived': true });
  const subject = issue('subject', { 'pl:blockedHidden': 1, 'pl:scopedFacts': {
    ...access('a', { blockedBy: [ref('blocker')], blockedHidden: 0 }), ...access('b', { blockedBy: [], blockedHidden: 1 }),
  } });
  const domain = graph(scope('a'), scope('b'), subject, issue('blocker', { 'pl:scopedFacts': access('a', { blockedBy: [], blockedHidden: 0 }) }),
    member('subject', 'a'), member('subject', 'b'), member('blocker', 'a'));
  const visible = uiView('members', { 'ui:scope': 'ui:currentNode' });
  const inScope = scope => buildViewModel(visible, domain, { currentNode: id(scope) }).rows.find(row => row.id === id('subject')).lifecycle;
  assert.deepEqual(inScope('a').effectiveBlockers.map(edge => edge.source), [id('blocker')]);
  assert.deepEqual(inScope('b').effectiveBlockers, []);
  assert.equal(inScope('b').blockedHidden, 1);
});

test('feed projections select authorized event attributions before filters', () => {
  const change = (name, scopes) => ({
    ...ref(name), '@type': 'pl:Change', 'pl:kind': 'comment', 'pl:time': '2026-12-01T12:00:00Z',
    'pl:target': ref('record'), 'pl:scopeNodes': scopes.map(ref), 'pl:sourceEvent': { project: 'unknown' },
  });
  const feed = { ...uiView('feed', { 'ui:scope': 'ui:currentNode', 'ui:layout': 'ui:feed', 'ui:mergeComments': false }), 'ui:sourceType': 'pl:Change' };
  const domain = graph(scope('a'), scope('b'), change('shared', ['a', 'b']), change('only-a', ['a']), change('revoked', ['removed']));
  const events = (domain, currentNode) => buildViewModel(feed, domain, { currentNode }).rawEvents.map(event => [event.id, event.scopeNode, event.scopeNodes]);
  assert.deepEqual(events(domain, id('a')), [[id('shared'), id('a'), [id('a'), id('b')]], [id('only-a'), id('a'), [id('a')]]]);
  assert.deepEqual(events(domain, id('b')), [[id('shared'), id('b'), [id('a'), id('b')]]]);
  assert.deepEqual(events({ ...domain, events: domain['@graph'].filter(node => node['@type'] === 'pl:Change') }, id('b')), events(domain, id('b')));
});

test('rollup bookmarks migrate staged scope and record IDs and separate unrelated no-home labels', () => {
  const rollup = uiView('delivery', { 'ui:layout': 'ui:rollup', 'ui:rollup': { labelNamespace: 'milestone' } });
  const ui = uiGraph(rollup);
  const domain = graph(scope('a'), issue('primary'), issue('unrelated'), issue('alone'),
    edge('primary', 'a', 'roster', { primaryAssignment: 'owner' }));
  const rows = compileWorkspace(domain, ui).views.delivery.rollups;
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(row => row.rollupId)).size, 3);
  for (const row of rows) assert.deepEqual(compileScoped(domain, ui, { rollupId: row.rollupId }).rollupDetail.children, row.children);
  const legacy = home => 'rollup:' + [rollup['@id'], '', home, 'label', 'm1'].map(encodeURIComponent).join('|');
  assert.deepEqual(compileScoped(domain, ui, { rollupId: legacy(legacyScopeId('old a')) }).rollupDetail.children, [id('primary')]);
  assert.equal(compileScoped(domain, ui, { rollupId: legacy(legacyScopeId('unmapped')) }).rollupDetail, undefined);
});

test('a current partition ID selects its own row when the record is also a child in another partition', () => {
  const rollup = uiView('delivery', {
    'ui:layout': 'ui:rollup',
    'ui:rollup': { labelNamespace: 'milestone', headerFilter: { 'ui:field': 'pl:title', 'ui:eq': 'M1 header' } },
  });
  const ui = uiGraph(rollup);
  const parent = { ...edge('header', 'member', 'parent-child'), 'pl:kind': 'parent-child',
    'pl:source': 'history.query.parent', 'pl:derived': true };
  const facts = { 'pl:scopedFacts': { [id('a')]: {}, [id('b')]: {} } };
  const unreadable = { ...parent, '@id': 'edge:header/unreadable', 'pl:to': ref('unreadable') };
  const domain = graph(scope('a'), scope('b'), issue('header', { ...facts, 'pl:title': 'M1 header' }),
    issue('member', facts), issue('unreadable', { 'pl:labels': [] }), parent, unreadable,
    ...['header', 'member'].flatMap(name => ['a', 'b'].map(scope => cohortMember(name, scope))));
  const rows = compileWorkspace(domain, ui).views.delivery.rollups;
  assert.deepEqual(rows.map(row => [row.header, row.children]), [[id('header'), [id('member')]], [null, [id('member')]]]);
  const saved = rows.find(row => !row.header).rollupId;
  const detail = compileScoped(domain, ui, { rollupId: saved }).rollupDetail;
  assert.equal(detail?.rollupId, saved);
});

const workspaceRollup = uiView('milestones', {
  'ui:sourceType': ['pl:Issue', 'pl:Gate'], 'ui:layout': 'ui:rollup', 'ui:rollup': { labelNamespace: 'milestone' },
});
const projectRollup = { ...workspaceRollup, '@id': 'ui:view/project/rollups', 'ui:scope': 'ui:currentNode' };
const rollupUi = uiGraph(workspaceRollup, projectRollup);
const rollupGraph = () => graph(scope('a'), scope('b'),
  issue('alpha'), issue('gate', { '@type': 'pl:Gate' }), issue('beta'), issue('shared'), issue('unaffiliated'),
  cohortMember('alpha', 'a'), cohortMember('gate', 'a'), cohortMember('beta', 'b'),
  cohortMember('shared', 'a'), cohortMember('shared', 'b'));

test('scoped milestone groups the issue, gate and shared member by the selected cohort', () => {
  const domain = rollupGraph();
  for (const [scope, members] of [['a', ['alpha', 'gate', 'shared']], ['b', ['beta', 'shared']]]) {
    const result = compileScoped(domain, rollupUi, { viewId: projectRollup['@id'], currentNode: id(scope) });
    assert.deepEqual(result.configErrors, []);
    const rows = result.viewModels[0].rollups;
    assert.deepEqual(rows.map(row => [row.scopeNode, row.total, [...row.children].sort()]), [[id(scope), members.length, members.map(id).sort()]]);
    const cold = compileScoped(structuredClone(domain), rollupUi, { rollupId: rows[0].rollupId });
    assert.deepEqual(cold.rollupDetail.rows.map(row => row.id).sort(), members.map(id).sort());
  }
  const index = graphIndex(domain);
  for (const name of ['alpha', 'gate', 'beta', 'shared']) assert.equal(homeScopeId(index.byId.get(id(name)), index), null);
});

test('workspace milestone groups an unambiguous cohort and isolates unassigned records', () => {
  const domain = rollupGraph();
  const rows = compileWorkspace(domain, rollupUi).views.milestones.rollups;
  assert.deepEqual(rows.map(row => [row.scopeNode, [...row.children].sort()]).sort(), [
    [id('a'), [id('alpha'), id('gate')]], [id('b'), [id('beta')]],
    [null, [id('shared')]], [null, [id('unaffiliated')]],
  ].sort());
  assert.equal(new Set(rows.map(row => row.rollupId)).size, rows.length);
  for (const row of rows) {
    const cold = compileScoped(structuredClone(domain), rollupUi, { rollupId: row.rollupId });
    assert.deepEqual(cold.rollupDetail.children, row.children);
  }
});

test('mapped legacy milestone links resolve the matching scope for workspace and project rollups', () => {
  const domain = rollupGraph();
  const legacy = (view, scope, home) => 'rollup:' + [view['@id'], scope, home, 'label', 'm1'].map(encodeURIComponent).join('|');
  const legacyA = legacyScopeId('old a');
  const workspaceLink = legacy(workspaceRollup, '', legacyA);
  const projectLink = legacy(projectRollup, legacyA, legacyA);
  const crossHomeLink = legacy(projectRollup, legacyA, legacyScopeId('old b'));
  for (const [rollupId, members] of [[workspaceLink, ['alpha', 'gate']],
    [projectLink, ['alpha', 'gate', 'shared']], [crossHomeLink, ['alpha', 'gate', 'shared']]]) {
    const cold = compileScoped(structuredClone(domain), rollupUi, { rollupId });
    assert.deepEqual(cold.configErrors, []);
    assert.deepEqual([...cold.rollupDetail.children].sort(), members.map(id).sort());
    assert.equal(cold.rollupDetail.scopeNode, id('a'));
  }
  const conflicted = compileScoped(domain, rollupUi, { rollupId: workspaceLink, currentNode: id('b') });
  assert.equal(conflicted.configErrors[0]?.code, 'unknown_rollup');
  const ambiguous = { ...domain, '@graph': [...domain['@graph'], { ...scope('c'), 'pl:legacyNames': ['old a'] }] };
  assert.equal(compileScoped(ambiguous, rollupUi, { rollupId: projectLink }).configErrors[0]?.code, 'unknown_rollup');
});

for (const relation of ['blocks', 'parent-child']) {
  test(`typed membership named ${relation} is retained in scoped lists`, () => {
    const facts = { [id('a')]: { blockedBy: [], blockedHidden: 0 } };
    const domain = graph(scope('a'), issue('member', { 'pl:scopedFacts': facts }), cohortMember('member', 'a', relation));
    domain['@graph'][0] = { ...policy, 'pl:scopeRelations': { [relation]: policy['pl:scopeRelations'].roster } };
    const view = uiView('scoped-members', { 'ui:scope': 'ui:currentNode' });
    const scoped = buildViewModel(view, domain, { currentNode: id('a') });
    assert.deepEqual(scoped.rows.map(row => row.id), [id('member')]);
  });
}

test('query membership named blocks does not add effective blockers', () => {
  const domain = graph(scope('a'), issue('member'), cohortMember('member', 'a', 'blocks'));
  const index = graphIndex(domain);
  const currentNode = index.byId.get(id('a'));
  assert.equal(deriveLifecycle(currentNode, domain, index).blocked, false);
  const page = { ...uiView('project', { 'ui:sourceType': 'pl:Project' }), '@type': 'ui:NodePage',
    'ui:relations': [{ 'ui:edge': 'effective-blocker', 'ui:direction': 'out' }] };
  assert.deepEqual(buildNodePageModel(page, domain, { currentNode }).resolvedRelations.map(panel => panel.count), [0]);
});

test('typed structural consumers keep membership out of parent filters, grouping, and rollups', () => {
  const domain = graph(scope('a'), issue('member'), cohortMember('member', 'a', 'parent-child'));
  const parents = uiView('parents', { 'ui:filter': { 'ui:edge': 'parent-child', 'ui:hasChildren': true } });
  assert.deepEqual(buildViewModel(parents, domain).rows, []);
  const view = uiView('grouped', { 'ui:layout': 'ui:grouped', 'ui:sourceType': 'pl:Project',
    'ui:groupBy': { 'ui:relation': 'parent-child', 'ui:direction': 'in' } });
  assert.deepEqual(buildViewModel(view, domain).groups.map(group => group.key), ['@missing']);
  const rollup = uiView('standalone', { 'ui:layout': 'ui:rollup', 'ui:rollup': { labelNamespace: 'unrelated' } });
  assert.deepEqual(buildViewModel(rollup, domain).rollups, []);
  const page = { ...parents, '@type': 'ui:NodePage', 'ui:relations': ['parent-child'] };
  const currentNode = graphIndex(domain).byId.get(id('member'));
  assert.deepEqual(buildNodePageModel(page, domain, { currentNode }).resolvedRelations.map(panel => panel.count), [0]);
});

test('typed scope indexes replace only projected blocker and parent edges, including top-level edges', () => {
  const facts = (values = {}) => ({ 'pl:scopedFacts': { [id('a')]: { blockedBy: [], blockedHidden: 0, ...values } } });
  const projected = (from, to, relation, kind, source, derived = false) => ({
    ...edge(from, to, relation), 'pl:kind': kind, 'pl:source': source, 'pl:derived': derived,
  });
  const domain = graph(scope('a'), issue('old-parent', facts()), issue('parent', facts()),
    issue('child', facts({ parent: ref('parent'), blockedBy: [ref('parent')] })),
    ...['old-parent', 'parent', 'child'].map(name => cohortMember(name, 'a')));
  domain.edges = [
    projected('old-parent', 'child', 'reported-blocker', 'blocks', 'bead.blocked', true),
    projected('old-parent', 'child', 'reported-parent', 'parent-child', 'history.query.parent'),
    projected('parent', 'child', 'blocks', 'blocks', 'history.query.link', true),
    projected('parent', 'child', 'parent-child', 'parent-child', 'history.query.link'),
  ];
  const page = { '@id': 'ui:page/issue', '@type': 'ui:NodePage', 'ui:sourceType': 'pl:Issue', 'ui:relations': [
    { 'ui:edge': 'effective-blocker', 'ui:direction': 'out' }, { 'ui:edge': 'parent-child', 'ui:direction': 'in' },
    { 'ui:edge': 'related', 'ui:direction': 'in', 'ui:otherAssertedEdges': true, 'ui:excludeEdges': ['scope'] },
  ] };
  const ui = uiGraph(page);
  const resolved = accessScope => compileScoped(domain, ui, { pageId: page['@id'], currentNode: id('child'), accessScope })
    .nodePageModels[0].resolvedRelations.map(panel => panel.rows.map(row => row.id));
  assert.deepEqual(resolved(), [[id('old-parent')], [id('old-parent')], [id('old-parent'), id('parent')]]);
  assert.deepEqual(resolved(id('a')), [[id('parent')], [id('parent')], [id('parent'), id('parent')]]);
});
