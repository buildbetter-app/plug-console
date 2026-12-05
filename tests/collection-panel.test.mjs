import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileWorkspace, compileScoped } from '../static/model/compiler.js';

const root = new URL('../', import.meta.url);
const config = JSON.parse(readFileSync(new URL('ui/default.jsonld', root)));
const inProgress = config['@graph'].find(view => view['@id'] === 'ui:view/in-progress');
const panelSpec = inProgress['ui:collectionPanel'];

function workspace(panel = panelSpec) {
  return { '@graph': [
    { '@id': 'ui:workspace', '@type': 'ui:Workspace' },
    { '@id': 'ui:view/sample', '@type': 'ui:View', 'ui:sourceType': 'pl:Work', 'ui:collectionPanel': panel },
  ] };
}

function source(id, available, entries = []) {
  return { '@id': id, '@type': 'pl:Team', available, assignments: entries };
}
const sample = { ...panelSpec, 'ui:sourceType': 'pl:Team', 'ui:field': 'assignments', 'ui:availableField': 'available',
  'ui:titleField': 'reporter.name', 'ui:detailField': 'items' };
const alice = { reporter: { name: 'Alice' }, items: [{ '@id': 'pl:work/1' }, 'pl:work/2'] };
const a = source('pl:team/a', true, [alice]), b = source('pl:team/b', false, [alice]);
const expected = [{ scopeNode: a['@id'], title: 'Alice', detail: ['pl:work/1', 'pl:work/2'] }];

function graph(sources, freshness = { status: 'live' }) {
  return { 'pl:freshness': freshness, '@graph': [
    { '@id': 'pl:team-type', '@type': 'pl:NodeType', 'pl:name': 'Team', 'pl:fields': { assignments: {}, available: {} } },
    { '@id': 'pl:work-type', '@type': 'pl:NodeType', 'pl:name': 'Work', 'pl:fields': {} },
    ...sources,
  ] };
}
const compile = (sources, freshness) => compileWorkspace(graph(sources, freshness), workspace(sample)).views.sample;

test('collection entries retain known rows when another scope could not report', () => {
  const model = compile([a, b]);
  assert.deepEqual(model.configErrors, []);
  assert.equal(model.count, 0);
  assert.deepEqual(model.collectionPanel, {
    title: panelSpec['ui:title'], emptyText: panelSpec['ui:emptyText'], unknownText: panelSpec['ui:unknownText'],
    complete: false, rows: expected,
  });
  const scoped = compileScoped(graph([a, b]), workspace(sample), { viewId: 'sample', currentNode: a['@id'] });
  assert.deepEqual(scoped.views.sample.collectionPanel, { ...model.collectionPanel, complete: true });
});

test('known empty, missing coverage and stale data remain distinguishable', () => {
  const empty = compile([source('pl:team/c', true)]).collectionPanel;
  assert.equal(empty.complete, true);
  assert.deepEqual(empty.rows, []);
  const none = compile([]);
  assert.deepEqual(none.configErrors, []);
  assert.equal(none.collectionPanel.complete, false);
  assert.deepEqual(compile([b]).collectionPanel.rows, []);
  for (const freshness of [null, { status: 'stale' }, { status: 'live', restored: true }]) {
    assert.deepEqual(compile([a], freshness).collectionPanel, { ...empty, complete: false });
  }
  assert.equal(compile([source('pl:team/c', true, null)]).collectionPanel.complete, false);
});

test('panel source and both collection fields use the selected type schema', () => {
  for (const [property, value, code] of [
    ['sourceType', 'pl:NotAType', 'unknown_type'], ['field', 'absent', 'unknown_field'], ['availableField', 'absent', 'unknown_field'],
  ]) {
    const ui = workspace({ ...sample, ['ui:' + property]: value });
    const view = compileWorkspace(graph([]), ui).views.sample;
    assert.ok(view.configErrors.some(error => error.code === code && error.path === 'collectionPanel.' + property));
    assert.equal(view.collectionPanel, null);
  }
});

test('the default declaration reads the real legacy adapter projection', () => {
  const snapshot = { plug: { status: 'live' }, projects: [
    { name: 'A', presenceOk: true, presence: [{ sessionId: 's1', displayName: 'Alice', workingOn: [{ id: 'w-1' }] }] },
    { name: 'B', presenceOk: false, presence: [] },
  ] };
  const project = 'import json,os,sys,tempfile\nwith tempfile.TemporaryDirectory() as d:\n os.environ["PLUG_CONSOLE_STATE"]=d\n from server import project_domain_graph\n print(json.dumps(project_domain_graph(json.load(sys.stdin))))';
  const domain = JSON.parse(execFileSync('python3', ['-B', '-c', project], { cwd: root, input: JSON.stringify(snapshot) }));
  const view = compileWorkspace(domain, config).views['in-progress'];
  assert.deepEqual(view.configErrors, []);
  const scope = domain['@graph'].find(node => node['@type'] === 'pl:Project' && node['pl:name'] === 'A');
  assert.deepEqual(view.collectionPanel.rows, [{ scopeNode: scope['@id'], title: 'Alice', detail: ['w-1'] }]);
  assert.equal(view.collectionPanel.complete, false);
});
