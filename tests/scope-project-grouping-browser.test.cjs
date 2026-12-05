const assert = require('node:assert/strict');
const test = require('node:test');
const { item, ontology, withBoard } = require('./scope-counts-browser-fixture.cjs');

for (const mode of ['legacy', 'typed']) {
  test(`All issues groups by project in ${mode} mode`, async () => {
    const scope = name => mode === 'typed' ? 'project/' + name : name;
    const alpha = scope('alpha'), beta = scope('beta');
    const items = [
      item(alpha, 'alpha-issue', 'Alpha issue'),
      item(alpha, 'alpha-gate', 'Alpha gate', { type: 'gate' }),
      item(beta, 'beta-issue', 'Beta issue'),
    ];
    await withBoard(mode, { [alpha]: ontology(), [beta]: ontology() }, items, '#/issues?groupBy=status', async page => {
      await page.locator('#groupby').selectOption('project');
      await page.waitForFunction(() => new URLSearchParams(location.hash.split('?')[1]).get('groupBy') === 'project');
      const groups = await page.locator('#view .group').evaluateAll(groups => Object.fromEntries(groups.map(group => [
        group.querySelector('.g-title').textContent.trim(),
        {
          count: Number(group.querySelector('.g-count').textContent),
          titles: Array.from(group.querySelectorAll('.row .title'), title => title.textContent).sort(),
        },
      ])));
      assert.deepEqual(groups, {
        alpha: { count: 2, titles: ['Alpha gate', 'Alpha issue'] },
        beta: { count: 1, titles: ['Beta issue'] },
      });
    });
  });
}
