import assert from 'node:assert/strict';
import test from 'node:test';
import { compileScoped, compileWorkspace, graphIndex, scopeMemberships } from '../static/model/compiler.js';
import fixture from './round7-navigation-fixture.cjs';

const { graph, id, ui } = fixture;
const issuePage = (name, scope) => compileScoped(graph, ui, { pageId: 'ui:page/issue',
  currentNode: id(name), accessScope: scope && id(scope) }).nodePages['ui:page/issue'];
const refs = (page, relation) => page.resolvedRelations.find(panel => panel.id === 'ui:relation/' + relation).rows.map(row => row.id).sort();
const parentRef = page => page.fields.find(cell => cell.field === 'pl:parent').raw;
const scopedView = (viewId, name) => compileScoped(graph, ui, { viewId, currentNode: id(name) }).viewModels[0];

test('workspace and scoped issue models carry proved cross-project references and hide unreadable endpoints', () => {
  for (const at of [undefined, 'alpha']) {
    const page = issuePage('subject', at);
    assert.deepEqual(refs(page, 'related'), ['incoming', 'peer', 'shared'].map(id));
    assert.deepEqual(refs(page, 'waiting-on'), [id('blocker')]);
    assert.equal(parentRef(page)?.['@id'], id('parent'));
  }
  assert.deepEqual(refs(issuePage('parent', 'beta'), 'sub-issues'), [id('subject')]);
  assert.deepEqual(refs(issuePage('blocker', 'beta'), 'holding-up'), ['shared', 'subject'].map(id));
  assert.deepEqual(refs(issuePage('incoming', 'beta'), 'related'), [id('subject')]);
  assert.equal(parentRef(issuePage('orphan', 'alpha')), undefined);
  assert.equal(parentRef(issuePage('orphan')), undefined);
  const withBlockers = structuredClone(ui);
  withBlockers['@graph'].find(node => node['@id'] === 'ui:page/issue')['ui:fields'].push('pl:blockedBy');
  const page = compileScoped(graph, withBlockers, { pageId: 'ui:page/issue',
    currentNode: id('subject'), accessScope: id('alpha') }).nodePages['ui:page/issue'];
  assert.deepEqual(page.fields.find(cell => cell.field === 'pl:blockedBy').raw, [{ '@id': id('blocker') }]);
});

test('shared records preserve each admitting scope without inventing cross-project membership', () => {
  assert.deepEqual(refs(issuePage('shared', 'alpha'), 'waiting-on'), [id('blocker')]);
  assert.deepEqual(refs(issuePage('shared', 'gamma'), 'waiting-on'), []);
  assert.deepEqual(refs(issuePage('blocker', 'gamma'), 'holding-up'), [id('subject')]);
  const index = graphIndex(graph);
  assert.deepEqual(scopeMemberships(index.byId.get(id('blocker')), index).map(edge => edge.target), ['beta', 'gamma'].map(id));
  const alpha = scopedView('all-issues', 'alpha');
  assert.deepEqual(alpha.rows.map(row => row.id).sort(), ['orphan', 'shared', 'subject'].map(id));
  const deniedPage = issuePage('subject', 'beta');
  assert.equal(deniedPage, undefined);
  assert.equal(issuePage('missing-facts', 'beta'), undefined);
  assert.equal(issuePage('unverified'), undefined);
});

test('bottlenecks and milestone detail show admitted outside work with scoped membership intact', () => {
  const workspace = compileWorkspace(graph, ui);
  const groups = [workspace.views['blocked-bottleneck'], scopedView('blocked-bottleneck', 'alpha')];
  for (const view of groups) {
    assert.deepEqual(view.groups.filter(group => group.node).map(group => group.key), [id('blocker')]);
    const group = view.groups.find(group => group.key === id('blocker'));
    assert.deepEqual(group.rows.map(row => row.id).sort(), ['shared', 'subject'].map(id));
  }
  for (const view of [workspace.views.milestones, scopedView('ui/view/project/rollups', 'alpha')]) {
    const rollup = view.rollups.find(row => row.labelKey === 'm7');
    const detail = compileScoped(graph, ui, { rollupId: rollup.rollupId }).rollupDetail;
    assert.deepEqual(detail.children, [id('subject')]);
    assert.deepEqual(detail.externalBlockers.map(row => [row.id, row.count]), [[id('blocker'), 1]]);
  }
});
