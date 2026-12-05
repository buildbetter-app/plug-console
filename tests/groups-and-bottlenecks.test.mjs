import assert from 'node:assert/strict';
import { compileWorkspace } from '../static/model/compiler.js';

const issue = (id, title, fields = {}) => ({
  '@id': 'pl:i/' + id,
  '@type': 'pl:Issue',
  'pl:title': title,
  'pl:status': 'open',
  'pl:fields': { title, priority: 2, severity: 'medium', ...fields },
});
const edge = (id, from, to, relation, derived = false) => ({
  '@id': 'pl:e/' + id,
  '@type': 'pl:Edge',
  'pl:from': { '@id': from },
  'pl:to': { '@id': to },
  'pl:relation': relation,
  'pl:derived': derived,
});

const blocker = issue('blocker', 'Blocker', { priority: 1, severity: 'critical' });
const alternate = issue('alternate', 'Alternate', { priority: 0, severity: 'high' });
const blockedA = issue('blocked-a', 'Blocked A', { severity: 'low' });
const blockedB = issue('blocked-b', 'Blocked B', { severity: 'low' });
const blockedC = issue('blocked-c', 'Blocked C', { severity: 'high' });
const asserted = issue('asserted', 'Asserted only');
const enumWorking = issue('enum-working', 'Working enum', { severity: 'working' });
const domain = {
  '@graph': [
    blocker, alternate, blockedA, blockedB, blockedC, asserted, enumWorking,
    edge('impedes-a', blocker['@id'], blockedA['@id'], 'impedes'),
    edge('impedes-b', blocker['@id'], blockedB['@id'], 'impedes'),
    edge('impedes-b-duplicate', blocker['@id'], blockedB['@id'], 'impedes'),
    edge('impedes-chain', blockedA['@id'], blockedC['@id'], 'impedes'),
    edge('blocks-asserted', alternate['@id'], asserted['@id'], 'blocks', false),
    edge('blocks-effective', alternate['@id'], blockedC['@id'], 'blocks', true),
  ],
};

const workspace = {
  '@id': 'ui:workspace',
  '@type': 'ui:Workspace',
  'ui:title': 'Grouping test',
  'ui:defaultView': { '@id': 'ui:view/by-severity' },
};
const parameter = {
  '@id': 'ui:param/board-order',
  '@type': 'ui:Parameter',
  'ui:name': 'arrange',
  'ui:default': 'severity',
  'ui:options': ['severity', 'status'],
};
const bySeverity = {
  '@id': 'ui:view/by-severity',
  '@type': 'ui:View',
  'ui:sourceType': { '@id': 'pl:Issue' },
  'ui:layout': 'ui:board',
  'ui:groupBy': { '@id': 'ui:param/board-order' },
  'ui:groupOptions': [
    {
      'ui:value': 'severity',
      'ui:label': 'Severity',
      'ui:groupBy': { 'ui:field': 'pl:fields.severity', 'ui:valueLabels': { critical: 'Critical', high: 'High', low: 'Low' } },
    },
    {
      'ui:value': 'status',
      'ui:label': 'State',
      'ui:aliases': ['state'],
      'ui:groupBy': { 'ui:field': 'pl:status' },
    },
  ],
  'ui:columns': ['pl:fields.title'],
};
const lifecycle = {
  '@id': 'ui:view/by-lifecycle',
  '@type': 'ui:View',
  'ui:sourceType': { '@id': 'pl:Issue' },
  'ui:layout': 'ui:groupedList',
  'ui:groupBy': 'ui:derived/lifecycle',
  'ui:columns': ['pl:fields.title'],
};
const customBottleneck = {
  '@id': 'ui:view/custom-bottleneck',
  '@type': 'ui:View',
  'ui:sourceType': { '@id': 'pl:Issue' },
  'ui:layout': 'ui:bottleneckGrouping',
  'ui:groupBy': { 'ui:relation': 'impedes', 'ui:direction': 'in' },
  'ui:groupSort': ['-ui:derived/downstreamCount', '-ui:derived/directCount', 'pl:fields.priority', 'pl:@id'],
  'ui:columns': ['pl:fields.title'],
  'ui:filter': { 'ui:derived': 'open' },
};

function compile(extra = [], params = {}, graph = domain) {
  return compileWorkspace(graph, {
    '@context': { pl: 'https://plug.dev/ontology#', ui: 'https://plug.dev/ui#' },
    '@graph': [workspace, parameter, bySeverity, lifecycle, customBottleneck, ...extra],
  }, { now: '2026-11-29T00:00:00Z', ...params });
}

