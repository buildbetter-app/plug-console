import assert from 'node:assert/strict';
import { buildViewModel, deriveLifecycle, groupNodes } from '../static/model/compiler.js';

const blocker = { '@id': 'pl:i/blocker', '@type': 'pl:Issue', 'pl:title': 'Blocker', 'pl:status': 'open', 'pl:fields': { title: 'Blocker' } };
const blocked = { '@id': 'pl:i/blocked', '@type': 'pl:Issue', 'pl:title': 'Blocked', 'pl:status': 'open', 'pl:fields': { title: 'Blocked' } };
const related = { '@id': 'pl:i/related', '@type': 'pl:Issue', 'pl:title': 'Related', 'pl:status': 'open', 'pl:fields': { title: 'Related' } };
const incoming = { '@id': 'pl:i/incoming', '@type': 'pl:Issue', 'pl:title': 'Incoming', 'pl:status': 'open', 'pl:fields': { title: 'Incoming' } };
const domain = { '@graph': [blocker, blocked, related, incoming,
  { '@id': 'pl:e/block', '@type': 'pl:Edge', 'pl:from': { '@id': blocker['@id'] }, 'pl:to': { '@id': blocked['@id'] }, 'pl:relation': 'blocks', 'pl:derived': true },
  { '@id': 'pl:e/related', '@type': 'pl:Edge', 'pl:from': { '@id': blocked['@id'] }, 'pl:to': { '@id': related['@id'] }, 'pl:relation': 'related' },
  { '@id': 'pl:e/incoming', '@type': 'pl:Edge', 'pl:from': { '@id': incoming['@id'] }, 'pl:to': { '@id': blocked['@id'] }, 'pl:relation': 'related' },
  { '@id': 'pl:ontology', '@type': 'pl:Ontology', 'pl:nodeTypes': [{ '@id': 'pl:type/Issue' }], 'pl:statuses': [{ '@id': 'pl:status/open' }] },
  { '@id': 'pl:type/Issue', '@type': 'pl:NodeType', 'pl:name': 'Issue', 'pl:fields': [{ '@id': 'pl:field/title' }] },
  { '@id': 'pl:field/title', '@type': 'pl:Field', 'pl:name': 'title' },
  { '@id': 'pl:status/open', '@type': 'pl:Status', 'pl:name': 'open', 'pl:category': 'started' },
] };
const index = (await import('../static/model/compiler.js')).graphIndex(domain);
const blockerGroups = groupNodes([blocked], 'pl:edges.effectiveBlocker', { index, domain });
assert.equal(blockerGroups[0].key, blocker['@id']);
assert.equal(blockerGroups[0].label, 'Blocker');
const statusGroups = groupNodes([blocked, related], { '@id': 'ui:parameter/groupBy' }, { index, domain, params: { groupBy: 'status' } });
assert.equal(statusGroups.length, 2);
assert.deepEqual(statusGroups.map(group => group.key), ['blocked', 'working']);
const scope = { '@id': 'pl:project/ops', '@type': 'pl:Project', 'pl:title': 'ops' };
const change = { '@id': 'pl:change/1', '@type': 'pl:Change', 'pl:time': '2026-11-29T00:00:00Z', 'pl:scope': { '@id': scope['@id'] } };
const changeScope = { '@id': 'pl:e/change-scope', '@type': 'pl:Edge',
  'pl:from': { '@id': change['@id'] }, 'pl:to': { '@id': scope['@id'] }, 'pl:relation': 'scope' };
