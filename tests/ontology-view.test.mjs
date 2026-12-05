import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileScoped, compileWorkspace } from '../static/model/compiler.js';

const ref = id => ({ '@id': id });
const node = (id, type, data = {}) => ({ ...ref(id), '@type': 'pl:' + type, ...data });
const view = { '@id': 'ui:view/schema', '@type': 'ui:View', 'ui:sourceType': 'pl:Ontology', 'ui:layout': 'ui:ontology' };
const ui = { '@graph': [view] };

function overlay(scope, datatype) {
  const schema = scope + '/schema', type = schema + '/incident', field = type + '/level';
  const workflow = schema + '/process', status = schema + '/waiting', rule = workflow + '/triage';
  return [
    node(scope, 'Team', { 'pl:name': 'Support' }),
    node(schema, 'Ontology', { 'pl:scope': ref(scope), 'pl:nodeTypes': [ref(type)], 'pl:statuses': [ref(status)], 'pl:workflows': [ref(workflow)] }),
    node(type, 'NodeType', { 'pl:ontology': ref(schema), 'pl:name': 'incident', 'pl:workflow': ref(workflow), 'pl:fields': [ref(field)], 'pl:readyEligible': false }),
    node(field, 'Field', { 'pl:nodeType': ref(type), 'pl:name': 'level', 'pl:datatype': datatype, 'pl:required': false }),
    node(status, 'Status', { 'pl:ontology': ref(schema), 'pl:name': 'waiting', 'pl:category': 'backlog', 'pl:archived': false }),
    node(workflow, 'Workflow', { 'pl:ontology': ref(schema), 'pl:name': 'triage', 'pl:initial': 'waiting', 'pl:slots': { reopen: 'waiting' },
      'pl:statuses': [ref(status)], 'pl:transitions': [ref(rule)] }),
    node(rule, 'Transition', { 'pl:workflow': ref(workflow), 'pl:to': 'waiting' }),
  ];
}

test('workspace and project routes follow each published schema by ID even when display names collide', () => {
  const domain = { '@graph': [...overlay('team:a', 'enum'), ...overlay('team:b','string'),
    node('synthetic-record-type', 'NodeType', { 'pl:name': 'not an ontology member' })] };
  const all = compileWorkspace(domain, ui);
  assert.deepEqual(all.configErrors, []);
  assert.equal(all.views.schema.count, 2);
  for (const [id, datatype] of [['team:a', 'enum'], ['team:b', 'string']]) {
    const selected = compileScoped(domain, ui, { viewId: 'schema', currentNode: id }).views.schema;
    assert.equal(selected.count, 1);
    const [catalog] = selected.ontologies;
    assert.equal(catalog.scopeName, 'Support');
    assert.equal(catalog.scopeId, id);
    assert.deepEqual(catalog.unresolved, []);
    assert.deepEqual(catalog.types.map(type => [type.name, type.readyEligible, type.fields[0].datatype, type.fields[0].required]),
      [['incident', false, datatype, false]]);
    assert.equal(catalog.types[0].workflowId, catalog.workflows[0].id);
    assert.equal(catalog.statuses[0].archived, false);
    assert.deepEqual(catalog.workflows[0], { id: id + '/schema/process', name: 'triage', initial: 'waiting',
      slots: { reopen: 'waiting' }, statuses: ['waiting'], transitions: [{ id: id + '/schema/process/triage', from: [], to: 'waiting' }] });
  }
});

test('incomplete references and scope failures retain the published portion and identify missing data', () => {
  const nodes = [...overlay('a', 'enum'), ...overlay('b', 'integer')];
  nodes[0]['pl:error'] = 'Temporarily unavailable';
  nodes[1]['pl:nodeTypes'].push(ref('b/schema/incident'), ref('absent'));
  nodes.splice(nodes.findIndex(n => n['@type'] === 'pl:Field'), 1);
  const domain = { '@graph': nodes, 'pl:freshness': { status: 'stale' } };
  const selected = compileScoped(domain, ui, { viewId: 'schema', currentNode: 'a' }).views.schema;
  assert.equal(selected.freshness.status, 'stale');
  const [catalog] = selected.ontologies;
  assert.equal(catalog.scopeError, 'Temporarily unavailable');
  assert.deepEqual(catalog.types.map(t => [t.name, t.fields]), [['incident', []]]);
  assert.deepEqual(catalog.unresolved.map(r => r.id).sort(), ['a/schema/incident/level', 'absent', 'b/schema/incident']);
});

test('embedded ontologies preserve enum, reference, edge-kind and status declarations', () => {
  const ontology = JSON.parse(readFileSync(new URL('../fixtures/ontology.jsonld', import.meta.url)));
  const domain = { ontology, '@graph': [] };
  const result = compileWorkspace(domain, ui);
  assert.deepEqual(result.configErrors, []);
  assert.equal(result.views.schema.count, 1);
  const [catalog] = result.views.schema.ontologies;
  assert.equal(catalog.scopeId, null);
  assert.equal(catalog.scopeName, 'Workspace');
  const incident = catalog.types.find(t => t.name === 'Incident');
  assert.deepEqual(incident.fields.find(f => f.name === 'severity').values, ['low', 'high', 'critical']);
  assert.deepEqual(incident.fields.find(f => f.name === 'assignee').targetTypes, ['pl:Team']);
  assert.deepEqual(catalog.edgeKinds.map(kind => kind.id), ['pl:scope','pl:related']);
  assert.equal(catalog.statuses.length, 4);
  assert.deepEqual(catalog.unresolved, []);
});

test('a graph without published ontologies keeps an available empty view; invalid sources give a diagnostic', () => {
  const domain = { '@graph': [node('type', 'NodeType', { 'pl:name': 'Unrelated' })] };
  const result = compileWorkspace(domain, ui);
  assert.deepEqual(result.configErrors, []);
  assert.deepEqual(result.views.schema.ontologies, []);
  const bad = compileWorkspace(domain, { '@graph': [{ ...view, 'ui:sourceType': 'pl:Record' }] });
  assert.equal(bad.views.schema.configErrors[0].code, 'invalid_ontology_source');
});
