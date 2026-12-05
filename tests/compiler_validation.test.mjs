import assert from 'node:assert/strict';
import { compileGraph } from '../static/model/compiler.js';

const domain = { '@graph': [
  { '@id': 'pl:i/1', '@type': 'pl:Issue', 'pl:status': 'open', 'pl:fields': { title: 'Example', severity: 'high' } },
  { '@id': 'pl:ontology', '@type': 'pl:Ontology', 'pl:types': [
    { '@id': 'pl:Issue', '@type': 'pl:NodeType', 'pl:fields': {
      title: { '@id': 'pl:title' },
      status: { '@id': 'pl:status' },
      severity: { '@id': 'pl:severity' },
    } },
  ] },
] };

const base = {
  '@context': { pl: 'https://plug.dev/ontology#', ui: 'https://plug.dev/ui#' },
  '@graph': [{
    '@id': 'ui:view/all-issues',
    '@type': 'ui:View',
    'ui:sourceType': { '@id': 'pl:Issue' },
    'ui:layout': 'ui:list',
  }],
};

function errorsFor(patch, graph = domain) {
  const ui = structuredClone(base);
  Object.assign(ui['@graph'][0], patch);
  return compileGraph(graph, ui, { now: '2026-11-29T00:00:00Z' });
}

for (const [label, patch, path] of [
  ['filter', { 'ui:filter': { 'ui:field': 'pl:fields.nonexistent', 'ui:eq': 'x' } }, 'filter.ui:field'],
  ['nested section filter', { 'ui:sections': [{ 'ui:filter': { 'ui:not': { 'ui:field': 'pl:missing' } } }] }, 'sections[0].filter.ui:not.ui:field'],
  ['nested section sort', { 'ui:sections': [{ 'ui:sort': [{ 'ui:path': 'pl:nope' }] }] }, 'sections[0].sort[0]'],
  ['column string', { 'ui:columns': ['pl:status', 'pl:fields.missing'] }, 'columns[1]'],
  ['group object', { 'ui:groupBy': { 'ui:path': 'pl:fields.missing' } }, 'groupBy'],
  ['sort object', { 'ui:sort': [{ 'ui:property': 'pl:fields.missing' }] }, 'sort[0]'],
  ['nested option group', { 'ui:groupOptions': [{ 'ui:groupBy': { 'ui:field': 'pl:nope' } }] }, 'groupOptions[0].groupBy'],
  ['conditional visibility', { 'ui:hideFilters': [{ 'ui:filter': { 'ui:field': 'pl:missing' } }] }, 'hideFilters[0].filter.ui:field'],
  ['column', { 'ui:columns': [{ 'ui:field': 'pl:fields.nonexistent' }] }, 'columns[0]'],
  ['sort', { 'ui:sort': ['pl:fields.nonexistent'] }, 'sort[0]'],
  ['groupBy', { 'ui:groupBy': 'pl:fields.nonexistent' }, 'groupBy'],
]) {
  const result = errorsFor(patch);
  const error = result.configErrors.find(item => item.code === 'unknown_field');
  assert.ok(error, `${label} should report unknown_field`);
  assert.equal(error.view, 'all-issues');
  assert.equal(error.path, path);
  assert.ok(result.views['all-issues'].configErrors.some(item => item.code === 'unknown_field'), `${label} should be visible on the view`);
}

const unknownOperator = errorsFor({ 'ui:filter': { 'ui:field': 'pl:status', 'ui:equals': 'open' } });
assert.ok(unknownOperator.configErrors.some(item => item.code === 'unknown_filter_operator'));
assert.ok(unknownOperator.views['all-issues'].configErrors.some(item => item.code === 'unknown_filter_operator'));

const validCore = errorsFor({
  'ui:filter': { 'ui:field': 'pl:@id', 'ui:eq': 'pl:i/1' },
  'ui:columns': ['pl:@id', 'pl:status'],
  'ui:sort': ['pl:status'],
  'ui:groupBy': 'pl:status',
});
assert.deepEqual(validCore.configErrors, []);
assert.equal(validCore.views['all-issues'].rows.length, 1);

const badOpValue = errorsFor({ 'ui:sections': [{ 'ui:filter': { 'ui:field': 'pl:status', 'ui:op': 'equalz', 'ui:value': 'open' } }] });
assert.ok(badOpValue.configErrors.some(error => error.code === 'unknown_filter_operator' && error.path === 'sections[0].filter.ui:op'));

