import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileScoped, compileWorkspace } from '../static/model/compiler.js';

const defaults = JSON.parse(readFileSync(new URL('../ui/default.jsonld', import.meta.url)));
const params = { now: '2026-11-29T12:00:00Z' };
const ref = id => ({ '@id': id });
const uri = name => 'plug://fixture/' + name;

function record(name, type, fields = {}, extra = {}) {
  return {
    '@id': uri(name), '@type': 'pl:' + type, 'pl:fields': fields,
    'pl:title': fields.title, 'pl:labels': fields.labels || [],
    'pl:status': 'open', 'pl:category': 'unstarted', ...extra,
  };
}

function issue(name, labels = [], done = false) {
  return record(name, 'Issue', { title: name, priority: 2, labels }, done ? {
    'pl:status': 'done', 'pl:category': 'completed', 'pl:closedAt': '2026-11-28T17:00:00Z',
  } : {});
}

function edge(from, relation, to, extra = {}) {
  return {
    '@id': [from, relation, to].join('/'), '@type': 'pl:Edge',
    'pl:from': ref(uri(from)), 'pl:to': ref(uri(to)), 'pl:relation': relation, ...extra,
  };
}

function release(name, title, due, kind, visibility = 'portfolio') {
  return record(name, 'Release', {
    display_name: title, target_date: due, release_kind: kind, visibility,
  });
}

const alpha = [
  record('native', 'Milestone', { id: 'alpha-71', title: 'Native delivery', dueAt: '2027-01-01' }),
  issue('native-member'),
  record('header', 'Issue', {
    title: 'Z1 · Seasonal delivery', dueAt: '2026-12-24', labels: ['milestone', 'milestone:Z1'],
  }, { 'pl:kind': 'milestone' }),
  issue('z-done-upper', ['milestone:Z1'], true),
  issue('z-done-lower', ['milestone:z1'], true),
  issue('z-done-child', [], true),
  issue('z-todo', ['milestone:z1']),
  issue('z-blocked', ['milestone:Z1']),
  issue('blocker'),
  issue('alpha-four', ['milestone:M4']),
  record('legacy-bucket', 'Milestone', { title: 'Z1', labels: ['milestone:Z1'] }, {
    'pl:legacy': true, 'pl:derived': true, 'pl:source': 'label_namespace',
  }),
  release('release-a', 'Atlas', '2099-11-30', 'feature'),
  release('release-z', 'Zircon', '2099-06-01', 'patch'),
  release('release-b', 'Birch', '2099-03-01', 'patch', 'team'),
  issue('atlas-member'), issue('zircon-member'), issue('birch-member'),
  record('gate', 'Gate', { title: 'Gate' }),
];
const beta = [issue('beta-four', ['milestone:m4'])];
const projects = ['alpha', 'beta'].map(name => record(name, 'Project', { title: name }));

function scopedNodes(scope, nodes) {
  return nodes.flatMap(node => [
    { ...node, 'pl:scope': ref(uri(scope)) },
    edge(node['@id'].slice(uri('').length), 'scope', scope, { 'pl:properties': { home: true } }),
  ]);
}

const domain = { '@graph': [
  ...projects, ...scopedNodes('alpha', alpha), ...scopedNodes('beta', beta),
  edge('native', 'parent-child', 'native-member'),
  edge('header', 'parent-child', 'z-done-child'), edge('header', 'parent-child', 'z-done-upper'),
  edge('legacy-bucket', 'milestoneMembership', 'z-todo', { 'pl:derived': true, 'pl:source': 'label_namespace' }),
  edge('blocker', 'blocks', 'z-blocked', { 'pl:derived': true }),
  edge('release-a', 'addresses', 'atlas-member'), edge('release-z', 'addresses', 'zircon-member'),
  edge('release-b', 'addresses', 'birch-member'),
] };

