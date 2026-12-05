import assert from 'node:assert/strict';
import { compileScoped, compileWorkspace, graphIndex } from '../static/model/compiler.js';

// Scope membership is represented by first-class edge resources. The ordinary
// node_ref fields below are deliberately also @id references. They must remain
// values in cells and must not be inventoried as membership or service edges.
const teamA = 'plug://fixture/team-a';
const teamB = 'plug://fixture/team-b';
const childTeam = 'plug://fixture/team-child';
const serviceA = 'plug://fixture/service-a';
const serviceB = 'plug://fixture/service-b';
const i1 = 'plug://fixture/incident-1';
const i2 = 'plug://fixture/incident-2';
const i3 = 'plug://fixture/incident-3';
const i4 = 'plug://fixture/incident-4';
const nestedIncident = 'plug://fixture/incident-nested';

const nodeType = {
  '@id': 'pl:type/Incident', '@type': 'pl:NodeType', 'pl:name': 'Incident',
  'pl:fields': {
    title: { 'pl:datatype': 'string' },
    service: { 'pl:datatype': 'node_ref', 'pl:targetTypes': ['pl:Service'] },
    severity: { 'pl:datatype': 'string' },
  },
};
const domain = { '@context': { pl: 'https://plug.dev/ontology#' }, '@graph': [
  { '@id': teamA, '@type': 'pl:Team', 'pl:title': 'Team A' },
  { '@id': teamB, '@type': 'pl:Team', 'pl:title': 'Team B' },
  { '@id': childTeam, '@type': 'pl:Team', 'pl:title': 'Nested team' },
  { '@id': serviceA, '@type': 'pl:Service', 'pl:title': 'Service A' },
  { '@id': serviceB, '@type': 'pl:Service', 'pl:title': 'Service B' },
  { '@id': i1, '@type': 'pl:Incident', 'pl:status': 'open', 'pl:title': 'First',
    'pl:fields': { title: 'First', severity: 'critical', service: { '@id': serviceA } },
    // The alias is not an edge resource. It is retained as a node_ref value.
    'pl:scope': { '@id': teamA }, 'pl:service': { '@id': serviceA } },
  { '@id': i2, '@type': 'pl:Incident', 'pl:status': 'open', 'pl:title': 'Second',
    'pl:fields': { title: 'Second', severity: 'high', service: { '@id': serviceA } } },
  { '@id': i3, '@type': 'pl:Incident', 'pl:status': 'open', 'pl:title': 'Non-home',
    'pl:fields': { title: 'Non-home', severity: 'low', service: { '@id': serviceB } } },
  { '@id': i4, '@type': 'pl:Incident', 'pl:status': 'open', 'pl:title': 'Other team',
    'pl:scope': { '@id': teamA },
    'pl:fields': { title: 'Other team', severity: 'low', service: { '@id': serviceB } } },
  { '@id': nestedIncident, '@type': 'pl:Incident', 'pl:status': 'open', 'pl:title': 'Nested',
    'pl:fields': { title: 'Nested', severity: 'medium', service: { '@id': serviceB } } },
  { '@id': 'pl:e/scope-1', '@type': 'pl:Edge', 'pl:from': { '@id': i1 }, 'pl:to': { '@id': teamA },
    'pl:relation': 'scope', 'pl:properties': { home: true } },
  { '@id': 'pl:e/scope-2', '@type': 'pl:Edge', 'pl:from': { '@id': i2 }, 'pl:to': { '@id': teamA },
    'pl:relation': 'scope', 'pl:properties': { home: true } },
  { '@id': 'pl:e/nonhome', '@type': 'pl:Edge', 'pl:from': { '@id': i3 }, 'pl:to': { '@id': teamA },
    'pl:relation': 'scope', 'pl:properties': { home: false } },
  { '@id': 'pl:e/other', '@type': 'pl:Edge', 'pl:from': { '@id': i4 }, 'pl:to': { '@id': teamB },
    'pl:relation': 'scope', 'pl:properties': { home: true } },
  { '@id': 'pl:e/reverse', '@type': 'pl:Edge', 'pl:from': { '@id': teamA }, 'pl:to': { '@id': i4 },
    'pl:relation': 'scope', 'pl:properties': { home: true } },
  { '@id': 'pl:e/archived', '@type': 'pl:Edge', 'pl:from': { '@id': i3 }, 'pl:to': { '@id': teamA },
    'pl:relation': 'scope', 'pl:properties': { home: true }, 'pl:archived': true },
  { '@id': 'pl:e/archived-property', '@type': 'pl:Edge', 'pl:from': { '@id': i4 }, 'pl:to': { '@id': teamA },
    'pl:relation': 'scope', 'pl:properties': { home: true, archived: true } },
  { '@id': 'pl:e/nested-team', '@type': 'pl:Edge', 'pl:from': { '@id': childTeam }, 'pl:to': { '@id': teamA },
    'pl:relation': 'scope', 'pl:properties': { home: true } },
  { '@id': 'pl:e/nested-incident', '@type': 'pl:Edge', 'pl:from': { '@id': nestedIncident }, 'pl:to': { '@id': childTeam },
    'pl:relation': 'scope', 'pl:properties': { home: true } },
  { '@id': 'pl:ontology', '@type': 'pl:Ontology', 'pl:types': [nodeType,
    { '@id': 'pl:type/Team', '@type': 'pl:NodeType', 'pl:name': 'Team' },
    { '@id': 'pl:type/Service', '@type': 'pl:NodeType', 'pl:name': 'Service' },
  ] },
] };

