import assert from 'node:assert/strict';
import test from 'node:test';
import { buildViewModel } from '../static/model/compiler.js';

test('Changes orders equivalent offsets and submillisecond events by instant with stable ties', () => {
  const times = [
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00.000100Z',
    '2026-01-01T00:00:00.000101Z',
    '2025-12-31T19:00:00.000101-05:00',
    '2026-01-01T02:00:00+03:00',
    'invalid',
    null,
  ];
  const nodes = times.map((time, i) => ({
    '@id': 'pl:change/' + i, '@type': 'pl:Change', 'pl:kind': 'created', 'pl:time': time,
  }));
  const view = { '@id': 'ui:view/changes', '@type': 'ui:View', 'ui:sourceType': 'pl:Change', 'ui:layout': 'ui:feed' };
  const model = buildViewModel(view, { '@graph': nodes });
  assert.deepEqual(model.configErrors, []);
  for (const events of [model.rawEvents, model.events]) {
    assert.deepEqual(events.map(event => event.id), [2, 3, 1, 0, 4, 5, 6].map(i => nodes[i]['@id']));
  }
});
