/*
 * Generality fixture for the JSON-LD compiler.
 *
 * Run with:
 *   node --experimental-default-type=module tests/fixture.test.mjs
 *
 * This deliberately uses an Incident/Team ontology. No Plug issue, project,
 * priority, or status field is assumed by the test. The same compiler must
 * produce both the list and board manifests from the UI graph alone.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const readJson = (name) => JSON.parse(fs.readFileSync(path.join(root, 'fixtures', name), 'utf8'));
const ontology = readJson('ontology.jsonld');
const data = readJson('data.jsonld');
const ui = readJson('ui-alternate.jsonld');
const domain = { ...data, ontology };

const compilerPath = path.join(root, 'static', 'model', 'compiler.js');
assert.ok(fs.existsSync(compilerPath), `compiler module is missing at ${compilerPath}`);
const compiler = await import(pathToFileURL(compilerPath).href);
const compileFn = compiler.compileManifest || compiler.compileGraph;
assert.equal(typeof compileFn, 'function', 'compiler must export compileManifest or compileGraph');

const compile = (config) => compileFn(domain, config, { ontology });
const findById = (value, id) => {
  if (!value || typeof value !== 'object') return null;
  if (value.id === id || value['@id'] === id || value.viewId === id) return value;
  for (const child of Object.values(value)) {
    const hit = findById(child, id);
    if (hit) return hit;
  }
  return null;
};
const listViews = (manifest) => {
  if (Array.isArray(manifest?.views)) return manifest.views;
  if (manifest?.views && typeof manifest.views === 'object') return Object.values(manifest.views);
  return [];
};
const viewByLocalId = (manifest, id) => {
  const key = id.split('/').pop();
  if (manifest?.views && !Array.isArray(manifest.views) && manifest.views[key]) return manifest.views[key];
  if (manifest?.viewModels) {
    const model = manifest.viewModels.find((view) => view.id === key || view['@id'] === id);
    if (model) return model;
  }
  return findById(manifest, id) || findById(manifest, key);
};

const manifest = compile(ui);
assert.ok(manifest && typeof manifest === 'object', 'compileManifest returns a manifest object');
const errorsOf = (value) => value?.errors || value?.configErrors || [];
assert.deepEqual(errorsOf(manifest), [], 'valid Incident/Team graph has no compiler errors');
assert.equal(manifest.manifest.workspace.defaultView, 'ui:view/incidents');

const incidentView = viewByLocalId(manifest, 'ui:view/incidents');
const boardView = viewByLocalId(manifest, 'ui:view/incident-board');
assert.ok(incidentView, 'incident list view survives compilation');
assert.ok(boardView, 'incident board view survives compilation');
assert.equal(incidentView.layout || incidentView['ui:layout'], 'list');
assert.equal(boardView.layout || boardView['ui:layout'], 'board');
assert.equal(incidentView.count, 2, 'incident list filters two active incidents');
assert.equal(boardView.count, 2, 'board view uses the same compiled filter');

const views = listViews(manifest);
assert.ok(views.length >= 3, 'all fixture views are present');
const incidentNodes = data['@graph'].filter((node) => node['@type'] === 'pl:Incident');
assert.equal(incidentNodes.length, 3);

if (typeof compiler.graphIndex === 'function') {
  const index = compiler.graphIndex(domain);
  const nodes = index.byId || index.nodeById || index.nodes;
  assert.ok(nodes, 'graphIndex exposes indexed nodes');
  const incident = typeof nodes.get === 'function' ? nodes.get('pl:incident/INC-101') : nodes['pl:incident/INC-101'];
  assert.ok(incident, 'graph index keeps typed node identity');
}

// A UI-only edit changes the layout and adds navigation. The compiler code is
// unchanged, which is the proof that presentation configuration is data.
const editedUi = structuredClone(ui);
const uiNodes = editedUi['@graph'];
const sidebar = uiNodes.find((node) => node['@id'] === 'ui:sidebar');
const incidentUi = uiNodes.find((node) => node['@id'] === 'ui:view/incidents');
sidebar['ui:sections'].push({ '@id': 'ui/sidebar/critical' });
uiNodes.push({
  '@id': 'ui/sidebar/critical',
  '@type': 'ui:SidebarSection',
  'ui:title': 'Critical',
  'ui:items': [{ '@id': 'ui:nav/critical' }]
});
uiNodes.push({
  '@id': 'ui:nav/critical',
  '@type': 'ui:NavItem',
  'ui:title': 'Critical',
  'ui:view': { '@id': 'ui:view/incident-board' }
});
incidentUi['ui:layout'] = 'ui:board';
incidentUi['ui:groupBy'] = 'pl:severity';
const edited = compile(editedUi);
assert.deepEqual(errorsOf(edited), [], 'layout/nav-only edit stays valid');
const editedIncident = viewByLocalId(edited, 'ui:view/incidents');
assert.equal(editedIncident.layout || editedIncident['ui:layout'], 'board');
const navItems = edited.manifest.sidebar;
assert.ok(navItems.some(item => item.title === 'Critical' && item.view['@id'] === 'ui:view/incident-board'));
const brokenDefault = structuredClone(ui);
brokenDefault['@graph'][0]['ui:defaultView'] = { '@id': 'ui:view/missing' };
assert.ok(errorsOf(compile(brokenDefault)).some(error => error.code === 'unknown_view' && error.path === 'defaultView'));

// Unknown fields must produce a visible configuration error rather than an
// empty view or an exception.
const invalidUi = structuredClone(ui);
invalidUi['@graph'].find((node) => node['@id'] === 'ui:view/incidents')['ui:columns'] = ['pl:doesNotExist'];
const invalid = compile(invalidUi);
assert.ok(Array.isArray(errorsOf(invalid)) && errorsOf(invalid).length > 0, 'unknown fields are visible compiler errors');

const invalidGraph = compile({ ...ui, 'ui:error': 'duplicate @id ui:view/incidents' });
assert.ok(errorsOf(invalidGraph).some((error) => error.code === 'ui_graph_invalid'), 'invalid hot-reload graph is visible to the compiler');

console.log(JSON.stringify({
  ok: true,
  incidentCount: incidentNodes.length,
  compiledViews: views.length,
  editedLayout: editedIncident.layout || editedIncident['ui:layout'],
  invalidErrors: errorsOf(invalid).length
}, null, 2));