// A parameter's @id may differ from its runtime preference name. The model
// exposes the runtime key and resolved choice for generic controls.
{
  const model = compile().views['by-severity'];
  assert.equal(model.groupParameter, 'arrange');
  assert.equal(model.groupValue, 'severity');
  assert.deepEqual(model.groupOptions, [
    { value: 'severity', label: 'Severity' },
    { value: 'status', label: 'State' },
  ]);
  assert.equal(model.groupKind, 'field');
  assert.equal(model.groups[0].kind, 'field');
  assert.deepEqual(model.groups.map(group => group.key), ['critical', 'high', 'low', 'medium', 'working']);
  assert.equal(model.groups.find(group => group.key === 'working').kind, 'field');

  for (const selected of ['status', 'state']) {
    const supplied = compile([], { arrange: selected }).views['by-severity'];
    assert.equal(supplied.groupValue, 'status');
    assert.equal(supplied.groups[0].kind, 'field');
    assert.deepEqual(supplied.groups.map(group => group.key), ['open']);
  }

  const invalid = compile([], { arrange: 'unknown' }).views['by-severity'];
  assert.equal(invalid.groupValue, 'severity', 'unknown selections fall back to the declared default choice');
  assert.deepEqual(invalid.groups.map(group => group.key), ['critical', 'high', 'low', 'medium', 'working']);

  const lifecycleModel = compile().views['by-lifecycle'];
  assert.equal(lifecycleModel.groupParameter, null);
  assert.equal(lifecycleModel.groupValue, null);
  assert.equal(lifecycleModel.groupKind, 'lifecycle');
  assert.ok(lifecycleModel.groups.every(group => group.kind === 'lifecycle'));
  assert.ok(lifecycleModel.groups.some(group => group.key === 'working' || group.key === 'todo'));
}

// A custom bottleneck relation is honored. Parallel edges are deduplicated,
// and downstream is the unique transitive count, including a cycle guard.
{
  const model = compile().views['custom-bottleneck'];
  assert.deepEqual(model.configErrors, []);
  const blockerGroup = model.groups.find(group => group.key === blocker['@id']);
  assert.ok(blockerGroup, 'custom impedes relation creates the blocker group');
  assert.equal(blockerGroup.direct, 2, 'parallel edges do not duplicate a blocked row');
  assert.equal(blockerGroup.downstream, 3, 'transitive downstream is unique');
  assert.equal(blockerGroup.node['@id'], blocker['@id']);
  assert.equal(blockerGroup.kind, 'relation');
  assert.deepEqual(blockerGroup.rows.map(row => row.id).sort(), [blockedA['@id'], blockedB['@id']].sort());
  assert.equal(model.groups.find(group => group.key === alternate['@id']), undefined, 'unrelated effective blocks do not enter custom relation');

  const outgoing = {
    ...customBottleneck, '@id': 'ui:view/custom-bottleneck-out',
    'ui:groupBy': { 'ui:relation': 'impedes', 'ui:direction': 'out' },
  };
  const outModel = compile([outgoing]).views['custom-bottleneck-out'];
  assert.deepEqual(outModel.configErrors, []);
  const reverseEnd = outModel.groups.find(group => group.key === blockedC['@id']);
  assert.equal(reverseEnd.downstream, 2);
  assert.deepEqual(reverseEnd.rows.map(row => row.id), [blockedA['@id']]);

  const cycle = structuredClone(domain);
  cycle['@graph'].push(edge('impedes-cycle', blockedC['@id'], blocker['@id'], 'impedes'));
  const cycleModel = compile([], {}, cycle).views['custom-bottleneck'];
  // The cycle must terminate and retain finite unique downstream counts.
  assert.deepEqual(cycleModel.groups.map(group => group.downstream), [3, 3, 3]);

  const tied = structuredClone(domain);
  tied['@graph'].push(edge('tie', alternate['@id'], asserted['@id'], 'impedes'));
  const ranked = {
    ...customBottleneck, '@id': 'ui:view/ranked',
    'ui:groupSort': ['-ui:derived/directCount', '-pl:fields.severity', 'pl:@id'],
    'ui:sort': ['-pl:fields.title'],
  };
  const rankedModel = compile([ranked], {}, tied).views.ranked;
  assert.deepEqual(rankedModel.groups.map(group => group.key), [blocker['@id'], blockedA['@id'], alternate['@id']]);
  assert.deepEqual(rankedModel.groups[0].rows.map(row => row.id), [blockedB['@id'], blockedA['@id']]);
}

// The shipped default uses effective blockers. An asserted blocks edge alone
// is not treated as an effective bottleneck.
{
  const effective = { ...customBottleneck, '@id': 'ui:view/effective', 'ui:groupBy': 'pl:edges.effectiveBlocker' };
  const model = compile([effective]).views.effective;
  assert.deepEqual(model.configErrors, []);
  assert.deepEqual(model.groups.map(group => group.key), [alternate['@id']]);
  assert.deepEqual(model.groups[0].rows.map(row => row.id), [blockedC['@id']], 'only the derived blocks edge is effective');
}

// Incompatible relation directions and malformed ranking declarations must be
// visible configuration errors rather than silently using effective blockers.
{
  const cases = [
    ['ui:groupBy', { 'ui:relation': 'impedes', 'ui:direction': 'sideways' }, 'unsupported_bottleneck_direction', 'groupBy.direction'],
    ['ui:groupSort', ['-ui:derived/noSuchRank'], 'unknown_field', 'groupSort[0]'],
    ['ui:groupSort', [{ 'ui:field': 'pl:fields.severity', 'ui:direction': 'sideways' }], 'unknown_sort_direction', 'groupSort[0].direction'],
    ['ui:groupBy', { 'ui:field': 'pl:fields.severity' }, 'unsupported_bottleneck_grouping', 'groupBy'],
  ];
  for (const [field, value, code, path] of cases) {
    const invalid = { ...customBottleneck, '@id': 'ui:view/invalid', [field]: value };
    const result = compile([invalid]);
    const matches = error => error.code === code && error.path === path && error.view === 'invalid';
    assert.ok(result.views.invalid.configErrors.some(matches), code + ' on view at ' + path);
    assert.ok(result.configErrors.some(matches), code + ' in workspace at ' + path);
  }
}

console.log('groups and bottlenecks PASS');