const scopedView = {
  '@id': 'ui:view/team-incidents', '@type': 'ui:View', 'ui:title': 'Team incidents',
  'ui:sourceType': { '@id': 'pl:Incident' }, 'ui:scope': 'ui:currentNode',
  'ui:layout': 'ui:list', 'ui:scopeEdges': 'scope', 'ui:scopeDirection': 'in',
  'ui:scopeProperties': { home: true }, 'ui:scopeNested': false,
  'ui:columns': ['pl:@id', 'pl:fields.title', { 'ui:field': 'pl:fields.service', 'ui:widget': 'ui:node-ref' }],
};
const page = { '@id': 'ui:page/team', '@type': 'ui:NodePage', 'ui:sourceType': { '@id': 'pl:Team' },
  'ui:views': [{ '@id': scopedView['@id'] }],
  'ui:relations': [
    { '@id': 'ui:panel/members', 'ui:edge': 'scope', 'ui:direction': 'in' },
    { '@id': 'ui:panel/home-members', 'ui:edge': 'scope', 'ui:direction': 'in', 'ui:scopeProperties': { home: true } },
    { '@id': 'ui:panel/archived', 'ui:edge': 'scope', 'ui:direction': 'in', 'ui:scopeArchived': true },
  ] };
const issuePage = { '@id': 'ui:page/incident', '@type': 'ui:NodePage', 'ui:sourceType': { '@id': 'pl:Incident' },
  'ui:fields': [{ 'ui:field': 'pl:fields.service', 'ui:widget': 'ui:node-ref' }] };
const workspaceView = { '@id': 'ui:view/by-service', '@type': 'ui:View', 'ui:title': 'By service',
  'ui:sourceType': { '@id': 'pl:Incident' }, 'ui:scope': { '@id': 'ui:workspace' }, 'ui:layout': 'ui:groupedList',
  'ui:filter': { 'ui:field': 'pl:fields.service', 'ui:eq': serviceA },
  'ui:sort': ['pl:fields.service', 'pl:@id'], 'ui:groupBy': 'pl:fields.service', 'ui:columns': ['pl:fields.title'] };
const ui = { '@context': { pl: 'https://plug.dev/ontology#', ui: 'https://plug.dev/ui#' }, '@graph': [
  { '@id': 'ui:workspace', '@type': 'ui:Workspace' }, scopedView, page, issuePage, workspaceView,
] };

const index = graphIndex(domain);
assert.deepEqual(index.outgoing.get(i1).map(edge => [edge.id, edge.relation, edge.target]),
  [['pl:e/scope-1', 'scope', teamA]], 'Only the asserted scope edge belongs in adjacency');

const pageResult = compileScoped(domain, ui, { pageId: page['@id'], currentNode: teamA, params: { now: '2026-11-29T00:00:00Z' } });
assert.deepEqual(pageResult.configErrors, []);
assert.deepEqual(pageResult.nodePageModels[0].resolvedRelations[0].rows.map(row => row.id),
  [i1, i2, i3, childTeam], 'Active membership edges appear once in source order');
assert.deepEqual(pageResult.nodePageModels[0].resolvedRelations[1].rows.map(row => row.id),
  [i1, i2, childTeam], 'Home membership applies equally to panels and list views');
assert.deepEqual(pageResult.nodePageModels[0].resolvedRelations[2].rows.map(row => row.id),
  [i3, i4], 'Historical panels include only archived edges from each supported projection');
assert.deepEqual(pageResult.nodePageModels[0].views[0].rows.map(row => row.id), [i1, i2]);
const scopedRows = pageResult.nodePageModels[0].views[0].rows;
assert.deepEqual(scopedRows[0].cells[2].raw, { '@id': serviceA }, 'compiled node_ref cells retain a JSON-LD reference');

const issueResult = compileScoped(domain, ui, { pageId: issuePage['@id'], currentNode: i1 });
assert.deepEqual(issueResult.nodePageModels[0].fields[0].raw, { '@id': serviceA });

const workspace = compileWorkspace(domain, ui, { now: '2026-11-29T00:00:00Z' });
const byService = workspace.views['by-service'];
assert.deepEqual(byService.rows.map(row => row.id), [i1, i2]);
assert.deepEqual(byService.groups.map(group => group.key), [serviceA]);