const ui = { '@graph': [
  { '@id': 'ui:workspace', '@type': 'ui:Workspace' },
  ...defaults['@graph'].filter(node =>
    ['ui/view/milestones', 'ui/view/project/rollups', 'ui:view/milestone/members'].includes(node['@id'])
    || node['@type'] === 'ui:FieldPresentation'),
  {
    '@id': 'ui/view/releases', '@type': 'ui:View', 'ui:sourceType': ref('pl:Release'),
    'ui:layout': 'ui:rollup', 'ui:filter': { 'ui:field': 'pl:fields.visibility', 'ui:eq': 'portfolio' },
    'ui:rollup': {
      'ui:memberEdges': ['addresses'], 'ui:due': 'pl:fields.target_date',
      'ui:titleField': 'pl:fields.display_name', 'ui:kindField': 'pl:fields.release_kind',
    },
    'ui:sort': ['pl:fields.target_date', 'pl:@id'],
  },
] };

function viewRows(key) {
  const view = compileWorkspace(domain, ui, params).views[key];
  assert.deepEqual(view.configErrors, []);
  return view.rollups;
}

function bucket(label, scope) {
  const rows = viewRows('milestones').filter(row => row.labelKey === label && row.scopeNode === uri(scope));
  assert.equal(rows.length, 1, label + ' in ' + scope);
  return rows[0];
}

test('native milestone resources survive, but a derived legacy bucket is not another header', () => {
  const rows = viewRows('milestones');
  const native = rows.find(row => row.header === uri('native'));
  assert.ok(native);
  assert.equal(native.title, 'Native delivery');
  assert.equal(native.kind, 'milestone');
  assert.equal(native.due, '2027-01-01');
  assert.equal(native.legacyKey, 'parent:alpha-71');
  assert.deepEqual(native.children, [uri('native-member')]);
  assert.equal(rows.some(row => row.header === uri('legacy-bucket')), false);
  assert.equal(rows.length, 4);
});

test('case variants merge with unique header children and preserve lifecycle and blocker counts', () => {
  const row = bucket('z1', 'alpha');
  assert.equal(row.header, uri('header'));
  assert.equal(row.legacyKey, 'label:z1');
  assert.equal(row.title, 'Z1 · Seasonal delivery');
  assert.equal(row.due, '2026-12-24');
  const members = ['z-done-upper', 'z-done-lower', 'z-done-child', 'z-todo', 'z-blocked'].map(uri);
  assert.deepEqual([...row.children].sort(), members.sort());
  assert.equal(row.total, 5);
  assert.deepEqual([row.done, row.todo, row.blocked], [3, 1, 1]);
  assert.equal(row.progress, 3 / 5);
  assert.equal(row.closed14, 3);
  assert.equal(row.pace, 1);
  assert.deepEqual(row.externalBlockers.map(({ id, count }) => [id, count]), [[uri('blocker'), 1]]);
});

test('headerless milestones share a canonical label inside a scope and have distinct bookmarks across scopes', () => {
  const a = bucket('m4', 'alpha'), b = bucket('m4', 'beta');
  for (const [row, name] of [[a, 'alpha-four'], [b, 'beta-four']]) {
    assert.equal(row.header, null);
    assert.equal(row.legacyKey, 'label:m4');
    assert.deepEqual(row.children, [uri(name)]);
    assert.ok(row.rollupId);
  }
  assert.notEqual(a.rollupId, b.rollupId);
});

test('custom releases honor their filter, membership relation, title, kind, date, and sort', () => {
  const rows = viewRows('releases');
  assert.deepEqual(rows.map(r => [r.header, r.title, r.kind, r.due, r.children]), [
    [uri('release-z'), 'Zircon', 'patch', '2099-06-01', [uri('zircon-member')]],
    [uri('release-a'), 'Atlas', 'feature', '2099-11-30', [uri('atlas-member')]],
  ]);
});

test('a descending date declaration reverses release order', () => {
  const changed = structuredClone(ui);
  const releases = changed['@graph'].find(node => node['@id'] === 'ui/view/releases');
  releases['ui:sort'] = [{ 'ui:field': 'pl:fields.target_date', 'ui:direction': 'desc' }];
  const view = compileWorkspace(domain, changed, params).views.releases;
  assert.deepEqual(view.configErrors, []);
  assert.deepEqual(view.rollups.map(row => row.title), ['Atlas', 'Zircon']);
});

