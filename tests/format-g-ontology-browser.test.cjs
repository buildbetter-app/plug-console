const assert = require('node:assert/strict');
const test = require('node:test');
const { fixture, publication } = require('./receipt-browser-fixture.cjs');

function board(version) {
  const pair = publication(version);
  pair.snap.plug.serverVersion = '0.1.0+edition-G.profile-G';
  return pair;
}

function catalog(target) {
  return {
    format: 'plug.ontology/2',
    types: {
      memo: { name: target.kind === 'base' ? 'Memo' : 'Team memo', workflow: 'review',
        fields: { source: { type: 'string', write: 'create_only' } } },
      team: { name: 'Team', workflow: 'review' },
    },
    workflows: { review: { statuses: ['open', 'done'], initial: 'open', actions: {
      publish: { from: ['open'], targets: ['done'], default: 'done', guards: ['approved'],
        effects: [{ op: 'emit_event', when: 'changed', event: 'published' }] },
    } } },
    statuses: { open: { name: 'Draft' }, done: { name: 'Published' } },
    edge_kinds: {
      member: { source_types: ['memo'], target_types: ['team'], target_arms: ['local'], on_delete: 'restrict' },
      parent: { source_types: ['memo'], target_types: ['memo'], target_arms: ['local', 'external', 'provider'],
        hierarchy: 'dag', acyclic: 'ancestry', satisfaction: 'approved', on_delete: 'detach' },
    },
    scope_types: { team_scope: { node_type: 'team', active: { status_in: ['open'] } } },
    scope_relations: { in_team: { edge_kind: 'member', directed: true, source_types: ['memo'],
      target_scope_types: ['team_scope'], membership: { active: { min: 1, max: 1 }, overlay: { mode: 'selected' } } } },
  };
}

test('Format-G graph follows management targets, history navigation and typed declarations', async t => {
  const first = board(1);
  const tab = await fixture(t, first);
  const page = tab.page, read = [];
  let mismatch = false;
  await page.route('**/api/ontology*', route => {
    assert.equal(route.request().method(), 'GET');
    const params = new URL(route.request().url()).searchParams;
    const target = params.size ? { kind: 'scope', scope: Object.fromEntries(params) } : { kind: 'base' };
    read.push(target);
    const { bootId, incarnation, contractGeneration } = first.snap.plug;
    return route.fulfill({ json: { bootId, incarnation, contractGeneration, revision: 3,
      target: mismatch ? { kind: 'base' } : target, catalog: catalog(target) } });
  });
  await page.getByRole('link', { name: 'Ontology', exact: true }).click();
  const inspector = page.getByRole('region', { name: 'Selected node type' });
  await inspector.getByRole('heading', { name: 'Memo' }).waitFor();
  assert.deepEqual(read, [{ kind: 'base' }]);
  assert.equal(await page.locator('#sidebar .sidebar-scroll, #onto-scope').count(), 0);
  await page.getByRole('button', { name: 'parent, Memo → Memo, External reference, Provider reference' }).click();
  const rules = page.locator('.schema-rule-list details[open]');
  assert.match(await rules.innerText(), /child to parent/);
  for (const term of ['ancestry', 'detach', 'approved']) assert.ok((await rules.innerText()).includes(term));
  await page.getByRole('button', { name: 'in_team, Memo → Team' }).click();
  assert.match(await rules.innerText(), /Exactly 1/);
  await inspector.getByText('publish', { exact: true }).click();
  assert.match(await inspector.innerText(), /approved/);
  assert.match(await inspector.innerText(), /emit_event/);
  await page.locator('.schema-targets').getByRole('button', { name: 'Inspect Team' }).click();
  await inspector.getByText('Scope type · team_scope').click();
  assert.match(await inspector.innerText(), /Active in open/);

  await page.getByText('Inspect scope', { exact: true }).click();
  await page.getByLabel('Scope type', { exact: true }).fill('team_scope');
  const id = page.getByLabel('Node ID');
  await id.fill('editorial/A & B');
  await tab.show(board(2));
  assert.equal(await id.evaluate(el => el === document.activeElement), true);
  assert.equal(await id.inputValue(), 'editorial/A & B');
  await id.press('Enter');
  await page.getByRole('button', { name: 'Inspect Team memo' }).first().waitFor();
  assert.deepEqual(read.at(-1), { kind: 'scope', scope: { type: 'team_scope', id: 'editorial/A & B' } });
  const bookmark = page.url();
  await page.getByRole('button', { name: 'View base' }).click();
  await page.getByRole('button', { name: 'Inspect Memo', exact: true }).first().waitFor();
  mismatch = true;
  await page.goBack();
  await page.getByRole('alert').filter({ hasText: 'requested ontology changed' }).waitFor();
  assert.equal(page.url(), bookmark);
  assert.equal(await inspector.count(), 0);
  mismatch = false;
  await page.getByRole('button', { name: 'Retry' }).click();
  await page.getByRole('button', { name: 'Inspect Team memo' }).first().waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.locator('#scroller').evaluate(el => el.scrollWidth <= el.clientWidth), true);
});
