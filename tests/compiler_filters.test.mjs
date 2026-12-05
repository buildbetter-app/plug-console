import assert from 'node:assert/strict';
import { evalFilter, groupNodes } from '../static/model/compiler.js';

const now = '2026-11-29T00:00:00Z';
const recent = { '@id': 'n:recent', '@type': 'pl:Incident', 'pl:lastActivity': '2026-11-27T12:00:00Z', 'pl:severity': 'critical' };
const old = { '@id': 'n:old', '@type': 'pl:Incident', 'pl:lastActivity': '2026-11-01T12:00:00Z', 'pl:severity': 'low' };
assert.equal(evalFilter({ 'ui:field': 'pl:lastActivity', 'ui:withinDays': 7 }, recent, { now }), true);
assert.equal(evalFilter({ 'ui:field': 'pl:lastActivity', 'ui:withinDays': 7 }, old, { now }), false);
const domain = { '@graph': [recent, old] };
const index = new Map([['n:recent', recent], ['n:old', old]]);
const grouped = groupNodes([recent, old], { field: '$groupField' }, { params: { groupField: 'severity' }, index: { outgoing: new Map(), byId: index } });
assert.deepEqual(grouped.map(group => group.key), ['critical', 'low']);
console.log('compiler filters PASS');
