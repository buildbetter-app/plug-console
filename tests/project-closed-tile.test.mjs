import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compileScoped } from '../static/model/compiler.js';

const pageId = 'ui:page/project';
const tileId = 'ui/view/project/closed';
const changesId = 'ui:view/changes';
const defaults = JSON.parse(readFileSync(new URL('../ui/default.jsonld', import.meta.url), 'utf8'));
const declaration = id => defaults['@graph'].find(node => node['@id'] === id);
const ui = {
  ...defaults,
  '@graph': [
    { '@id': 'ui:workspace', '@type': 'ui:Workspace' },
    { ...declaration(pageId), 'ui:views': [{ '@id': tileId }] },
    declaration(tileId), declaration(changesId), declaration('ui:param/changesKind'),
  ],
};
const now = '2026-12-01T12:00:00Z';
const id = name => 'plug:///' + name;
const ref = name => ({ '@id': id(name) });
const project = name => ({
  ...ref(name), '@type': 'pl:Project', 'pl:typeKey': 'project', 'pl:scopeKey': 'project/' + name,
  'pl:fields': { title: name },
});
const edge = (source, target, relation, membership) => ({
  '@id': `urn:fixture:edge:${source}:${target}:${relation}`,
  '@type': 'pl:Edge', 'pl:from': ref(source), 'pl:to': ref(target),
  'pl:relation': relation, 'pl:kind': membership ? 'belongs_to' : relation,
  'pl:source': membership ? 'history.query' : 'console.feed', 'pl:derived': true,
  'pl:membership': membership,
});
const change = (name, target, scopes, time, kind = 'closed') => {
  const key = 'change/' + name;
  return [{
    ...ref(key), '@type': 'pl:Change', 'pl:target': ref(target),
    'pl:scope': ref(scopes[0]), 'pl:scopeNode': ref(scopes[0]), 'pl:scopeNodes': scopes.map(ref),
    'pl:time': time, 'pl:kind': kind, 'pl:actor': 'Fixture author', 'pl:summary': 'Fixture change',
  }, ...scopes.map(scope => edge(key, scope, 'scope', false))];
};
const domain = {
  'pl:scopeMode': 'typed',
  '@graph': [
    project('delivery'), project('platform'), project('empty'),
    {
      ...ref('incident'), '@type': 'pl:Issue', 'pl:typeKey': 'issue', 'pl:status': 'closed',
      'pl:scopedFacts': { [id('delivery')]: { blockedBy: [], blockedHidden: 0 } },
    },
    edge('incident', 'delivery', 'in_project', true),
    ...change('delivery-only', 'incident', ['delivery'], '2026-11-29T12:00:00Z'),
    ...change('shared', 'removed-record', ['delivery', 'platform'], '2026-11-28T12:00:00Z'),
    ...change('platform-only', 'incident', ['platform'], '2026-11-30T12:00:00Z'),
    ...change('boundary', 'old-task', ['delivery'], '2026-11-17T12:00:00Z'),
    ...change('too-old', 'older-task', ['delivery'], '2026-11-17T11:59:59Z'),
    ...change('comment', 'incident', ['delivery'], '2026-11-30T12:00:00Z', 'comment'),
    ...change('unavailable', 'private-task', ['unavailable'], '2026-11-30T12:00:00Z'),
    edge('change/delivery-only', 'delivery', 'selected-closure', false),
  ],
};
const cases = [
  ['delivery', ['delivery-only', 'shared', 'boundary']],
  ['platform', ['platform-only', 'shared']],
  ['empty', []],
];
const ids = names => names.map(name => id('change/' + name));

test('scoped Changes shows the attributed closures within the tile window', () => {
  for (const [scope, expected] of cases) {
    const changes = compileScoped(domain, ui, {
      viewId: changesId, currentNode: id(scope), params: { now, changesKind: 'closed' },
    });
    assert.deepEqual(changes.configErrors, []);
    assert.deepEqual(changes.viewModels[0].events.map(event => event.id), ids(expected));
  }
});

test('the typed project overview counts the same scoped closure events as Changes', () => {
  for (const [scope, expected] of cases) {
    const overview = compileScoped(domain, ui, {
      pageId, currentNode: id(scope), params: { now, changesKind: 'comment' },
    });
    assert.deepEqual(overview.configErrors, []);
    const tile = overview.nodePages[pageId].views.find(view => view['@id'] === tileId);
    assert.equal(tile.count, expected.length, scope);
    assert.deepEqual(tile.rows.map(row => row.id), ids(expected));
    assert.equal(tile.opens, 'changes');
    assert.deepEqual(tile.opensPrefs, { changesKind: 'closed' });
  }
});

test('a change list with an explicit relation keeps its declared edge selector', () => {
  const customUi = {
    ...ui,
    '@graph': ui['@graph'].map(node => node['@id'] === tileId
      ? { ...node, 'ui:scopeEdges': 'selected-closure' }
      : node),
  };
  const result = compileScoped(domain, customUi, { viewId: tileId, currentNode: id('delivery'), params: { now } });
  assert.deepEqual(result.configErrors, []);
  assert.deepEqual(result.viewModels[0].rows.map(row => row.id), ids(['delivery-only']));
});