const all = { ...workspaceView, '@id': 'ui:view/all', 'ui:sort': ['-pl:fields.service', '-pl:@id'] };
delete all['ui:filter'];
const allView = compileWorkspace(domain, { ...ui, '@graph': [...ui['@graph'], all] }).views.all;
assert.deepEqual(allView.rows.map(row => row.id), [nestedIncident, i4, i3, i2, i1]);
assert.deepEqual(allView.groups.map(group => [group.key, group.count]), [[serviceA, 2], [serviceB, 3]]);

const direct = { ...scopedView, '@id': 'ui:view/direct' };
delete direct['ui:scopeProperties'];
delete direct['ui:scopeEdges'];
delete direct['ui:scopeDirection'];
const directUi = { ...ui, '@graph': [...ui['@graph'], direct] };
const directResult = compileScoped(domain, directUi, { viewId: direct['@id'], currentNode: teamA });
assert.deepEqual(directResult.views.direct.rows.map(row => row.id), [i1, i2, i3],
  'Default scoping reads active, incoming, direct membership only');

const history = { ...scopedView, '@id': 'ui:view/history', 'ui:scopeArchived': true };
const historyUi = { ...ui, '@graph': [...ui['@graph'], history] };
const historical = compileScoped(domain, historyUi, { viewId: history['@id'], currentNode: teamA });
assert.deepEqual(historical.views.history.configErrors, []);
assert.deepEqual(historical.views.history.rows.map(row => row.id), [i3, i4]);

for (const badSelector of [{ 'ui:scopeProperties': ['home'] }, { 'ui:scopeDirection': 'sideways' }]) {
  const invalid = { ...direct, ...badSelector };
  const invalidUi = { ...ui, '@graph': [...ui['@graph'], invalid] };
  const result = compileScoped(domain, invalidUi, { viewId: invalid['@id'], currentNode: teamA });
  assert.ok(result.views.direct.configErrors.some(error => error.code === 'unsupported_scope_selector'),
    `Invalid selector must be visible on its view: ${JSON.stringify(badSelector)}`);
}

const nestedView = { ...scopedView, '@id': 'ui:view/nested', 'ui:scopeNested': true };
const nestedUi = { ...ui, '@graph': [...ui['@graph'], nestedView] };
const nestedResult = compileScoped(domain, nestedUi, { viewId: nestedView['@id'], currentNode: teamA });
assert.ok(nestedResult.configErrors.some(error => error.code === 'unsupported_scope_selector'),
  'nested scopes require an authoritative closure or a visible configuration error');

const unspecifiedView = { ...direct, '@id': 'ui:view/unspecified' };
delete unspecifiedView['ui:scopeNested'];
const unspecifiedUi = { ...ui, '@graph': [...ui['@graph'], unspecifiedView] };
const observed = compileScoped(domain, unspecifiedUi, { viewId: unspecifiedView['@id'], currentNode: teamA });
assert.ok(observed.views.unspecified.configErrors.some(error => error.code === 'unsupported_scope_selector'),
  'a visible team within a team needs an explicit direct selector when closure is unavailable');

const nestedDomain = structuredClone(domain);
nestedDomain['@graph'].find(node => node['@type'] === 'pl:Ontology')['pl:scopeRelations'] = {
  scope: { edge_kind: 'scope', source_types: ['Incident', 'Team'], target_scope_types: ['Team'],
    membership: { allow_nested_scopes: true } },
};
// Remove the observed chain so this assertion independently exercises the
// ontology's nesting policy even on a partial graph.
nestedDomain['@graph'] = nestedDomain['@graph'].filter(node => node['@id'] !== 'pl:e/nested-team');
const implicit = compileScoped(nestedDomain, unspecifiedUi, { viewId: unspecifiedView['@id'], currentNode: teamA });
assert.ok(implicit.views.unspecified.configErrors.some(error => error.code === 'unsupported_scope_selector'),
  'a nested ontology cannot silently omit indirect members when the selector is unspecified');
const explicit = compileScoped(nestedDomain, directUi, { viewId: direct['@id'], currentNode: teamA });
assert.deepEqual(explicit.views.direct.configErrors, []);
assert.deepEqual(explicit.views.direct.rows.map(row => row.id), [i1, i2, i3],
  'a view can explicitly request direct membership in a scope that also permits nesting');

const renamedDomain = structuredClone(nestedDomain);
const relations = renamedDomain['@graph'].find(node => node['@type'] === 'pl:Ontology')['pl:scopeRelations'];
relations.roster = { ...relations.scope, edge_kind: 'belongs-to', membership: { allow_nested_scopes: false } };
delete relations.scope;
for (const node of renamedDomain['@graph']) {
  if (node['pl:relation'] === 'scope') node['pl:relation'] = 'belongs-to';
}
const renamed = compileScoped(renamedDomain, directUi, { viewId: direct['@id'], currentNode: teamA });
assert.deepEqual(renamed.views.direct.configErrors, []);
assert.deepEqual(renamed.views.direct.rows.map(row => row.id), [i1, i2, i3],
  'the ontology binds membership to its edge kind when the view omits scopeEdges');

console.log('scope edges and node_ref PASS');
