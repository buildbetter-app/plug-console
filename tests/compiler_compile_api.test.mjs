import assert from 'node:assert/strict';
import { compileWorkspace, compileScoped } from '../static/model/compiler.js';

const scope = { '@id': 'pl:t/one', '@type': 'pl:Team', 'pl:title': 'One' };
const incident = { '@id': 'pl:i/one', '@type': 'pl:Incident', 'pl:status': 'open', 'pl:title': 'Incident' };
const outside = { ...incident, '@id': 'pl:i/two', 'pl:status': 'resolved' };
const domain = { '@graph': [scope, incident, outside, {
  '@id': 'pl:e/scope', '@type': 'pl:Edge', 'pl:from': incident['@id'], 'pl:to': scope['@id'], 'pl:relation': 'scope',
}] };
const view = { '@id': 'ui:view/work', '@type': 'ui:View', 'ui:sourceType': 'pl:Incident',
  'ui:scope': { '@id': 'ui:desk' }, 'ui:layout': 'ui:list', 'ui:columns': ['pl:title'] };
const ui = { '@graph': [
  { '@id': 'ui:desk', '@type': 'ui:Workspace' }, view,
  { ...view, '@id': 'ui:view/team-work', 'ui:scope': 'ui:currentNode' },
  { '@id': 'ui:page/team', '@type': 'ui:NodePage', 'ui:sourceType': 'pl:Team', 'ui:views': [{ '@id': 'ui:view/team-work' }] },
  { '@id': 'ui:count/work', '@type': 'ui:Count', 'ui:view': { '@id': view['@id'] } },
] };

const params = { now: '2026-11-29T00:00:00Z' };
const workspace = compileWorkspace(domain, ui, params);
assert.deepEqual(workspace.configErrors, []);
assert.deepEqual(Object.keys(workspace.views), ['work']);
assert.equal(workspace.views.work.rows.length, 2);
assert.equal(workspace.views.work.rows[0].cells[0].raw, 'Incident');
assert.strictEqual(compileWorkspace(domain, ui, { ...params, currentNode: scope }), workspace);
assert.strictEqual(compileScoped(domain, ui, {viewId: 'work', params}).views.work, workspace.views.work);

const scoped = compileScoped(domain, ui, { viewId: 'ui:view/work', currentNode: scope['@id'], params });
assert.deepEqual(Object.keys(scoped.views), ['work']);
assert.deepEqual(scoped.views.work.rows.map(row => row.id), [incident['@id']]);
assert.equal(scoped.views.work.countValue, 1);
assert.equal(scoped.manifest.counts[0].value, 2);
assert.equal(workspace.views.work.countValue, 2);
assert.equal(scoped.nodePageModels.length, 0);
assert.equal(compileScoped(domain, ui, {viewId:'work', currentNode:'missing', params}).configErrors[0].code, 'unknown_node');

const page = compileScoped(domain, ui, { pageId: 'ui:page/team', currentNode: scope, params });
assert.deepEqual(page.views, {});
assert.equal(page.nodePageModels[0].nodeId, scope['@id']);
assert.equal(page.nodePageModels[0].views[0].count, 1);

// The revision changes the selected records even when only a custom parameter
// or the UI declaration changes. A repeated hash navigation reuses the result.
const filtered = structuredClone(ui);
filtered['@graph'][1]['ui:filter'] = { 'ui:field': 'pl:status', 'ui:eq': '$state' };
assert.deepEqual(compileWorkspace(domain, filtered, {state:'open'}).views.work.rows.map(r => r.id), [incident['@id']]);
assert.deepEqual(compileWorkspace(domain, filtered, {state:'resolved'}).views.work.rows.map(r => r.id), [outside['@id']]);
const parameterUi = structuredClone(filtered);
parameterUi['@graph'].push({
  '@id': 'ui:param/state', '@type': 'ui:Parameter', 'ui:name': 'state',
  'ui:domainField': 'pl:selectedStatus', 'ui:default': 'resolved',
});
const selectedDomain = { ...domain, 'pl:selectedStatus': 'open' };
assert.equal(compileWorkspace(domain, parameterUi).manifest.params.state, 'resolved');
assert.deepEqual(compileWorkspace(selectedDomain, parameterUi).views.work.rows.map(r => r.id), [incident['@id']]);
assert.deepEqual(compileWorkspace(selectedDomain, parameterUi, { state: 'resolved' }).views.work.rows.map(r => r.id), [outside['@id']]);
assert.equal(compileWorkspace(selectedDomain, parameterUi, { state: null }).manifest.params.state, null);
const broken = structuredClone(ui);
broken['@graph'][1]['ui:layout'] = 'ui:typo';
const invalid = compileWorkspace(domain, broken);
assert.equal(invalid.views.work.countValue, null);
assert.equal(invalid.configErrors[0].code, 'unknown_layout');

const rejected = structuredClone(ui);
rejected['ui:error'] = 'duplicate @id ui:view/work';
const retained = compileWorkspace(domain, rejected, params);
assert.equal(retained.views.work.rows.length, 2);
assert.deepEqual(retained.views.work.configErrors, []);
assert.ok(retained.configErrors.some(error => error.code === 'ui_graph_invalid'));
const recovered = compileWorkspace(domain, ui, params);
assert.equal(recovered.views.work.rows.length, 2);
assert.deepEqual(recovered.configErrors, []);
console.log('compiler compile API PASS');