const empty = { '@graph': [
  { '@id': 'pl:type/team', '@type': 'pl:NodeType', 'pl:name': 'team', 'pl:fields': { headcount: { 'pl:datatype': 'integer' } } },
  { '@id': 'pl:type/team-extra', '@type': 'pl:NodeType', 'pl:name': 'Team', 'pl:fields': [{ '@id': 'pl:fields/group' }] },
  { '@id': 'pl:fields/group', '@type': 'pl:Field', 'pl:name': 'group' },
  { '@id': 'pl:type/ticket', '@type': 'pl:NodeType', 'pl:name': 'Ticket', 'pl:fields': { priority: { 'pl:datatype': 'integer' } } },
  { '@id': 'pl:t/one', '@type': 'pl:Ticket', 'pl:fields': { priority: 3, migration: null } },
] };
const team = { 'ui:sourceType': 'pl:Team' };
const teamView = errorsFor({ ...team, 'ui:columns': ['pl:@id', 'pl:status', 'pl:fields.headcount', 'pl:fields.group'] }, empty);
assert.deepEqual(teamView.configErrors, []);
assert.equal(teamView.views['all-issues'].rows.length, 0);
const unrelatedFields = errorsFor({ ...team, 'ui:columns': ['pl:fields.priority', 'pl:fields.migration'] }, empty).configErrors;
assert.deepEqual(unrelatedFields.map(error => error.value), ['pl:fields.priority', 'pl:fields.migration']);
assert.deepEqual(errorsFor({ 'ui:sourceType': 'pl:Ticket', 'ui:columns': ['pl:fields.migration'] }, empty).configErrors, []);
assert.deepEqual(errorsFor({ 'ui:sourceType': [], 'ui:columns': ['pl:fields.headcount'] }, empty).configErrors, []);
assert.ok(errorsFor({ 'ui:sourceType': 'pl:Unlikely' }, empty).configErrors.some(error => error.code === 'unknown_type'));

function compiledCount(count, params = {}) {
  const ui = structuredClone(base);
  ui['@graph'][0]['ui:sections'] = [
    { '@id': 'ui:section/conditional', 'ui:requiresParameter': 'enabled', 'ui:filter': true },
    { '@id': 'ui:section/all', 'ui:filter': true },
  ];
  ui['@graph'].push({ '@id': 'ui:count/test', '@type': 'ui:Count', 'ui:view': { '@id': 'ui:view/all-issues' }, ...count });
  return compileGraph(domain, ui, params);
}

for (const [declaration, code, path] of [
  [{ 'ui:section': { '@id': 'ui:section/bad' } }, 'unknown_section', 'section'],
  [{ 'ui:view': 'ui:view/unknown' }, 'unknown_view', 'view'],
  [{ 'ui:view': 'ui:wrong/all-issues' }, 'unknown_view', 'view'],
  [{ 'ui:filter': { 'ui:field': 'pl:fields.nope', 'ui:eq': 'x' } }, 'unknown_field', 'filter.ui:field'],
  [{ 'ui:filter': { 'ui:field': 'pl:status', 'ui:equals': 'x' } }, 'unknown_filter_operator', 'filter.ui:equals'],
]) {
  const result = compiledCount(declaration);
  const count = result.manifest.counts[0];
  assert.equal(count.value, null);
  assert.deepEqual(result.views['all-issues'].configErrors, []);
  assert.ok(result.configErrors.some(e => !e.view && e.count === count.id && e.code === code && e.path === path));
  if (code !== 'unknown_view') {
    assert.equal(result.views['all-issues'].countValue, null);
    assert.equal(result.views['all-issues'].visibleCount, 1);
  }
}
assert.equal(compiledCount({ 'ui:section': 'ui:section/conditional' }).manifest.counts[0].value, 0);
assert.equal(compiledCount({ 'ui:section': 'ui:section/conditional' }, { enabled: true }).manifest.counts[0].value, 1);
assert.equal(compiledCount({ 'ui:filter': false }).manifest.counts[0].value, 0);
assert.equal(compiledCount({ 'ui:filter': { 'ui:field': 'pl:fields.severity', 'ui:eq': 'high' } }).manifest.counts[0].value, 1);
console.log('compiler validation PASS');