const scopedDomain = { '@graph': [scope, change, changeScope] };
const scopedIndex = (await import('../static/model/compiler.js')).graphIndex(scopedDomain);
assert.deepEqual(scopedIndex.outgoing.get(change['@id']).map(edge => edge.target), [scope['@id']]);
const feedView = {
  '@id': 'ui:view/project/recent', '@type': 'ui:View', 'ui:sourceType': { '@id': 'pl:Change' },
  'ui:scope': 'ui:currentNode', 'ui:layout': 'ui:feed',
  'ui:filter': { 'ui:field': 'pl:time', 'ui:withinDays': 14 },
};
const feedModel = buildViewModel(feedView, scopedDomain, { currentNode: scope, index: scopedIndex, now: '2026-11-29T12:00:00Z' });
assert.equal(feedModel.events.length, 1);
const marked = { '@id': 'pl:i/marked', '@type': 'pl:Issue', 'pl:title': 'Marked blocked', 'pl:status': 'blocked', 'pl:markedBlocked': true, 'pl:fields': { title: 'Marked blocked' } };
const markedDomain = { '@graph': [marked] };
const markedIndex = (await import('../static/model/compiler.js')).graphIndex(markedDomain);
const bottleneckModel = buildViewModel({ '@id': 'ui:view/blocked', '@type': 'ui:View', 'ui:sourceType': { '@id': 'pl:Issue' }, 'ui:layout': 'ui:bottleneck' }, markedDomain, { index: markedIndex });
assert.equal(bottleneckModel.groups[0].key, 'marked-blocked');
assert.equal(bottleneckModel.groups[0].rows[0].id, marked['@id']);
const scopedIssue = { ...blocked, '@id': 'pl:i/scoped', 'pl:scope': { '@id': scope['@id'] } };
const scopedIssueDomain = { '@graph': [scope, scopedIssue, { '@id': 'pl:e/scoped', '@type': 'pl:Edge', 'pl:from': { '@id': scopedIssue['@id'] }, 'pl:to': { '@id': scope['@id'] }, 'pl:relation': 'scope' }] };
const scopedView = buildViewModel({ '@id': 'ui:view/scoped', '@type': 'ui:View', 'ui:sourceType': { '@id': 'pl:Issue' }, 'ui:scope': 'ui:workspace' }, scopedIssueDomain, { scopeNode: scope });
assert.deepEqual(scopedView.rows.map(row => row.id), [scopedIssue['@id']]);
const page = { '@id': 'ui:page/issue', '@type': 'ui:NodePage', 'ui:sourceType': { '@id': 'pl:Issue' }, 'ui:layout': 'ui:detail', 'ui:scope': 'ui:currentNode', 'ui:relations': [
  { '@id': 'ui:r/both', 'ui:edge': 'pl:edges.related', 'ui:direction': 'both' },
] };
const model = buildViewModel(page, domain, { currentNode: blocked });
assert.deepEqual(model.relations[0].rows.map(row => row.id).sort(), [incoming['@id'], related['@id']].sort());
assert.equal(deriveLifecycle(blocker, domain, index).category, 'started');

const overlapping = buildViewModel({
  '@id': 'ui:view/overlap', '@type': 'ui:View', 'ui:sourceType': 'pl:Issue',
  'ui:layout': 'ui:list', 'ui:reason': 'parent', 'ui:sections': [
    { '@id': 'ui:section/none', 'ui:filter': { 'ui:field': 'pl:@id', 'ui:eq': blocked['@id'] }, 'ui:reason': 'none' },
    { '@id': 'ui:section/blockers', 'ui:filter': { 'ui:field': 'pl:@id', 'ui:eq': blocked['@id'] }, 'ui:reason': 'blockers' },
  ],
}, domain, { index });
assert.deepEqual(overlapping.sections.map(section => section.rows[0].reason), ['none', 'blockers']);
assert.equal(overlapping.rows[0].reason, 'parent');
const reversed = buildViewModel({
  '@id': 'ui:view/reversed', '@type': 'ui:View', 'ui:sourceType': 'pl:Issue', 'ui:layout': 'ui:list',
  'ui:reason': 'parent', 'ui:sections': [
    { '@id': 'ui:section/blockers', 'ui:filter': { 'ui:field': 'pl:@id', 'ui:eq': blocked['@id'] }, 'ui:reason': 'blockers' },
    { '@id': 'ui:section/none', 'ui:filter': { 'ui:field': 'pl:@id', 'ui:eq': blocked['@id'] }, 'ui:reason': 'none' },
  ],
}, domain, { index });
assert.deepEqual(reversed.sections.map(section => section.rows[0].reason), ['blockers', 'none']);
console.log('compiler logic PASS');
