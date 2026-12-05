const { readFileSync } = require('node:fs');
const path = require('node:path');

const id = name => 'plug:///' + name;
const ref = name => ({ '@id': id(name) });
const key = name => 'project/' + name;
const time = '2026-12-01T12:34:00Z';
const plug = { status: 'live', scopeMode: 'typed', version: 1, bootId: 'fixture-boot',
  incarnation: 'fixture-incarnation', contractGeneration: 7, revision: 42, assetBuild: 'fixture-build',
  lastOkAt: time, lastCheckAt: time };
const ontology = scope => 'urn:plug-console:typed:ontology:' + encodeURIComponent(id(scope));
const projects = ['alpha', 'beta', 'gamma'];
const node = (name, title, scopes, { labels = [], byScope = {}, owner, ...extra } = {}) => {
  const fields = { id: name, title, labels, priority: 2, kind: 'task', ...(owner && { owner }) };
  return {
    ...ref(name), '@type': 'pl:Issue', 'pl:typeKey': 'issue', 'pl:recordId': name, 'pl:title': title,
    'pl:labels': labels, 'pl:owner': owner, 'pl:status': 'open', 'pl:category': 'unstarted', 'pl:fields': fields,
    'pl:lastActivity': time, 'pl:createdAt': time,
    ...(scopes.length === 1 && { 'pl:scope': ref(scopes[0]), 'pl:ontology': { '@id': ontology(scopes[0]) } }),
    'pl:scopes': scopes.map(ref),
    'pl:scopedFacts': Object.fromEntries(scopes.map(scope => [id(scope), {
      ontology: { '@id': ontology(scope) }, blockedBy: [], blockedHidden: 0, parentExists: false,
      readCommand: ['plug', '--scope', key(scope), '--json', 'get', name], ...byScope[scope],
    }])),
    ...extra,
  };
};
const scope = name => ({
  ...ref(name), '@type': 'pl:Project', 'pl:typeKey': 'project', 'pl:title': name,
  'pl:scopeKey': key(name), 'pl:ontology': { '@id': ontology(name) },
  'pl:fields': { id: name, name, title: name, scopeKey: key(name) },
});
const edge = (from, to, relation, kind, source, derived = false, membership = false) => ({
  '@id': 'urn:fixture:edge:' + [from, relation, to, source].join('/'), '@type': 'pl:Edge',
  'pl:from': ref(from), 'pl:to': ref(to), 'pl:relation': relation, 'pl:kind': kind,
  'pl:source': source, 'pl:derived': derived, 'pl:membership': membership, 'pl:properties': {},
});
const member = (from, to) => edge(from, to, 'in_project', 'belongs_to', 'history.query', true, true);
const link = (from, to, kind = 'related', relation = 'urn:plug-console:typed:link-kind:' + kind) =>
  edge(from, to, relation, kind, 'history.query.link');
const block = (from, to) => edge(from, to, 'blocks', 'blocks', 'bead.blocked', true);
const parent = (from, to) => edge(from, to, 'parent-child', 'parent-child', 'history.query.parent');
const records = [
  node('subject', 'Alpha subject', ['alpha'], { labels: ['milestone:M7'], owner: id('peer'),
    byScope: { alpha: { parent: ref('parent'), parentExists: true,
      blockedBy: ['blocker', 'denied', 'unverified', 'field-only'].map(ref), blockedHidden: 1 } } }),
  node('shared', 'Shared observer', ['alpha', 'gamma'], { byScope: {
    alpha: { blockedBy: [ref('blocker')] }, gamma: { blockedHidden: 1 },
  } }),
  node('peer', 'Beta related', ['beta']),
  node('incoming', 'Beta incoming', ['beta']),
  node('blocker', 'Beta blocker', ['beta', 'gamma']),
  node('parent', 'Beta parent', ['beta']),
  node('field-only', 'Beta without an edge', ['beta']),
  node('orphan', 'Alpha with withheld parent', ['alpha'], {
    'pl:parent': ref('field-only'), byScope: { alpha: { parent: ref('field-only'), parentExists: true } },
  }),
  node('unverified', 'Unreadable control', ['omitted']),
  node('missing-facts', 'Missing facts control', ['beta'], { 'pl:scopedFacts': null }),
];
const unreadable = new Set([id('unverified'), id('missing-facts')]);
const edges = [
  ...records.flatMap(n => n['pl:scopes'].map(s =>
    member(n['@id'].slice(id('').length), s['@id'].slice(id('').length)))),
  link('subject', 'peer'), link('incoming', 'subject'), link('shared', 'blocker'), link('subject', 'shared'),
  link('subject', 'denied'), link('unverified', 'subject'), link('subject', 'missing-facts'),
  edge('field-only', 'subject', 'related', 'related', 'fixture.unproved'),
  // A link with the spelling of a membership relation still carries no membership.
  link('peer', 'alpha', 'belongs_to', 'in_project'),
  parent('parent', 'subject'), parent('unverified', 'orphan'), parent('denied', 'orphan'),
  block('blocker', 'subject'), block('blocker', 'shared'), block('unverified', 'subject'), block('denied', 'subject'),
];
const graph = {
  '@context': { pl: 'https://plug.dev/ontology#' }, '@id': 'urn:plug-console:typed:graph', '@type': 'pl:DomainGraph',
  'pl:scopeMode': 'typed', 'pl:contractGeneration': plug.contractGeneration, 'pl:generatedAt': time,
  'pl:version': plug.version, 'pl:incarnation': plug.incarnation, 'pl:revision': plug.revision, 'pl:freshness': plug,
  '@graph': [...projects.map(scope), ...projects.map(name => ({
    '@id': ontology(name), '@type': 'pl:Ontology', 'pl:scope': ref(name),
    'pl:scopeTypes': { project: { node_type: 'project' } },
    'pl:nodeTypes': ['issue', 'gate', 'milestone'].map(type => ({
      'pl:name': type, 'pl:fields': { dueAt: { type: 'string' } },
    })),
    'pl:scopeRelations': { in_project: { edge_kind: 'belongs_to', directed: true,
      source_types: ['issue'], target_scope_types: ['project'] } },
  })), ...records, ...edges],
};
const items = records.filter(n => !unreadable.has(n['@id'])).flatMap(n => {
  const { id, title, labels, owner } = n['pl:fields'];
  return n['pl:scopes'].map(s => {
    const project = key(s['@id'].split('/').at(-1)), facts = n['pl:scopedFacts'][s['@id']];
    return { id, title, labels, owner, project, type: 'issue', kind: 'task', status: 'open', cls: 'todo',
      category: 'unstarted', priority: 2, revision: 7, parent: facts.parent?.['@id'].split('/').at(-1),
      blockedBy: [], blockedHidden: facts.blockedHidden, links: [], createdAt: time, lastActivity: time };
  });
});
const snapshot = { version: plug.version, generatedAt: time, plug, items, feed: [], projects: projects.map(name => ({
  name: key(name), displayName: name, count: items.filter(item => item.project === key(name)).length,
})) };
const ui = JSON.parse(readFileSync(path.join(__dirname, '../ui/default.jsonld'), 'utf8'));
module.exports = { graph, id, key, plug, snapshot, ui };