test('a rollup selected from the project overview resolves its original members from a cold bookmark', () => {
  const scoped = compileScoped(domain, ui, { viewId: 'ui/view/project/rollups', currentNode: uri('beta'), params });
  assert.deepEqual(scoped.configErrors, []);
  const rows = scoped.viewModels[0].rollups;
  assert.equal(rows.length, 1);
  const result = compileScoped(structuredClone(domain), structuredClone(ui), { rollupId: rows[0].rollupId, params });
  assert.deepEqual(result.configErrors, []);
  assert.deepEqual(result.rollupDetail.rows.map(member => member.id), [uri('beta-four')]);
  assert.equal(result.rollupDetail.scopeNode, uri('beta'));
});

test('a scoped rollup bookmark preserves membership boundaries when a header links to another scope', () => {
  const linked = structuredClone(domain);
  linked['@graph'].push(edge('native', 'parent-child', 'beta-four'));
  const workspace = compileWorkspace(linked, ui, params);
  const native = workspace.views.milestones.rollups.find(row => row.header === uri('native'));
  assert.deepEqual([...native.children].sort(), [uri('beta-four'), uri('native-member')]);

  const project = compileScoped(linked, ui, { viewId: 'ui/view/milestones', currentNode: uri('alpha'), params });
  assert.deepEqual(project.configErrors, []);
  const scoped = project.views.milestones.rollups.find(row => row.header === uri('native'));
  assert.deepEqual(scoped.children, [uri('native-member')]);
  const detail = compileScoped(structuredClone(linked), structuredClone(ui), { rollupId: scoped.rollupId, params });
  assert.deepEqual(detail.configErrors, []);
  assert.deepEqual(detail.rollupDetail.rows.map(row => row.id), [uri('native-member')]);
  assert.equal(detail.rollupDetail.total, 1);
  const conflict = compileScoped(linked, ui, { rollupId: scoped.rollupId, currentNode: uri('beta'), params });
  assert.ok(conflict.configErrors.some(error => error.code === 'unknown_rollup'));
  assert.ok(!conflict.rollupDetail);
});

test('every rollup bookmark opens the same summary and member rows after parsing a fresh graph', () => {
  for (const row of [...viewRows('milestones'), ...viewRows('releases')]) {
    assert.ok(typeof row.rollupId === 'string' && row.rollupId.length > 0);
    const result = compileScoped(structuredClone(domain), structuredClone(ui), { rollupId: row.rollupId, params });
    assert.deepEqual(result.configErrors, []);
    const detail = result.rollupDetail;
    assert.ok(detail);
    for (const key of ['rollupId', 'title', 'header', 'scopeNode', 'due', 'done', 'blocked', 'todo',
      'total', 'progress', 'closed14', 'pace', 'externalBlockers', 'active', 'closed']) {
      assert.deepEqual(detail[key], row[key], key + ' for ' + row.rollupId);
    }
    assert.deepEqual(detail.rows.map(member => member.id).sort(), [...row.children].sort());
    assert.deepEqual(detail.groups.flatMap(group => group.rows.map(member => member.id)).sort(), [...row.children].sort());
    for (const group of detail.groups) {
      assert.equal(group.count, group.rows.length);
      assert.ok(group.label);
      for (const member of group.rows) {
        assert.equal(member.node['@id'], member.id);
        assert.equal(member.lifecycle.lifecycle, group.key);
        assert.equal(member.cells.find(cell => cell.widget === 'identity')?.raw, member.id);
      }
    }
  }
});

test('a missing rollup bookmark explains the error', () => {
  const result = compileScoped(domain, ui, { rollupId: 'rollup:missing', params });
  assert.ok(result.configErrors.some(error => error.code === 'unknown_rollup'));
});
