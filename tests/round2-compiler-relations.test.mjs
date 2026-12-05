import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileScoped, compileWorkspace, graphIndex, scopeMemberships } from '../static/model/compiler.js';

const ui = JSON.parse(readFileSync(new URL('../ui/default.jsonld', import.meta.url), 'utf8'));
const scope = 'plug:///alpha', member = 'plug:///member', peer = 'plug:///peer';
const page = 'ui:page/issue';
const record = (id, title, extra = {}) => ({
  id, title, type: 'issue', kind: 'task', priority: 2, project: 'project/alpha', labels: [],
  status: 'in_progress', category: 'started', cls: 'working', blockedBy: [], ...extra,
});
function graph(relation, items) {
  const ontology = {
    types: { issue: { fields: { dueAt: { type: 'string' } } }, gate: {}, project: {} },
    statuses: { in_progress: { category: 'started' } },
    edge_kinds: { belongs_to: {}, related: {} },
    scope_types: { project: { node_type: 'project' } },
    scope_relations: { [relation]: { edge_kind: 'belongs_to', directed: true,
      source_types: ['issue'], target_scope_types: ['project'] } },
  };
  const snapshot = {
    projects: [{ name: 'project/alpha', displayName: 'Alpha', ontology, count: items.length }],
    items, feed: [], plug: { status: 'live', scopeMode: 'typed' },
  };
  return JSON.parse(execFileSync('python3', ['-IB', '-c', [
    'import json, runpy, sys',
    'def offline(event, args):',
    '    if event.startswith("socket."): raise RuntimeError("offline fixture")',
    'sys.addaudithook(offline)',
    'project = runpy.run_path(sys.argv[1])["typed_domain_graph"]',
    'json.dump(project(json.load(sys.stdin)), sys.stdout)',
  ].join('\n'), fileURLToPath(new URL('../graph.py', import.meta.url))], { input: JSON.stringify(snapshot) }));
}

function assertScopeMembership(domain, relation) {
  const index = graphIndex(domain);
  assert.deepEqual(scopeMemberships(index.byId.get(member), index).map(edge => [edge.target, edge.relation, edge.kind]),
    [[scope, relation, 'belongs_to']]);
  const view = { '@id': 'ui:view/members', '@type': 'ui:View', 'ui:sourceType': 'pl:Issue', 'ui:scope': 'ui:currentNode' };
  const customUi = { '@graph': [{ '@id': 'ui:workspace', '@type': 'ui:Workspace' }, view] };
  const result = compileScoped(domain, customUi, { viewId: view['@id'], currentNode: scope });
  assert.ok(result.viewModels[0].rows.some(row => row.id === member));
}

test('graph#1: a query membership named milestone-membership adds no stock rollup members', () => {
  const relation = 'milestone-membership';
  const domain = graph(relation, [record('member', 'M1 member', { labels: ['milestone:M1'] })]);
  assertScopeMembership(domain, relation);
  const result = compileWorkspace(domain, ui);
  assert.deepEqual(result.views.milestones.configErrors, []);
  assert.deepEqual(result.views.milestones.rollups.map(rollup => [rollup.kind, rollup.children]),
    [['milestone', [member]]], 'query membership must not produce an epic containing its project');
});

test('graph#1: stock Related shows asserted links and leaves query membership to scope panels', () => {
  const relation = 'related';
  const domain = graph(relation, [
    record('member', 'M1 member', { links: [{ from: 'member', to: 'peer', kind: 'related', targetKind: 'local' }] }),
    record('peer', 'Related peer'),
  ]);
  assertScopeMembership(domain, relation);
  const withScopePanel = structuredClone(ui);
  const spec = withScopePanel['@graph'].find(node => node['@id'] === page);
  spec['ui:relations'].push({ 'ui:edge': 'scope', 'ui:direction': 'out' }, { 'ui:edge': 'related', 'ui:direction': 'out' });
  const result = compileScoped(domain, withScopePanel, { pageId: page, currentNode: member, accessScope: scope });
  const panels = result.nodePageModels[0].resolvedRelations;
  const ids = panel => panel.rows.map(row => row.id);
  assert.deepEqual(ids(panels.find(panel => panel.relation === 'scope')), [scope]);
  assert.deepEqual(ids(panels.find(panel => panel.id === 'related')), [scope, peer], 'the explicit relation query still sees the membership');
  assert.deepEqual(ids(panels.find(panel => panel.id === 'ui:relation/related')), [peer],
    'the stock Related panel must not show query membership as an asserted link');
});
