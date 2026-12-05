import assert from 'node:assert/strict';
import test from 'node:test';
import { compileGraph, compileWorkspace, compileScoped, buildViewModel, buildNodePageModel } from '../static/model/compiler.js';

const blocker = { '@id': 'pl:i/blocker', '@type': 'pl:Issue', 'pl:title': 'Blocker', 'pl:status': 'open', 'pl:category': 'active', 'pl:lifecycle': 'working', 'pl:fields': { title: 'Blocker' } };
const blocked = { '@id': 'pl:i/blocked', '@type': 'pl:Issue', 'pl:title': 'Blocked', 'pl:status': 'open', 'pl:category': 'active', 'pl:lifecycle': 'todo', 'pl:fields': { title: 'Blocked' } };
const child = { '@id': 'pl:i/child', '@type': 'pl:Issue', 'pl:title': 'Child', 'pl:status': 'open', 'pl:category': 'active', 'pl:lifecycle': 'todo', 'pl:fields': { title: 'Child' } };
const domain = { '@graph': [blocker, blocked, child,
  { '@id': 'pl:e/block', '@type': 'pl:Edge', 'pl:from': { '@id': blocker['@id'] }, 'pl:to': { '@id': blocked['@id'] }, 'pl:relation': 'blocks', 'pl:derived': true },
  { '@id': 'pl:e/parent', '@type': 'pl:Edge', 'pl:from': { '@id': blocked['@id'] }, 'pl:to': { '@id': child['@id'] }, 'pl:relation': 'parent-child', 'pl:derived': false } ] };
const ui = { '@graph': [
  { '@id': 'ui:page/issue', '@type': 'ui:NodePage', 'ui:sourceType': { '@id': 'pl:Issue' }, 'ui:fields': [{ 'ui:field': 'pl:fields.title', 'ui:widget': 'ui:title' }], 'ui:relations': [{ '@id': 'ui:r/waiting', 'ui:edge': 'pl:edges.effectiveBlocker', 'ui:direction': 'out', 'ui:title': 'Waiting on' }, { '@id': 'ui:r/sub', 'ui:edge': 'pl:edges.parentChild', 'ui:direction': 'out', 'ui:title': 'Sub-issues' }] },
  { '@id': 'ui:view/issues', '@type': 'ui:View', 'ui:sourceType': { '@id': 'pl:Issue' }, 'ui:layout': 'ui:list', 'ui:columns': ['pl:fields.title'] } ] };

const result = compileGraph(domain, ui);
assert.deepEqual(result.errors, []);
const page = result.manifest.nodePages[0];
assert.equal(page.fields[0].field, 'pl:fields.title');
assert.equal(page.fields[0].widget, 'title');
assert.equal(page.relations[0].direction, 'out');
const withCurrent = compileGraph(domain, ui, { currentNode: blocked });
const resolved = withCurrent.manifest.nodePages[0].resolvedRelations;
assert.equal(resolved[0].count, 1);
const model = buildViewModel({ ...ui['@graph'][0], scope: 'current', layout: 'node-page' }, domain, { currentNode: blocked });
assert.equal(model.relations[0].count, 1);
assert.equal(model.relations[0].rows[0].id, blocker['@id']);
assert.equal(model.relations[1].rows[0].id, child['@id']);
const scoped = buildViewModel({ ...ui['@graph'][0], 'ui:scope': 'ui:currentNode', 'ui:layout': 'ui:detail' }, domain, { currentNode: blocked });
assert.deepEqual(scoped.rows.map(row => row.id), [blocked['@id']]);
const pageModel = buildNodePageModel(ui['@graph'][0], domain, ui, { currentNode: blocked });
assert.equal(pageModel.resolvedRelations[0].count, 1);
assert.equal(pageModel.fields[0].raw, 'Blocked');
assert.equal(buildNodePageModel(ui['@graph'][0], domain, { currentNode: blocked }).nodeId, blocked['@id']);

const absent = 'pl:i/outside-snapshot';
const anchor = { ...blocked, 'pl:blockedHidden': 2 };
const partial = { '@graph': [anchor,
  { '@id':'pl:e/missing', '@type':'pl:Edge', 'pl:from':absent, 'pl:to':anchor['@id'], 'pl:relation':'blocks', 'pl:derived':true },
  { '@id':'pl:e/duplicate', '@type':'pl:Edge', 'pl:from':anchor['@id'], 'pl:to':absent, 'pl:relation':'duplicates' },
] };
const panels = buildNodePageModel({ ...ui['@graph'][0], 'ui:relations': [
  {'ui:edge':'pl:edges.effectiveBlocker', 'ui:direction':'out'},
  {'ui:edge':'pl:edges.related', 'ui:direction':'both', 'ui:otherAssertedEdges':true, 'ui:excludeEdges':['blocks']},
]}, partial, {currentNode:anchor}).resolvedRelations;
assert.deepEqual(panels.map(p => [p.count, p.hidden, p.rows[0].id, p.rows[0].node]), [
  [3, 2, absent, null], [1, 0, absent, null],
]);

test('malformed relation panels are diagnosed on their page and valid siblings still resolve', () => {
  const badPage = { ...ui['@graph'][0], 'ui:relations': [
    null, 'pl:edges.parentChild', ['pl:edges.related'], ui['@graph'][0]['ui:relations'][0],
  ] };
  const candidate = { '@graph': [badPage, ui['@graph'][1]] };
  const expected = [
    ['invalid_relation_panel', 'issue', 'relations[0]', null],
    ['invalid_relation_panel', 'issue', 'relations[2]', ['pl:edges.related']],
  ];
  const diagnostics = model => model.configErrors.map(e => [e.code, e.view, e.path, e.value]);
  const workspace = compileWorkspace(domain, candidate);
  assert.deepEqual(diagnostics(workspace), expected);
  assert.deepEqual(workspace.views.issues.configErrors, []);
  assert.deepEqual(workspace.views.issues.rows.map(row => row.id), [blocker, blocked, child].map(node => node['@id']));
  const route = { pageId: badPage['@id'], currentNode: blocked };
  for (const page of [
    compileScoped(domain, candidate, route).nodePages[route.pageId],
    compileGraph(domain, candidate, route).nodePages[route.pageId],
    buildNodePageModel(badPage, domain, candidate, route),
  ]) {
    assert.deepEqual(diagnostics(page), expected);
    assert.deepEqual(page.relations.map(panel => panel.relation), ['parent-child', 'effective-blocker']);
    assert.deepEqual(page.resolvedRelations.map(panel => panel.rows.map(row => row.id)), [[child['@id']], [blocker['@id']]]);
  }
});
console.log('compiler node-page PASS');
