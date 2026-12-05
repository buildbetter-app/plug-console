/* JSON-LD domain/UI compiler for Plug console.
 *
 * This module deliberately returns data-only view models. Rendering belongs
 * to static/render and can use the existing console markup or another UI.
 */
import { legacyNames, legacyRecordId, legacyScopeId, scopeKey } from './scope-identity.js';

export const CONTEXT = Object.freeze({
  pl: 'https://plug.dev/ontology#',
  ui: 'https://plug.dev/ui#',
  xsd: 'http://www.w3.org/2001/XMLSchema#',
});

const ARRAY_KEYS = ['@graph', 'graph', 'nodes', 'items'];
const graphIndexCache = new WeakMap();
const asArray = value => value == null ? [] : Array.isArray(value) ? value : [value];
const local = value => {
  const name = String(value || '');
  return name.slice(Math.max(name.lastIndexOf('#'), name.lastIndexOf(':')) + 1);
};
const relationName = value => local(value).replace(/^edges?[./]/i, '').replace(/([A-Z])/g, '-$1').toLowerCase();
// Graph documents are immutable within one revision. Index each object's
// compact terms on first use so a missing filter operator is a constant-time lookup.
const aliasesByObject = new WeakMap();
const keyOf = (obj, key) => {
  if (!obj || typeof obj !== 'object') return undefined;
  if (Object.hasOwn(obj, key)) return obj[key];
  const term = key.includes(':') || key.includes('#') ? local(key) : key;
  if (Object.hasOwn(obj, 'pl:' + term)) return obj['pl:' + term];
  if (Object.hasOwn(obj, 'ui:' + term)) return obj['ui:' + term];
  if (term !== key && Object.hasOwn(obj, term)) return obj[term];
  let aliases = aliasesByObject.get(obj);
  if (aliases === undefined) {
    aliases = null;
    for (const source of Object.keys(obj)) {
      if ((!source.includes(':') && !source.includes('#')) || source.startsWith('pl:') || source.startsWith('ui:')) continue;
      aliases ??= Object.create(null);
      const name = local(source);
      if (!(name in aliases)) aliases[name] = source;
    }
    aliasesByObject.set(obj, aliases);
  }
  const source = aliases?.[term];
  return source === undefined ? undefined : obj[source];
};
const idOf = node => node && (node['@id'] || node.id || node['pl:id'] || node.ref || null);
const typeNames = node => {
  const value = node?.['@type'] ?? keyOf(node, 'type');
  return typeof value === 'string' ? [local(value)] : asArray(value).map(local);
};
const scalar = value => {
  if (value && typeof value === 'object' && '@value' in value) return value['@value'];
  if (value && typeof value === 'object' && '@id' in value) return value['@id'];
  return value;
};
const rawPath = (obj, path) => {
  if (!path || !obj) return undefined;
  if (!path.includes('.') && !Array.isArray(obj)) return keyOf(obj, path);
  const parts = path.replace(/^([a-z]+:)/i, '').split('.');
  let current = obj;
  for (const part of parts) {
    if (current == null) return undefined;
    if (Array.isArray(current)) current = current.find(item => local(item?.name || item?.key || item) === part);
    else if (Object.prototype.hasOwnProperty.call(current, part)) current = current[part];
    else current = keyOf(current, part);
  }
  return current;
};
const deepGet = (obj, path) => scalar(rawPath(obj, path));
const truthy = value => Array.isArray(value) ? value.length > 0 : Boolean(value);
const same = (a, b) => String(scalar(a)) === String(scalar(b));
const display = value => value == null ? '' : Array.isArray(value) ? value.map(display).join(', ') : typeof value === 'object' ? (value.label || value.name || value['@id'] || JSON.stringify(value)) : String(value);
const prop = (obj, name, fallback = undefined) => {
  const value = keyOf(obj, name);
  return value === undefined ? fallback : value;
};
const normalizeLayout = value => {
  const name = local(value || 'list');
  return ({ groupedList: 'grouped', grouped: 'grouped', bottleneckGrouping: 'bottleneck',
    bottleneck: 'bottleneck', nodePage: 'node-page', detail: 'node-page', overview: 'node-page' })[name] || name;
};

function nodeList(domain) {
  if (!domain) return [];
  if (Array.isArray(domain)) return domain;
  for (const key of ARRAY_KEYS) if (Array.isArray(domain[key])) return domain[key];
  const found = [], seen = new Set();
  const walk = value => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) walk(item); return; }
    const id = idOf(value);
    if (id && !seen.has(id)) { seen.add(id); found.push(value); }
    for (const child of Object.values(value)) if (child && typeof child === 'object') walk(child);
  };
  walk(domain);
  return found;
}

function edgeList(domain, nodes) {
  const edges = [], ids = new Set();
  function add(resource, sourceHint = null) {
    if (!resource || typeof resource !== 'object') return;
    const source = scalar(keyOf(resource, 'from') ?? keyOf(resource, 'subject') ?? keyOf(resource, 'source') ?? sourceHint);
    const target = scalar(keyOf(resource, 'to') ?? keyOf(resource, 'object') ?? keyOf(resource, 'target'));
    const relation = scalar(keyOf(resource, 'relation') ?? keyOf(resource, 'predicate') ?? keyOf(resource, 'kind'));
    if (typeof source !== 'string' || typeof target !== 'string' || typeof relation !== 'string') return;
    const id = idOf(resource) || JSON.stringify([source, relation, target, edges.length]);
    if (ids.has(id)) return;
    ids.add(id);
    const properties = keyOf(resource, 'properties') || {};
    const archived = keyOf(resource, 'archived') === true || keyOf(resource, 'active') === false || keyOf(properties, 'archived') === true;
    edges.push({ id, source, target, relation, archived, derived: keyOf(resource, 'derived') === true,
      kind: scalar(keyOf(resource, 'kind')), properties, raw: resource });
  }
  for (const edge of asArray(keyOf(domain, 'edges'))) add(edge);
  for (const node of nodes) {
    if (typeNames(node).some(type => ['edge', 'relation'].includes(type.toLowerCase()))) add(node);
    for (const edge of asArray(keyOf(node, 'edges') || node.relations)) add(edge, idOf(node));
  }
  return edges;
}

// Scope bindings identify membership edges for each eligible source and target type.
function scopePolicies(domain, byType, typed) {
  const policies = new Map();
  const ontologies = [...byType].filter(([type]) => type.toLowerCase() === 'ontology').flatMap(([, items]) => items);
  for (const ontology of [domain, domain?.ontology, ...ontologies]) {
    const declarations = keyOf(ontology, 'scopeRelations') ?? keyOf(ontology, 'scope_relations');
    if (!declarations) continue;
    const selectorTypes = keyOf(ontology, 'scopeTypes') ?? keyOf(ontology, 'scope_types') ?? {};
    const scope = scalar(keyOf(ontology, 'scope')) || '';
    const rules = policies.get(scope) || [];
    for (const [key, binding] of Object.entries(declarations)) {
      if (typed && (keyOf(binding, 'archived') === true || keyOf(binding, 'directed') === false)) continue;
      const types = name => asArray(keyOf(binding, name)).map(scalar);
      const membership = keyOf(binding, 'membership');
      rules.push({
        relation: typed ? key : relationName(scalar(keyOf(binding, 'edge_kind')) || key),
        kind: typed ? scalar(keyOf(binding, 'edge_kind')) : null,
        sources: types('source_types').map(type => typed ? type : local(type).toLowerCase()),
        targets: typed ? [] : types('target_scope_types').map(type => local(type).toLowerCase()),
        selectors: typed ? new Map(types('target_scope_types').map(type => [type, selectorTypes[type]])) : null,
        overlay: keyOf(membership, 'overlay'),
        nested: keyOf(membership, 'allow_nested_scopes') === true,
      });
    }
    policies.set(scope, rules);
  }
  return policies;
}

function scopeBindings(index, scopeId) {
  const rules = index.scopePolicies?.get(scopeId) ?? index.scopePolicies?.get('');
  if (index.typed) {
    const node = index.byId.get(scopeId), key = scopeKey(node);
    if (!key || !rules) return [];
    const selector = key.slice(0, key.indexOf('/'));
    const nativeType = keyOf(node, 'typeKey');
    return rules.filter(rule => {
      const declaration = rule.selectors.get(selector);
      const targetType = keyOf(declaration, 'node_type');
      return rule.selectors.has(selector) && keyOf(declaration, 'archived') !== true &&
        (!targetType || nativeType === targetType);
    });
  }
  if (!rules) return null;
  const types = typeNames(index.byId.get(scopeId));
  return rules.filter(rule => !rule.targets.length || rule.targets.some(type => typeMatches(types, type)));
}

function bindingMatches(edge, rule, index) {
  if (index.typed) {
    const node = index.byId.get(edge.source);
    const sources = keyOf(node, 'typeKey') ?? typeNames(node);
    return edge.relation === rule.relation && edge.kind === rule.kind &&
      asArray(sources).some(type => rule.sources.includes(type));
  }
  return rule.relation === relationName(edge.relation) && (!rule.sources.length ||
    rule.sources.some(type => typeMatches(typeNames(index.byId.get(edge.source)), type)));
}

function isMembershipEdge(edge, index) {
  if (index.typed) {
    if (!scopeKey(index.byId.get(edge.target))) return false;
    const membership = keyOf(edge.raw, 'membership');
    if (typeof membership === 'boolean') return membership;
  }
  const rules = scopeBindings(index, edge.target);
  return rules ? rules.some(rule => bindingMatches(edge, rule, index)) : relationName(edge.relation) === 'scope';
}

export function scopeMemberships(node, index) {
  if (!node) return [];
  return (index.outgoing.get(idOf(node)) || []).filter(edge => isMembershipEdge(edge, index));
}

function scopedRecordFacts(node, scopeId) {
  const facts = keyOf(node, 'scopedFacts');
  const entry = facts && Object.hasOwn(facts, scopeId) ? facts[scopeId] : null;
  return entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
}

const noRecordScopes = new Set();
export function admittedRecordScopes(node, index) {
  return index.recordScopes.get(idOf(node)) ?? noRecordScopes;
}

function homeScopeTargets(node, index) {
  const targets = new Set(), homes = new Set();
  if (index?.typed && keyOf(node, 'homeScope') !== undefined) {
    const home = refValue(keyOf(node, 'homeScope'));
    return new Set(scopeKey(index.byId.get(home)) ? [home] : []);
  }
  for (const edge of index ? scopeMemberships(node, index) : []) {
    targets.add(edge.target);
    if (!index.typed) {
      if (keyOf(edge.properties, 'home') === true) homes.add(edge.target);
    } else {
      const rules = scopeBindings(index, edge.target).filter(rule => bindingMatches(edge, rule, index));
      if (rules.some(({ overlay }) => {
        const property = keyOf(overlay, 'property');
        return typeof property === 'string' && keyOf(overlay, 'mode') === 'from_predicate' &&
          scalar(keyOf(edge.properties, property)) === keyOf(overlay, 'equals');
      })) homes.add(edge.target);
    }
  }
  return index?.typed || homes.size ? homes : targets;
}

export function homeScopeId(node, index) {
  const targets = homeScopeTargets(node, index);
  return targets.size === 1 ? targets.values().next().value : null;
}

function edgePropertiesMatch(edge, properties) {
  return !properties || Object.entries(properties).every(([key, value]) => scalar(keyOf(edge.properties, key)) === value);
}

function selectScopedIds(scopeId, view, index) {
  const rules = scopeBindings(index, scopeId);
  const explicit = keyOf(view, 'scopeEdges');
  const direction = keyOf(view, 'scopeDirection') || 'in';
  const typedMembership = index.typed && scopeKey(index.byId.get(scopeId)) && direction === 'in' &&
    (!explicit || asArray(explicit).some(value => relationName(scalar(value)) === 'scope'));
  const relations = asArray(explicit ?? (rules ? rules.map(rule => rule.relation) : 'scope')).map(value => relationName(scalar(value)));
  if (keyOf(view, 'scopeNested') !== false && rules?.some(rule => rule.nested &&
      (typedMembership || relations.includes(relationName(rule.relation))))) return null;
  const selected = new Set();
  const properties = keyOf(view, 'scopeProperties');
  const archived = keyOf(view, 'scopeArchived') === true;
  const collect = (edges, endpoint) => {
    for (const edge of edges || []) {
      const relation = relationName(edge.relation);
      if (!edgePropertiesMatch(edge, properties)) continue;
      if (endpoint === 'source' && typedMembership && (isMembershipEdge(edge, index) || !explicit)) {
        if (!isMembershipEdge(edge, index)) continue;
      } else if (endpoint === 'source' && index.typed && rules.some(rule => relationName(rule.relation) === relation)) {
        if (!relations.includes(relation) || !isMembershipEdge(edge, index)) continue;
      } else if (endpoint === 'source' && typedMembership && relation === 'scope') {
        continue;
      } else if (!relations.includes(relation)) continue;
      if (endpoint === 'source' && rules && !index.typed) {
        const bindings = rules.filter(rule => rule.relation === relation);
        if ((bindings.length || !explicit) && !bindings.some(rule => bindingMatches(edge, rule, index))) continue;
      }
      selected.add(edge[endpoint]);
    }
  };
  if (direction !== 'out') collect((archived ? index.archivedIncoming : index.incoming).get(scopeId), 'source');
  // Older domains may have explicit membership edges without their policy.
  // An observed second hop needs an authoritative closure or a direct-only choice.
  if (!rules && !archived && keyOf(view, 'scopeNested') !== false && relations.includes('scope')) {
    for (const id of selected) {
      if (index.incoming.get(id)?.some(edge => relationName(edge.relation) === 'scope' && edgePropertiesMatch(edge, properties))) return null;
    }
  }
  if (direction !== 'in') collect((archived ? index.archivedOutgoing : index.outgoing).get(scopeId), 'target');
  return selected;
}

export function graphIndex(domain) {
  if (domain && typeof domain === 'object' && graphIndexCache.has(domain)) return graphIndexCache.get(domain);
  const nodes = nodeList(domain).filter(node => node && typeof node === 'object' && idOf(node));
  const result = buildGraphIndex(domain, nodes, edgeList(domain, nodes));
  if (domain && typeof domain === 'object') graphIndexCache.set(domain, result);
  return result;
}

function buildGraphIndex(domain, nodes, edges) {
  const byId = new Map(), byType = new Map();
  for (const node of nodes) {
    byId.set(String(idOf(node)), node);
    for (const type of typeNames(node)) {
      if (!byType.has(type)) byType.set(type, []);
      byType.get(type).push(node);
    }
  }
  const typed = (keyOf(keyOf(domain, 'source'), 'scopeMode') ?? keyOf(domain, 'scopeMode') ??
    keyOf(keyOf(domain, 'freshness'), 'scopeMode')) === 'typed' || nodes.some(node => scopeKey(node));
  const recordScopes = new Map();
  if (typed) {
    for (const edge of edges) {
      if (edge.archived || keyOf(edge.raw, 'membership') !== true ||
          !scopeKey(byId.get(edge.target)) || !scopedRecordFacts(byId.get(edge.source), edge.target)) continue;
      if (!recordScopes.has(edge.source)) recordScopes.set(edge.source, new Set());
      recordScopes.get(edge.source).add(edge.target);
    }
    // The projector vouches for the relation at this publication pin. Each
    // endpoint still needs its own admitted read in this graph.
    edges = edges.filter(edge => !isProjectedRecordEdge(edge) ||
      (recordScopes.has(edge.source) && recordScopes.has(edge.target)));
  }
  const outgoing = new Map(), incoming = new Map();
  const archivedOutgoing = new Map(), archivedIncoming = new Map();
  const blockers = new Map(), dependents = new Map();
  const append = (map, id, edge) => {
    const list = map.get(id);
    if (list) list.push(edge);
    else map.set(id, [edge]);
  };
  for (const edge of edges) {
    if (edge.archived) {
      append(archivedOutgoing, edge.source, edge);
      append(archivedIncoming, edge.target, edge);
      continue;
    }
    append(outgoing, edge.source, edge);
    append(incoming, edge.target, edge);
    if (isEffectiveEdge(edge, typed)) {
      append(blockers, edge.target, edge);
      append(dependents, edge.source, edge);
    }
  }
  return { nodes, byId, byType, edges, outgoing, incoming, archivedOutgoing, archivedIncoming, typed, recordScopes,
    scopePolicies: scopePolicies(domain, byType, typed), blockers, dependents, lifecycleCache: new Map(), downstreamCache: new Map(), fieldCache: new WeakMap() };
}

const scopedIndexes = new WeakMap();
export function scopeIndex(domain, index, scopeId) {
  if (!index.typed || !scopeKey(index.byId.get(scopeId))) return index;
  if (!scopedIndexes.has(index)) scopedIndexes.set(index, new Map());
  const cached = scopedIndexes.get(index);
  if (cached.has(scopeId)) return cached.get(scopeId);
  const scopedFacts = new Map();
  for (const [id, scopes] of index.recordScopes) {
    if (scopes.has(scopeId)) scopedFacts.set(id, scopedRecordFacts(index.byId.get(id), scopeId));
  }
  if (!scopedFacts.size) { cached.set(scopeId, index); return index; }
  const parents = new Map(), blockers = new Map();
  for (const [id, facts] of scopedFacts) {
    parents.set(id, refValue(keyOf(facts, 'parent')));
    blockers.set(id, new Set(asArray(keyOf(facts, 'blockedBy')).map(refValue)));
  }
  // The child or blocked record owns the scoped observation. An incoming
  // reference to a record in another project can use that record's published edge.
  const replaced = new Set(), structural = new Set();
  const edgeKey = (source, target, type) => JSON.stringify([source, target, type]);
  for (const edge of index.edges) {
    const effective = isEffectiveEdge(edge, true);
    if (!effective && !isProjectedParentEdge(edge)) continue;
    const { source, target } = edge;
    if (scopedFacts.has(target) &&
        !(effective ? blockers.get(target).has(source) : parents.get(target) === source)) {
      replaced.add(edge.raw);
    } else if (!edge.archived) {
      structural.add(edgeKey(source, target, effective ? 'blocks' : 'parent-child'));
    }
  }
  const nodes = index.nodes.filter(node => !replaced.has(node)).map(node => {
    const facts = scopedFacts.get(idOf(node));
    if (!facts) return node;
    const definitions = Object.fromEntries(['ontology', 'parent', 'parentExists', 'readCommand', 'blockedBy', 'blockedHidden']
      .map(key => [key, keyOf(facts, key) ?? null]));
    return { ...node, ...Object.fromEntries(Object.entries(definitions).map(([key, value]) => ['pl:' + key, value])),
      'pl:fields': { ...keyOf(node, 'fields'), parent: definitions.parent, blockedHidden: definitions.blockedHidden } };
  });
  const edges = [];
  function add(source, target, kind, provenance, derived) {
    // A scoped fact can reconstruct a local relation. A cross-project
    // relation needs the projected edge to establish the other endpoint.
    const key = edgeKey(source, target, kind);
    if (!scopedFacts.has(source) || structural.has(key)) return;
    edges.push({ '@id': key, '@type': 'pl:Edge',
      'pl:from': source, 'pl:to': target, 'pl:kind': kind, 'pl:relation': kind, 'pl:derived': derived,
      'pl:source': provenance, 'pl:membership': false });
  }
  for (const id of scopedFacts.keys()) {
    for (const blocker of blockers.get(id)) add(blocker, id, 'blocks', 'bead.blocked', true);
    add(parents.get(id), id, 'parent-child', 'history.query.parent', false);
  }
  // Keep the normalized edge set so replaced top-level and embedded edges
  // cannot re-enter through their original containers.
  const scoped = buildGraphIndex(domain, [...nodes, ...edges], [
    ...index.edges.filter(edge => !replaced.has(edge.raw)), ...edgeList(null, edges),
  ]);
  cached.set(scopeId, scoped);
  return scoped;
}

const ontologyTypeCache = new WeakMap();
function ontologyTypes(domain) {
  if (domain && typeof domain === 'object' && ontologyTypeCache.has(domain)) return ontologyTypeCache.get(domain);
  const result = new Map();
  const index = graphIndex(domain);
  const { byId } = index;
  const resolve = value => {
    if (!value || typeof value !== 'object') return value;
    const ref = value['@id'] || value.id;
    return ref && byId.has(String(ref)) ? { ...byId.get(String(ref)), ...value } : value;
  };
  const fields = declaration => {
    const raw = keyOf(declaration, 'fields') || keyOf(declaration, 'properties');
    if (raw && !Array.isArray(raw) && typeof raw === 'object') return raw;
    const resolved = {};
    for (const value of asArray(raw)) {
      const field = resolve(value);
      const name = local(keyOf(field, 'name') || keyOf(field, 'label') || idOf(field));
      if (name) resolved[name] = field;
    }
    return resolved;
  };
  const add = declaration => {
    const resolved = resolve(declaration);
    const name = local(keyOf(resolved, 'name') || keyOf(resolved, 'label') || idOf(resolved) || resolved?.type);
    if (!name) return;
    const normalized = { ...resolved };
    const declaredFields = fields(resolved);
    if (Object.keys(declaredFields).length) normalized.fields = declaredFields;
    result.set(name, normalized);
    const ident = idOf(resolved);
    if (ident) result.set(local(ident), normalized);
  };
  for (const node of nodesForTypes(index, ['ontology'])) {
    for (const declaration of asArray(keyOf(node, 'types') || keyOf(node, 'nodeTypes'))) add(declaration);
  }
  // Some adapters expose NodeType resources next to an Ontology resource and
  // only put references in the ontology's nodeTypes array. Resolve those
  // resources so field validation and status semantics remain authoritative.
  for (const node of nodesForTypes(index, ['nodetype', 'type'])) add(node);
  const nestedOntology = domain?.ontology;
  for (const declaration of asArray(nestedOntology?.types || nestedOntology?.nodeTypes || keyOf(nestedOntology, 'types') || keyOf(nestedOntology, 'nodeTypes'))) add(declaration);
  if (domain && typeof domain === 'object') ontologyTypeCache.set(domain, result);
  return result;
}

function ontologyDocuments(domain, index) {
  const documents = nodesForTypes(index, ['Ontology']);
  const embedded = domain?.ontology;
  return embedded && !documents.some(doc => doc === embedded || idOf(doc) === idOf(embedded))
    ? [...documents, embedded] : documents;
}

// Follow the references published by this ontology. Names are deliberately
// scoped to its document, since overlays can use the same name differently.
function ontologyModel(doc, index) {
  const unresolved = [];
  const named = (node, fallback) => keyOf(node, 'name') ?? fallback ?? keyOf(node, 'label') ?? idOf(node);
  const attributes = (node, keys) => Object.fromEntries(keys
    .filter(key => keyOf(node, key) !== undefined).map(key => [key, keyOf(node, key)]));
  function members(owner, key, kind, parentProperty, fallback) {
    const entries = keyOf(owner, key) ?? (fallback ? keyOf(owner, fallback) : undefined);
    // The embedded fixture schema declares fields in a map keyed by field name.
    const keyed = key === 'fields' && entries && typeof entries === 'object' && !Array.isArray(entries) && !entries['@id'];
    const values = keyed ? Object.entries(entries) : asArray(entries).map(value => [null, value]);
    const resolved = [];
    for (const [mapName, value] of values) {
      const id = refValue(value);
      const inline = value && typeof value === 'object' && Object.keys(value).some(k => k !== '@id' && k !== 'id');
      const node = inline ? value : index.byId.get(id);
      const parent = refValue(keyOf(node, parentProperty));
      if (!node || (typeNames(node).length && !typeMatches(typeNames(node), kind)) ||
          (parent && parent !== idOf(owner))) {
        unresolved.push({ ownerId: idOf(owner), field: key, id: id ?? null });
        continue;
      }
      resolved.push({ node, id: idOf(node), name: named(node, mapName) });
    }
    return resolved;
  }

  const statuses = members(doc, 'statuses', 'Status', 'ontology').map(({node, id, name}) => ({
    id, name, ...attributes(node, ['category', 'outcome', 'archived']),
  }));
  const statusNames = new Map();
  for (const status of statuses) {
    statusNames.set(status.id, status.name);
    statusNames.set(status.name, status.name);
  }
  const workflows = members(doc, 'workflows', 'Workflow', 'ontology').map(({node, id, name}) => ({
    id, name, ...attributes(node, ['initial', 'archived']), slots: keyOf(node, 'slots') ?? {},
    statuses: asArray(keyOf(node, 'statuses')).map(ref => {
      const status = refValue(ref);
      if (statusNames.has(status)) return statusNames.get(status);
      unresolved.push({ ownerId: id, field: 'statuses', id: status });
      return status;
    }),
    transitions: members(node, 'transitions', 'Transition', 'workflow').map(({node: rule, id}) => ({
      id, from: asArray(keyOf(rule, 'from')).map(scalar), to: scalar(keyOf(rule, 'to')) ?? null,
    })),
  }));
  const workflowIds = new Map();
  for (const workflow of workflows) {
    workflowIds.set(workflow.name, workflow.id);
    workflowIds.set(workflow.id, workflow.id);
  }
  const types = members(doc, 'nodeTypes', 'NodeType', 'ontology', 'types').map(({node, id, name}) => {
    const workflow = refValue(keyOf(node, 'workflow'));
    if (workflow && !workflowIds.has(workflow)) unresolved.push({ ownerId: id, field: 'workflow', id: workflow });
    return { id, name, workflowId: workflowIds.get(workflow) ?? workflow ?? null,
      ...attributes(node, ['readyEligible', 'archived', 'degraded']),
      fields: members(node, 'fields', 'Field', 'nodeType').map(({node: field, id, name}) => ({
        id, name, label: keyOf(field, 'label') ?? null, datatype: scalar(keyOf(field, 'datatype')) ?? null,
        required: keyOf(field, 'required') ?? null, values: asArray(keyOf(field, 'values')).map(scalar),
        targetTypes: asArray(keyOf(field, 'targetTypes') ?? keyOf(field, 'targetType')).map(scalar),
      })),
    };
  });
  const scopeId = refValue(keyOf(doc, 'scope'));
  const scope = index.byId.get(scopeId);
  if (scopeId && !scope) unresolved.push({ownerId: idOf(doc), field: 'scope', id: scopeId});
  const declaredKinds = keyOf(doc, 'edgeKinds') ?? keyOf(doc, 'edge_kinds');
  const edgeKinds = declaredKinds && typeof declaredKinds === 'object' && !Array.isArray(declaredKinds) && !declaredKinds['@id']
    ? Object.entries(declaredKinds).map(([name, node]) => ({ id: idOf(node), name, ...attributes(node, ['properties', 'archived']) }))
    : members(doc, 'edgeKinds', 'EdgeKind', 'ontology', 'edge_kinds').map(({node, id, name}) => ({
      id, name, ...attributes(node, ['properties', 'archived']),
    }));
  // The explorer groups ontologies by these declarations (render/views.js shapeSignature).
  return { id: idOf(doc), scopeId, scopeName: keyOf(scope, 'name') ?? keyOf(scope, 'title') ?? named(scope) ?? scopeId ?? 'Workspace',
    scopeError: keyOf(scope, 'error') ?? null, types, statuses, workflows,
    edgeKinds, unresolved, ...attributes(doc, ['source', 'version']),
    scopeTypes: keyOf(doc, 'scopeTypes') ?? keyOf(doc, 'scope_types'),
    scopeRelations: keyOf(doc, 'scopeRelations') ?? keyOf(doc, 'scope_relations'),
  };
}

// Every ontology owns its status, type and workflow namespace. Resolve its
// declarations once, then select a catalog for each node from its home edge.
function catalogEntries(values, index) {
  const result = new Map();
  for (const entry of asArray(values)) {
    const declaration = index.byId.get(scalar(entry)) || entry;
    if (!declaration || typeof declaration !== 'object') continue;
    const id = idOf(declaration);
    const name = scalar(keyOf(declaration, 'name') ?? keyOf(declaration, 'value')) || (id && local(id));
    if (id) result.set(id, declaration);
    if (name) result.set(name, declaration);
  }
  return result;
}

function workflowCatalogs(domain, index) {
  if (index.workflowCatalogs) return index.workflowCatalogs;
  const byId = new Map(), byScope = new Map(), unscoped = [];
  for (const document of ontologyDocuments(domain, index)) {
    const statuses = catalogEntries(keyOf(document, 'statuses'), index);
    const types = catalogEntries(keyOf(document, 'nodeTypes') ?? keyOf(document, 'types'), index);
    const workflows = catalogEntries(keyOf(document, 'workflows'), index);
    const allowed = new Map();
    for (const workflow of new Set(workflows.values())) {
      const members = asArray(keyOf(workflow, 'statuses')).map(ref => statuses.get(scalar(ref)));
      allowed.set(workflow, new Set(members.filter(Boolean)));
    }
    const catalog = { statuses, types, workflows, allowed };
    if (idOf(document)) byId.set(idOf(document), catalog);
    const scope = scalar(keyOf(document, 'scope'));
    if (scope) byScope.set(scope, byScope.has(scope) ? null : catalog);
    else unscoped.push(catalog);
  }
  return index.workflowCatalogs = { byId, byScope, base: unscoped.length === 1 ? unscoped[0] : null };
}

function effectiveCatalog(node, domain, index, explicit = scalar(keyOf(node, 'ontology'))) {
  const catalogs = workflowCatalogs(domain, index);
  if (explicit) return catalogs.byId.get(explicit) || null;
  if (!catalogs.byScope.size) return index.typed ? null : catalogs.base;
  // A node may also have a home in a grouping that supplies no ontology.
  // Select only an unambiguous home ontology, independent of edge order.
  let selected;
  for (const home of homeScopeTargets(node, index)) {
    if (!catalogs.byScope.has(home)) continue;
    if (selected !== undefined) return null;
    selected = catalogs.byScope.get(home);
  }
  return selected === undefined && !index.typed ? catalogs.base : selected ?? null;
}

function projectedFact(node, key) {
  return scalar(keyOf(node, key) ?? keyOf(keyOf(node, 'fields'), key));
}

function workflowEligible(node, catalog, declaration, category) {
  const projected = projectedFact(node, 'readyEligible');
  if (projected === false || (category && category !== 'unstarted' && category !== 'active')) return false;
  // A snapshot restored before the ontology was retained can still publish
  // the adapter's per-record eligibility. Missing facts never imply Ready.
  if (!catalog || (!catalog.types.size && !catalog.workflows.size)) {
    return projected === true && keyOf(declaration, 'archived') !== true;
  }
  if (!declaration || !category || keyOf(declaration, 'archived') === true) return false;
  const nativeKey = keyOf(node, 'typeKey');
  const typeNames = asArray(nativeKey ?? node?.['@type'] ?? keyOf(node, 'type'));
  for (const typeName of typeNames) {
    let type = catalog.types.get(typeName);
    if (!type && nativeKey == null) {
      const name = local(typeName);
      type = catalog.types.get(name);
      // Old legacy graphs did not retain the native key when deriving @type.
      if (!type && idOf(node)?.startsWith('plug://legacy/')) type = catalog.types.get(name.toLowerCase());
    }
    if (!type) continue;
    if (keyOf(type, 'archived') || keyOf(type, 'degraded') || (keyOf(type, 'readyEligible') ?? keyOf(type, 'ready_eligible')) === false) return false;
    const workflow = catalog.workflows.get(scalar(keyOf(type, 'workflow')));
    return Boolean(workflow && !keyOf(workflow, 'archived') && catalog.allowed.get(workflow).has(declaration));
  }
  return false;
}

function workflowStatus(node, statuses) {
  const status = String(projectedFact(node, 'status') ?? '');
  const declaration = statuses?.get(status);
  const category = String(scalar(keyOf(declaration, 'category')) ?? projectedFact(node, 'category') ?? projectedFact(node, 'statusCategory') ?? '').toLowerCase();
  const cls = String(projectedFact(node, 'cls') ?? projectedFact(node, 'lifecycle') ?? '').toLowerCase();
  let terminalLifecycle = null;
  if (category === 'completed') terminalLifecycle = 'done';
  else if (category === 'done') {
    const outcome = scalar(keyOf(declaration, 'outcome')) ?? projectedFact(node, 'outcome');
    terminalLifecycle = (outcome ? outcome !== 'success' : cls === 'canceled') ? 'canceled' : 'done';
  } else if (category === 'canceled' || category === 'cancelled') terminalLifecycle = 'canceled';
  else if (!category && ['done', 'canceled'].includes(cls)) terminalLifecycle = cls;
  return { status, declaration, category, cls, terminalLifecycle };
}

export function isTerminalInScope(node, domain, index, scopeId) {
  const workspaceOntology = scalar(keyOf(node, 'ontology'));
  const facts = index.typed && keyOf(node, 'scopedFacts')?.[scopeId];
  // The scoped index replaces the compact ontology property. Parent and
  // blocker projections have no bearing on whether the status is terminal.
  const ontology = facts && !Object.hasOwn(node, 'ontology')
    ? scalar(keyOf(facts, 'ontology') ?? null) : workspaceOntology;
  const cached = ontology === workspaceOntology && index.lifecycleCache.get(idOf(node));
  if (cached) return cached.terminal;
  const catalog = effectiveCatalog(node, domain, index, ontology);
  return workflowStatus(node, catalog?.statuses).terminalLifecycle !== null;
}

function deriveLifecycleUncached(node, ontology = {}, index = null) {
  const catalog = ontology instanceof Map ? null : effectiveCatalog(node, ontology, index || graphIndex(ontology));
  const { status, declaration, category, cls, terminalLifecycle } = workflowStatus(node, ontology instanceof Map ? ontology : catalog?.statuses);
  const explicitMarked = projectedFact(node, 'markedBlocked');
  const markedBlocked = explicitMarked === true || (explicitMarked == null && status === 'blocked' && category === 'wip' && cls === 'working');
  const effective = index?.typed ? [] : asArray(projectedFact(node, 'blockedBy')).filter(Boolean);
  const blockedHidden = Number(projectedFact(node, 'blockedHidden')) || 0;
  const blockingEdges = index ? effectiveEdges(index, idOf(node), true) : [];
  const blocked = effective.length > 0 || blockingEdges.length > 0 || blockedHidden > 0 || markedBlocked || category === 'blocked' || (!category && cls === 'blocked');
  const recordedWorking = !markedBlocked && (category ? ['started', 'wip', 'in_progress', 'in-progress'].includes(category) : cls === 'working');
  let lifecycle = terminalLifecycle;
  if (!lifecycle) {
    if (['backlog', 'frozen', 'deferred'].includes(category) || (!category && cls === 'frozen')) lifecycle = 'deferred';
    else if (blocked) lifecycle = 'blocked';
    else if (recordedWorking) lifecycle = 'working';
    else lifecycle = 'todo';
  }
  const result = {
    lifecycle, category: category || null, status: status || null, blocked, blockedHidden, markedBlocked, recordedWorking,
    terminal: terminalLifecycle !== null,
    readyEligible: workflowEligible(node, catalog, declaration, category),
  };
  if (index) {
    result.effectiveBlockers = blockingEdges;
    result.holdingUp = effectiveEdges(index, idOf(node), false);
  }
  return result;
}

// Lifecycle is requested by filters, rows, counts, rollups, and groups. It
// is immutable for a graph index, so cache the result for the duration of a
// compile instead of rescanning incoming edges on every request.
export function deriveLifecycle(node, ontology = {}, index = null) {
  if (!node || !index) return deriveLifecycleUncached(node, ontology, index);
  const id = idOf(node);
  if (!id) return deriveLifecycleUncached(node, ontology, index);
  if (!index.lifecycleCache) index.lifecycleCache = new Map();
  if (index.lifecycleCache.has(id)) return index.lifecycleCache.get(id);
  const result = deriveLifecycleUncached(node, ontology, index);
  index.lifecycleCache.set(id, result);
  return result;
}

const EFFECTIVE_RELATIONS = new Set(['blocks', 'conditional-blocks', 'waits-for']);
const PARENT_RELATIONS = new Set(['parent-child', 'parent', 'child', 'sub-issue', 'subissues']);
function isEffectiveEdge(edge, typed) {
  if (!edge.derived) return false;
  if (!typed) return EFFECTIVE_RELATIONS.has(local(edge.relation));
  return keyOf(edge.raw, 'membership') !== true && keyOf(edge.raw, 'source') === 'bead.blocked' &&
    EFFECTIVE_RELATIONS.has(edge.kind);
}

function isProjectedParentEdge(edge) {
  return keyOf(edge.raw, 'membership') !== true && keyOf(edge.raw, 'source') === 'history.query.parent' &&
    edge.kind === 'parent-child';
}

function isProjectedRecordEdge(edge) {
  return isEffectiveEdge(edge, true) || isProjectedParentEdge(edge) ||
    (keyOf(edge.raw, 'membership') !== true && keyOf(edge.raw, 'source') === 'history.query.link');
}

function matchesRelation(edge, relation, index) {
  if (index?.typed && relation === 'parent-child') return isProjectedParentEdge(edge);
  return relationName(edge.relation) === relation;
}

function effectiveEdges(index, id, incoming) {
  const adjacency = incoming ? index.blockers : index.dependents;
  if (adjacency) return adjacency.get(id) || [];
  // Exported helpers also accept caller-provided legacy indexes.
  return ((incoming ? index.incoming : index.outgoing).get(id) || []).filter(edge => isEffectiveEdge(edge, index.typed));
}

// Incoming is relative to the node being examined. Effective dependencies
// are a derived projection; a custom relation uses its explicit edge index.
function dependencyEdges(index, id, relation, incoming) {
  if (relation === 'effective-blocker') return effectiveEdges(index, id, incoming);
  const adjacent = (incoming ? index.incoming : index.outgoing).get(id) || [];
  return adjacent.filter(edge => matchesRelation(edge, relation, index));
}

function downstreamNodes(rootId, index, domain, relation = 'effective-blocker', incoming = false) {
  if (!rootId || !index) return [];
  if (!index.downstreamCache) index.downstreamCache = new Map();
  const cacheKey = JSON.stringify([rootId, relation, incoming]);
  if (index.downstreamCache.has(cacheKey)) return index.downstreamCache.get(cacheKey);
  const seen = new Set();
  const stack = [rootId];
  while (stack.length) {
    const current = stack.pop();
    for (const edge of dependencyEdges(index, current, relation, incoming)) {
      const id = incoming ? edge.source : edge.target;
      const child = index.byId.get(id);
      if (!child || id === rootId || seen.has(id) || deriveLifecycle(child, domain || {}, index).terminal) continue;
      seen.add(id);
      stack.push(id);
    }
  }
  const result = [...seen].map(id => index.byId.get(id)).filter(Boolean);
  index.downstreamCache.set(cacheKey, result);
  return result;
}

function fieldValueUncached(node, field, ctx) {
  const rawName = local(field || '');
  const name = rawName.replace(/^derived[/.]/, '');
  const lifecycle = () => deriveLifecycle(node, ctx?.domain || {}, ctx?.index);
  if (name === '@id' || name === 'id') return idOf(node);
  if (name === 'recordId') return deepGet(node, 'fields.id') ?? idOf(node);
  if (name === 'type') return typeNames(node)[0];
  if (name === 'lifecycle' || name === 'derivedLifecycle') return lifecycle().lifecycle;
  if (name === 'lifecycleRank') return ({ blocked: 1, working: 2, todo: 3, deferred: 4, done: 5, canceled: 6 })[lifecycle().lifecycle] || 99;
  if (name === 'open') return !lifecycle().terminal;
  if (name === 'blocked') return lifecycle().blocked;
  if (name === 'blockedHidden') return lifecycle().blockedHidden;
  if (name === 'effectiveBlocked') {
    // A marked `blocked` status is a ledger hygiene problem.  It is not an
    // effective dependency until Plug supplies a blocker edge.  Keep this
    // distinction available to filters such as Needs-you cleanup and Ready.
    return Boolean((lifecycle().effectiveBlockers || []).length || lifecycle().blockedHidden > 0 ||
      (!ctx?.index?.typed && asArray(node?.blockedBy || deepGet(node, 'fields.blockedBy')).length));
  }
  if (name === 'markedBlocked') return lifecycle().markedBlocked;
  if (name === 'deferred' || name === 'frozen') return lifecycle().lifecycle === 'deferred';
  if (name === 'todo') return lifecycle().lifecycle === 'todo';
  if (name === 'canceled') return lifecycle().lifecycle === 'canceled';
  if (name === 'done') return lifecycle().lifecycle === 'done';
  if (name === 'inProgress' || name === 'recordedWorking') return lifecycle().recordedWorking;
  if (name === 'working') return lifecycle().lifecycle === 'working';
  if (name === 'stalled') {
    if (!lifecycle().recordedWorking || lifecycle().lifecycle !== 'working') return false;
    const activity = fieldValue(node, 'lastActivity', ctx) || fieldValue(node, 'updatedAt', ctx);
    const at = activity ? Date.parse(String(activity)) : NaN;
    const now = Date.parse(String(ctx?.now || new Date().toISOString()));
    return !Number.isFinite(at) || (Number.isFinite(now) && now - at > 7 * 86400000);
  }
  if (name === 'hasOpenChildren') {
    const index = ctx?.index;
    return Boolean(index && (index.outgoing.get(idOf(node)) || []).some(edge => {
      const childEdge = index.typed ? isProjectedParentEdge(edge) : PARENT_RELATIONS.has(local(edge.relation).toLowerCase());
      if (!childEdge) return false;
      const child = index.byId.get(edge.target);
      return child && !deriveLifecycle(child, ctx?.domain || {}, index).terminal;
    }));
  }
  if (name === 'readyEligible') return lifecycle().readyEligible;
  if (name === 'ready') return lifecycle().lifecycle === 'todo' && !lifecycle().blocked && fieldValue(node, 'readyEligible', ctx) && !truthy(deepGet(node, 'template') ?? deepGet(node, 'fields.template')) && !fieldValue(node, 'hasOpenChildren', ctx);
  if (name === 'visible') return !truthy(deepGet(node, 'template') ?? deepGet(node, 'fields.template'));
  if (name === 'downstreamCount') return downstreamNodes(idOf(node), ctx?.index, ctx?.domain).length;
  if (name === 'directCount') {
    if (!ctx?.directCounts && ctx?.directCandidates) ctx.directCounts = directBlockerCounts(ctx.directCandidates, ctx.index);
    return ctx?.directCounts?.get(idOf(node)) || 0;
  }
  if (name === 'externalBlockers') return lifecycle().effectiveBlockers || [];
  if (name === 'progress') {
    const index = ctx?.index;
    const children = (index?.outgoing.get(idOf(node)) || [])
      .filter(edge => index.typed ? isProjectedParentEdge(edge) : PARENT_RELATIONS.has(local(edge.relation)))
      .map(edge => index.byId.get(edge.target)).filter(Boolean);
    return children.length ? children.filter(child => deriveLifecycle(child, ctx?.domain || {}, index).terminal).length / children.length : null;
  }
  if (name === 'labelNamespace') return asArray(deepGet(node, 'labels')).map(label => String(label).split(':')[0]);
  if (rawName.startsWith('derived.') || rawName.startsWith('derived/')) return deepGet({ derived: deriveLifecycle(node, ctx?.domain || {}, ctx?.index) }, `derived.${name}`);
  const normalized = String(field || '').replace(/^([a-z]+:)/i, '');
  return deepGet(node, normalized) ?? (normalized.startsWith('fields.') ? deepGet(node, normalized.slice(7)) : undefined) ?? deepGet(node, `fields.${normalized}`) ?? deepGet(node, `properties.${normalized}`);
}

function recordRelationField(field, index) {
  if (!index?.typed) return null;
  const name = local(field).replace(/^fields\./, '');
  return name === 'parent' || name === 'blockedBy' ? name : null;
}

function recordRelationValue(node, field, index) {
  const id = idOf(node);
  if (field === 'blockedBy') {
    return [...new Set(effectiveEdges(index, id, true).map(edge => edge.source))].map(id => ({ '@id': id }));
  }
  const parents = new Set((index.incoming.get(id) || []).filter(isProjectedParentEdge).map(edge => edge.source));
  if (parents.size === 1) return { '@id': parents.values().next().value };
}

function fieldValue(node, field, ctx) {
  const relation = recordRelationField(field, ctx?.index);
  if (relation) return scalar(recordRelationValue(node, relation, ctx.index));
  // A compact domain path addresses the projected field directly. Most cells
  // and sort keys are either top-level pl: terms or keys of pl:fields.
  if (field?.startsWith('pl:') && node) {
    if (node[field] !== undefined) return scalar(node[field]);
    if (field.startsWith('pl:fields.')) {
      const fields = node['pl:fields'] || node.fields;
      const name = field.slice(10);
      if (fields && Object.hasOwn(fields, name)) return scalar(fields[name]);
    }
  }
  const index = ctx?.index;
  if (!node || !index) return fieldValueUncached(node, field, ctx);
  // These two values belong to a view scope or clock, not to the domain revision.
  if (field?.endsWith('directCount') || field?.endsWith('stalled')) return fieldValueUncached(node, field, ctx);
  if (!index.fieldCache) index.fieldCache = new WeakMap();
  let fields = index.fieldCache.get(node);
  if (!fields) {
    fields = Object.create(null);
    index.fieldCache.set(node, fields);
  }
  if (field in fields) return fields[field];
  const value = fieldValueUncached(node, field, ctx);
  fields[field] = value;
  return value;
}

// Queries compare references by ID. A presentation cell retains the reference
// object so any widget can resolve its target without treating strings as links.
function cellValue(node, field, ctx) {
  const relation = recordRelationField(field, ctx?.index);
  if (relation) return recordRelationValue(node, relation, ctx.index);
  if (!node || !field || field.startsWith('ui:') || DERIVED_FIELDS.has(field)) return fieldValue(node, field, ctx);
  let value = node[field];
  if (value === undefined && field.startsWith('pl:fields.')) value = node['pl:fields']?.[field.slice(10)];
  if (value === undefined) {
    const name = field.replace(/^([a-z]+:)/i, '');
    value = rawPath(node, name) ?? (name.startsWith('fields.') ? rawPath(node, name.slice(7)) : rawPath(node, 'fields.' + name))
      ?? rawPath(node, 'properties.' + name);
  }
  if (value === undefined) return fieldValue(node, field, ctx);
  return value && typeof value === 'object' && '@value' in value ? value['@value'] : value;
}

// Compile each JSON-LD expression once per UI revision. Repeated row evaluations
// use the selected operation directly and still bind parameters and time per request.
const predicateCache = new WeakMap();
const always = () => true;
const never = () => false;

function filterPredicate(expression) {
  if (expression === false) return never;
  if (expression === true || expression == null || expression === '') return always;
  if (typeof expression === 'string') {
    const text = expression.trim();
    const parameter = text.match(/^\$([\w.-]+)$/);
    if (parameter) return (_, ctx) => truthy(parameterValue(ctx, parameter[1]));
    const match = text.match(/^([\w:.-]+)\s*(==|!=|>=|<=|>|<|contains|startsWith|in)?\s*(.*?)$/);
    if (!match) return always;
    const [, field, op = 'truthy', raw] = match;
    const wanted = raw.replace(/^['"]|['"]$/g, '');
    return (node, ctx) => compare(fieldValue(node, field, ctx), op, wanted, ctx);
  }
  if (typeof expression !== 'object') return always;
  let predicate = predicateCache.get(expression);
  if (!predicate) {
    predicate = objectPredicate(expression);
    predicateCache.set(expression, predicate);
  }
  return predicate;
}

function objectPredicate(expression) {
  const all = Array.isArray(expression) ? expression : keyOf(expression, 'all') ?? keyOf(expression, 'and');
  if (all) {
    const predicates = asArray(all).map(filterPredicate);
    return (node, ctx) => predicates.every(test => test(node, ctx));
  }
  const any = keyOf(expression, 'any') ?? keyOf(expression, 'or');
  if (any) {
    const predicates = asArray(any).map(filterPredicate);
    return (node, ctx) => predicates.some(test => test(node, ctx));
  }
  const not = keyOf(expression, 'not');
  if (not !== undefined) {
    const predicate = filterPredicate(not);
    return (node, ctx) => !predicate(node, ctx);
  }
  const edge = keyOf(expression, 'edge');
  if (edge) {
    const relation = relationName(typeof edge === 'object' ? idOf(edge) || edge.kind || edge.relation : edge);
    const hasChildren = keyOf(expression, 'hasChildren') ?? true;
    return (node, ctx) => (ctx.index?.outgoing.get(idOf(node)) || []).some(e =>
      matchesRelation(e, relation, ctx.index) || (!ctx.index.typed && relation === 'parent-child' && relationName(e.relation) === 'parent')
    ) === Boolean(hasChildren);
  }
  const field = keyOf(expression, 'field') || keyOf(expression, 'path') || keyOf(expression, 'property') || keyOf(expression, 'derived');
  const namespace = keyOf(expression, 'labelNamespace');
  const read = namespace
    ? (node, ctx) => namespacedLabels(fieldValue(node, field, ctx), namespace).map(value => value.toLowerCase())
    : (node, ctx) => fieldValue(node, field, ctx);
  const within = keyOf(expression, 'withinDays');
  if (within !== undefined) {
    const window = Number(typeof within === 'object' ? within.days ?? within.value : within) * 86400000;
    return (node, ctx) => Math.abs((ctx.now ? Date.parse(ctx.now) : Date.now()) - Date.parse(read(node, ctx))) <= window;
  }
  const exists = keyOf(expression, 'exists');
  if (exists != null) return (node, ctx) => Boolean(exists) === truthy(read(node, ctx));
  const literal = keyOf(expression, 'equals') ?? keyOf(expression, 'eq');
  if (namespace && literal !== undefined) {
    return (node, ctx) => {
      const value = typeof literal === 'string' && literal.startsWith('$') ? parameterValue(ctx, literal.slice(1)) : literal;
      return read(node, ctx).includes(String(value ?? '').trim().toLowerCase());
    };
  }
  for (const [name, op] of Object.entries(FIELD_OPERATORS)) {
    const value = keyOf(expression, name);
    if (value !== undefined) return (node, ctx) => compare(read(node, ctx), op, value, ctx);
  }
  for (const name of ['in', 'notIn']) {
    const value = keyOf(expression, name);
    if (value !== undefined) {
      const choices = asArray(value);
      return (node, ctx) => {
        const actual = read(node, ctx);
        return choices.some(choice => compare(actual, '==', choice, ctx)) === (name === 'in');
      };
    }
  }
  const template = keyOf(expression, 'containsTemplate');
  if (template !== undefined) return (node, ctx) => compare(read(node, ctx), 'contains',
    String(template).replace(/\{([^}]+)\}/g, (_, key) => parameterValue(ctx, key) ?? ''), ctx);
  const op = keyOf(expression, 'op'), value = keyOf(expression, 'value');
  if (op || value !== undefined) return (node, ctx) => compare(read(node, ctx), FIELD_OPERATORS[op] || op || '==', value, ctx);
  return field ? (node, ctx) => truthy(read(node, ctx)) : always;
}

const FIELD_OPERATORS = Object.freeze({
  eqFolded: 'eqFolded',
  equals: '==', eq: '==', notEquals: '!=', neq: '!=', contains: 'contains',
  containsPrefix: 'startsWith', lte: '<=', gte: '>=', lt: '<', gt: '>',
});

export function evalFilter(expression, node, ctx = {}) {
  return filterPredicate(expression)(node, ctx);
}

function compare(actual, op, wanted, ctx) {
  const right = wanted && typeof wanted === 'string' && wanted.startsWith('$') ? ctx.params?.[wanted.slice(1)] ?? ctx[wanted.slice(1)] : scalar(wanted);
  const values = Array.isArray(actual) ? actual : [actual];
  if (op === 'truthy') return truthy(actual);
  if (op === 'eqFolded') return typeof right === 'string' && values.some(value => typeof value === 'string' && value.toLowerCase() === right.toLowerCase());
  if (op === '!=') return values.every(value => !same(value, right));
  if (op === 'contains') return values.some(value => String(value ?? '').toLowerCase().includes(String(right ?? '').toLowerCase()));
  if (op === 'startsWith') return values.some(value => String(value ?? '').startsWith(String(right ?? '')));
  if (op === 'in') return asArray(right).some(item => values.some(value => same(value, item)));
  return values.some(value => {
    if (op === '==') return same(value, right);
    if (value == null || right == null) return false;
    const a = Number(value), b = Number(right);
    if (Number.isFinite(a) && Number.isFinite(b)) return op === '>' ? a > b : op === '>=' ? a >= b : op === '<' ? a < b : op === '<=' ? a <= b : false;
    return op === '>' ? String(value) > String(right) : op === '>=' ? String(value) >= String(right) : op === '<' ? String(value) < String(right) : op === '<=' ? String(value) <= String(right) : false;
  });
}

function sortRules(specs) {
  return asArray(specs).map(spec => {
    if (typeof spec === 'string') return { field: spec.replace(/^-/, ''), direction: spec.startsWith('-') ? 'desc' : 'asc' };
    return { field: keyOf(spec, 'field') || keyOf(spec, 'by') || keyOf(spec, 'path') || keyOf(spec, 'property'),
      direction: String(keyOf(spec, 'direction') || keyOf(spec, 'order') || 'asc').toLowerCase() };
  });
}

export function compareRecordIds(a, b) {
  if (a === b) return 0;
  return a.localeCompare(b) || (a < b ? -1 : 1);
}

function compareKeys(left, right, rules) {
  for (let i = 0; i < rules.length; i++) {
    const a = left[i], b = right[i];
    if (same(a, b) || (a == null && b == null)) continue;
    if (a == null || b == null) return a == null ? 1 : -1;
    let result;
    if (local(rules[i].field).replace(/^derived[/.]/, '') === 'recordId') result = compareRecordIds(String(a), String(b));
    else if (typeof a === 'number' && typeof b === 'number') result = a - b;
    else result = String(a).localeCompare(String(b));
    return rules[i].direction === 'desc' ? -result : result;
  }
  return 0;
}

export function sortNodes(nodes, specs = [], ctx = {}) {
  const rules = sortRules(specs).filter(rule => rule.field);
  if (!rules.length) return [...nodes];
  return nodes.map(node => ({ node, keys: rules.map(rule => fieldValue(node, rule.field, ctx)) }))
    .sort((left, right) => compareKeys(left.keys, right.keys, rules)).map(item => item.node);
}

const groupCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function namespacedLabels(values, namespace) {
  const prefix = namespace.toLowerCase() + ':';
  return asArray(values).filter(label => typeof label === 'string' && label.toLowerCase().startsWith(prefix))
    .map(label => label.slice(prefix.length).trim()).filter(Boolean);
}

function groupingField(spec) {
  return typeof spec === 'string' ? spec : keyOf(spec, 'field') || keyOf(spec, 'by') ||
    keyOf(spec, 'path') || keyOf(spec, 'property') || keyOf(spec, 'derived');
}

function groupingRelation(spec, field = groupingField(spec)) {
  const ref = scalar(keyOf(spec, 'relation')) || (typeof field === 'string' && /(?:^|[:#])edges?[./]/.test(field) ? field : null);
  return typeof ref === 'string' && ref.trim() ? relationName(ref.trim()) : null;
}

function groupKind(spec) {
  if (!spec) return null;
  const field = groupingField(spec);
  if (groupingRelation(spec, field)) return 'relation';
  if (/^(ns|label):/i.test(field)) return 'label-namespace';
  if (['lifecycle', 'derivedLifecycle', 'derived/lifecycle', 'derived.lifecycle'].includes(local(field))) return 'lifecycle';
  return 'field';
}

export function groupNodes(nodes, spec, ctx = {}) {
  if (!spec) return [{ key: '', label: '', kind: null, count: nodes.length, nodes }];
  const parameter = groupParameterName(spec, ctx);
  let field = groupingField(spec);
  if (parameter) {
    field = parameterValue(ctx, parameter);
    // Support the original string-valued selection when no option is supplied.
    if (field === 'status') field = 'lifecycle';
  }
  if (typeof field === 'string' && field.startsWith('$')) field = parameterValue(ctx, field.slice(1));
  const relation = groupingRelation(spec, field);
  const kind = groupKind(parameter ? field : spec);
  const namespace = typeof field === 'string' && /^(ns|label):/i.test(field) ? field.slice(field.indexOf(':') + 1) : null;
  const direction = keyOf(spec, 'direction') || (relation === 'effective-blocker' ? 'in' : 'both');
  const emptyLabel = keyOf(spec, 'emptyLabel') || (namespace ? 'No ' + namespace : '(none)');
  const valueLabels = keyOf(spec, 'valueLabels') || {};
  const groups = new Map();
  function add(key, label, node, target = null) {
    if (!groups.has(key)) groups.set(key, { key, label, kind, node: target, nodes: [] });
    groups.get(key).nodes.push(node);
  }
  for (const node of nodes) {
    let values;
    if (relation) {
      const refs = new Set();
      const collect = (edges, endpoint) => {
        for (const edge of edges || []) {
          const matches = relation === 'effective-blocker'
            ? (ctx.index.typed ? isEffectiveEdge(edge, true) : edge.derived && EFFECTIVE_RELATIONS.has(relationName(edge.relation)))
            : relation === 'scope' && ctx.index.typed
              ? isMembershipEdge(edge, ctx.index)
              : matchesRelation(edge, relation, ctx.index);
          if (matches) refs.add(edge[endpoint]);
        }
      };
      if (direction !== 'out' && direction !== 'outgoing') collect(ctx.index?.incoming?.get(idOf(node)), 'source');
      if (direction !== 'in' && direction !== 'incoming') collect(ctx.index?.outgoing?.get(idOf(node)), 'target');
      values = [...refs];
    } else if (namespace) {
      // Each row belongs to a single namespace group, including multi-valued labels.
      values = namespacedLabels(fieldValue(node, 'labels', ctx), namespace).slice(0, 1);
    } else {
      values = asArray(cellValue(node, field, ctx));
    }
    if (!values.length) add('@missing', emptyLabel, node);
    const seenKeys = new Set();
    for (const value of values) {
      const key = String(scalar(value));
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const target = (relation || value?.['@id']) ? ctx.index?.byId?.get(key) : null;
      const label = target ? fieldValue(target, 'title', ctx) : valueLabels[key];
      add(key, label || key, node, target || null);
    }
  }
  const result = [...groups.values()].map(group => ({ ...group, count: group.nodes.length }));
  const order = asArray(keyOf(spec, 'order'));
  const rank = key => {
    if (key === '@missing') return order.length + 1;
    const position = order.indexOf(key);
    return position < 0 ? order.length : position;
  };
  return result.sort((a, b) => rank(a.key) - rank(b.key) || groupCollator.compare(a.key, b.key));
}

function sourceTypes(view) { return asArray(view.sourceTypes || view.source || view['ui:source'] || view['ui:sourceType'] || view.type).map(item => local(typeof item === 'object' ? item['@id'] || item.id || item.type || item['@type'] : item)).filter(Boolean); }
function typeMatches(nodeTypes, wanted) {
  const expected = String(wanted || '').toLowerCase();
  return nodeTypes.some(type => String(type).toLowerCase() === expected);
}
function viewKey(view) { const raw = String(view['@id'] || view.id || view.name || ''); const match = raw.match(/(?:^|:)view[/:](.+)$/i) || raw.match(/(?:^|\/)view[/:](.+)$/i); return (match ? match[1].replace(/[/:]+/g, '-') : local(raw.replace(/^.*[#/]/, ''))) || 'view'; }
function fieldDeclarations(view) { return asArray(view.columns || view['ui:columns'] || view.fields || view['ui:fields']).map(column => typeof column === 'string' ? { field: column } : column); }
const columnField = column => column.field || column['ui:field'] || column.path || column.property || column.name;
const humanField = field => {
  const name = local(field || '').replace(/^@/, '').replace(/[._/-]+/g, ' ').trim();
  return name ? name.replace(/\b\w/g, letter => letter.toUpperCase()) : '';
};
const bareWidget = value => local(value || 'text').replace(/^ui[./]/i, '');
function presentationFor(field, ctx = {}) {
  const key = String(field || '').toLowerCase();
  const localKey = local(field || '').toLowerCase();
  return (ctx.presentations || []).find(p => String(p.field || '').toLowerCase() === key || String(local(p.field) || '').toLowerCase() === localKey) || null;
}
function cellsFor(node, view, ctx) {
  // All rows of this view use the same column declarations and widgets.
  if (!ctx.cellColumns) {
    ctx.cellColumns = fieldDeclarations(view).map(column => {
      const field = columnField(column);
      const presentation = presentationFor(field, ctx);
      const widget = bareWidget(column.widget || column.presentation || column['ui:widget'] || presentation?.widget || 'text');
      const label = column.label || column.title || column['ui:label'] || presentation?.label || humanField(field);
      return { field, widget, label, override: column.display, tone: column.tone || null };
    });
  }
  return ctx.cellColumns.map(({ field, widget, label, override, tone }) => {
    const raw = cellValue(node, field, ctx);
    return { field, widget, label, raw, display: override || display(raw), tone };
  });
}

const DERIVED_FIELDS = new Set(['id', 'recordId', 'type', 'lifecycle', 'derivedLifecycle', 'open', 'blocked', 'effectiveBlocked', 'blockedHidden', 'markedBlocked', 'deferred', 'frozen', 'todo', 'done', 'canceled', 'inProgress', 'recordedWorking', 'working', 'stalled', 'hasOpenChildren', 'ready', 'readyEligible', 'visible', 'downstreamCount', 'directCount', 'externalBlockers', 'progress', 'labelNamespace', 'lifecycleRank']);
const FILTER_KEYS = new Set(['all', 'and', 'any', 'or', 'not', 'edge', 'hasChildren', 'field', 'path', 'property', 'derived', 'labelNamespace', 'exists', 'eq', 'eqFolded', 'neq', 'in', 'notIn', 'contains', 'containsPrefix', 'containsTemplate', 'withinDays', 'lte', 'gte', 'lt', 'gt', 'op', 'value']);
const FILTER_OPERATORS = new Set(['==', '!=', '<=', '>=', '<', '>', 'lte', 'gte', 'lt', 'gt', 'truthy', 'contains', 'startsWith', 'in']);
const CORE_FIELDS = new Set(['@id', '@type', 'id', 'type', 'status', 'scope', 'parent']);
const validationCatalogs = new WeakMap();

function validationCatalog(index, ontology) {
  if (validationCatalogs.has(index)) return validationCatalogs.get(index);
  const catalog = new Map();
  function schemaFor(type) {
    const key = local(type).toLowerCase();
    if (!catalog.has(key)) catalog.set(key, { declared: new Set(), observed: new Map(), records: [] });
    return catalog.get(key);
  }
  for (const [type, records] of index.byType) schemaFor(type).records.push(records);
  // Multiple scopes can declare different fields on the same type. The
  // ontology map also retains each scoped declaration by its distinct IRI.
  for (const declaration of new Set(ontology.values())) {
    const name = keyOf(declaration, 'name') || keyOf(declaration, 'label') || idOf(declaration);
    if (!name) continue;
    const schema = schemaFor(name);
    const fields = declaration.fields || keyOf(declaration, 'fields') || keyOf(declaration, 'properties');
    if (fields && !Array.isArray(fields)) {
      for (const field of Object.keys(fields)) schema.declared.add(local(field));
    } else {
      for (const ref of asArray(fields)) {
        const definition = index.byId.get(idOf(ref) || ref) || ref;
        const field = keyOf(definition, 'name') || keyOf(definition, 'label') || local(idOf(definition) || definition);
        schema.declared.add(field);
      }
    }
  }
  validationCatalogs.set(index, catalog);
  return catalog;
}

function hasSchemaField(schema, name) {
  if (schema.declared.has(name)) return true;
  if (!schema.observed.has(name)) {
    // A present null value declares an observed path just as an ordinary
    // value does. Consult only records of the selected type.
    const present = schema.records.some(records => records.some(node =>
      deepGet(node, name) !== undefined ||
      deepGet(node, 'fields.' + name) !== undefined ||
      deepGet(node, 'properties.' + name) !== undefined));
    schema.observed.set(name, present);
  }
  return schema.observed.get(name);
}

function validateFieldRef(field, ctx, path, derived = false) {
  if (typeof field !== 'string' || !field) {
    ctx.error('missing_field', path, field, 'Expected a field path');
    return;
  }
  const term = local(field);
  if (field.startsWith('$')) return;
  if (derived || /^derived[/.]/.test(term)) {
    if (DERIVED_FIELDS.has(term.replace(/^derived[/.]/, ''))) return;
  } else {
    if (CORE_FIELDS.has(term) || (!field.includes(':') && DERIVED_FIELDS.has(term))) return;
    const name = term.replace(/^(fields|properties)\./, '');
    if (ctx.schemas.some(schema => hasSchemaField(schema, name))) return;
  }
  ctx.error('unknown_field', path, field, 'Unknown field ' + field + ' on ' + (ctx.types.join(', ') || 'source nodes'));
}

function validateFilter(expression, ctx, path) {
  if (typeof expression === 'string' && expression.trim()) {
    const text = expression.trim();
    if (text.startsWith('$')) return;
    const match = text.match(/^([\w@:.-]+)\s*(?:(==|!=|>=|<=|>|<|contains|startsWith|in)\s*(.*))?$/);
    if (match) validateFieldRef(match[1], ctx, path);
    else ctx.error('unknown_filter_operator', path, text, 'Invalid filter expression ' + text);
    return;
  }
  if (!expression || typeof expression !== 'object') return;
  if (Array.isArray(expression)) {
    expression.forEach((item, i) => validateFilter(item, ctx, path + '[' + i + ']'));
    return;
  }
  for (const [key, value] of Object.entries(expression)) {
    const term = local(key), location = path + '.' + key;
    if (key === '@id' || key === '@type') continue;
    // Preserve the evaluator's historical unprefixed equality aliases.
    if ((!FILTER_KEYS.has(term) && !['equals', 'notEquals'].includes(key)) ||
        (term === 'op' && !FILTER_OPERATORS.has(value))) {
      const operator = term === 'op' ? value : key;
      ctx.error('unknown_filter_operator', location, operator, 'Unknown filter operator ' + operator);
    } else if (['field', 'path', 'property', 'derived'].includes(term)) {
      validateFieldRef(value, ctx, location, term === 'derived');
    } else if (['all', 'and', 'any', 'or', 'not'].includes(term)) {
      validateFilter(value, ctx, location);
    }
  }
}

function validateDeclaration(declaration, ctx, prefix = '') {
  const fieldPath = spec => keyOf(spec, 'field') || keyOf(spec, 'path') || keyOf(spec, 'by') || keyOf(spec, 'property');
  const columns = keyOf(declaration, 'columns') || keyOf(declaration, 'fields');
  for (const [i, column] of asArray(columns).entries()) {
    const field = typeof column === 'string' ? column : fieldPath(column) || keyOf(column, 'name');
    validateFieldRef(field, ctx, prefix + 'columns[' + i + ']');
  }
  validateFilter(keyOf(declaration, 'filter'), ctx, prefix + 'filter');
  for (const [i, sort] of asArray(keyOf(declaration, 'sort')).entries()) {
    const field = typeof sort === 'string' ? sort.replace(/^-/, '') : fieldPath(sort);
    if (normalizeLayout(keyOf(declaration, 'layout')) === 'rollup' && ROLLUP_SORT_FIELDS.has(field)) continue;
    validateFieldRef(field, ctx, prefix + 'sort[' + i + ']');
  }
  const group = keyOf(declaration, 'groupBy');
  if (group) {
    const field = typeof group === 'string' ? group : fieldPath(group) || keyOf(group, 'derived') || idOf(group);
    const reference = typeof field === 'string' && /^(?:ui:(?:parameter|param)[/:]|(?:pl:)?edges?[./]|(?:ns|label):)/i.test(field);
    if (!reference && !groupParameterName(group, ctx) && !keyOf(group, 'relation')) {
      validateFieldRef(field, ctx, prefix + 'groupBy', Boolean(keyOf(group, 'derived')));
    }
  }
  for (const [i, section] of asArray(keyOf(declaration, 'sections')).entries()) {
    validateDeclaration(section, ctx, prefix + 'sections[' + i + '].');
  }
  for (const name of ['hideFilters', 'hiddenCounts']) {
    for (const [i, count] of asArray(keyOf(declaration, name)).entries()) {
      if (typeof count === 'object') validateFilter(keyOf(count, 'filter'), ctx, prefix + name + '[' + i + '].filter');
    }
  }
  for (const [i, option] of asArray(keyOf(declaration, 'groupOptions')).entries()) {
    if (typeof option === 'object') validateDeclaration(option, ctx, prefix + 'groupOptions[' + i + '].');
  }
  for (const [i, rule] of asArray(keyOf(declaration, 'reasonBy')).entries()) {
    validateFilter(keyOf(rule, 'filter') || keyOf(rule, 'when'), ctx, prefix + 'reasonBy[' + i + '].filter');
  }
}

function validationContext(view, index, ontology, error) {
  const types = sourceTypes(view);
  const catalog = validationCatalog(index, ontology);
  const schemas = types.length ? types.map(type => catalog.get(type.toLowerCase())).filter(Boolean) : [...catalog.values()];
  return { types, catalog, schemas, error };
}

const relationDeclarations = view => asArray(keyOf(view, 'relations') ?? keyOf(view, 'panels'));
const isRelationPanel = panel => typeof panel === 'string' ||
  (panel !== null && typeof panel === 'object' && !Array.isArray(panel));

function configForView(view, index, ontologyTypesMap, byUiId) {
  const errors = [];
  const error = (code, path, value, message) => errors.push({ code, view: viewKey(view), path, value, message });
  const ctx = validationContext(view, index, ontologyTypesMap, error);
  ctx.byUiId = byUiId;
  const { types, catalog } = ctx;
  const layout = normalizeLayout(keyOf(view, 'layout') || 'list');
  for (const [i, type] of types.entries()) {
    const derivedType = (typeMatches([type], 'Change') && layout === 'feed') || (typeMatches([type], 'Milestone') && ['rollup', 'node-page'].includes(layout));
    if (layout === 'ontology' && !typeMatches([type], 'Ontology')) {
      error('invalid_ontology_source', 'sourceType[' + i + ']', type, 'The ontology layout reads Ontology declarations');
    } else if (layout !== 'ontology' && !derivedType && ontologyTypesMap.size && !catalog.has(type.toLowerCase())) error('unknown_type', 'sourceType[' + i + ']', type, 'Unknown node type ' + type);
  }
  validateDeclaration(view, ctx);
  validateScopeSelectors(view, error);
  for (const [i, panel] of relationDeclarations(view).entries()) {
    const path = 'relations[' + i + ']';
    if (isRelationPanel(panel)) validateScopeSelectors(panel, error, path + '.');
    else error('invalid_relation_panel', path, panel, 'Expected a relation panel');
  }
  if (layout === 'bottleneck') validateBottleneck(view, ctx);
  if (layout === 'rollup') {
    const spec = keyOf(view, 'rollup') || {};
    for (const field of ['titleField', 'kindField', 'labelField', 'due']) {
      if (keyOf(spec, field) !== undefined) validateFieldRef(keyOf(spec, field), ctx, 'rollup.' + field);
    }
    validateFilter(keyOf(spec, 'headerFilter'), ctx, 'rollup.headerFilter');
    const memberView = refValue(keyOf(spec, 'memberView'));
    if (memberView && byUiId && !typeNames(byUiId.get(memberView)).includes('View')) {
      error('unknown_view', 'rollup.memberView', memberView, 'Unknown member view ' + memberView);
    }
  }
  const panel = keyOf(view, 'collectionPanel');
  if (panel !== undefined) {
    const panelTypes = panel && typeof panel === 'object' && !Array.isArray(panel) ? sourceTypes(panel) : [];
    if (!panelTypes.length) error('missing_type', 'collectionPanel.sourceType', panel, 'A collection panel requires a source type');
    for (const type of panelTypes) {
      if (!catalog.has(type.toLowerCase())) error('unknown_type', 'collectionPanel.sourceType', type, 'Unknown collection source type ' + type);
    }
    const source = { ...ctx, types: panelTypes, schemas: panelTypes.map(type => catalog.get(type.toLowerCase())).filter(Boolean) };
    for (const field of ['field', 'availableField']) {
      validateFieldRef(keyOf(panel, field), source, 'collectionPanel.' + field);
    }
    for (const field of ['titleField', 'detailField']) {
      if (typeof keyOf(panel, field) !== 'string' || !keyOf(panel, field)) {
        error('missing_field', 'collectionPanel.' + field, keyOf(panel, field), 'Expected a collection entry field path');
      }
    }
  }
  if (!['list', 'grouped-list', 'grouped', 'board', 'bottleneck', 'rollup', 'feed', 'node-page', 'ontology'].includes(layout)) error('unknown_layout', 'layout', layout, 'Unknown layout ' + layout);
  return errors;
}

function validateScopeSelectors(spec, error, prefix = '') {
  const invalid = (key, value, message) => error('unsupported_scope_selector', prefix + key, value, message);
  const properties = keyOf(spec, 'scopeProperties');
  if (properties !== undefined && (!properties || typeof properties !== 'object' || Array.isArray(properties) ||
      Object.values(properties).some(value => !['boolean', 'string', 'number'].includes(typeof value)))) {
    invalid('scopeProperties', properties, 'Scope properties require a mapping to scalar values.');
  }
  for (const key of ['scopeArchived', 'scopeNested']) {
    const value = keyOf(spec, key);
    if (value !== undefined && typeof value !== 'boolean') invalid(key, value, 'Expected a boolean.');
    else if (key === 'scopeNested' && value === true) invalid(key, value, 'Nested scope traversal is unsupported. Select direct members.');
  }
  const direction = keyOf(spec, 'scopeDirection');
  if (direction !== undefined && !['in', 'out', 'both'].includes(direction)) {
    invalid('scopeDirection', direction, 'Use in, out or both.');
  }
  const edges = keyOf(spec, 'scopeEdges');
  if (edges !== undefined && (!asArray(edges).length || asArray(edges).some(value => typeof scalar(value) !== 'string' || !scalar(value).trim()))) {
    invalid('scopeEdges', edges, 'Expected one or more edge kinds.');
  }
}

function reasonFor(declaration, node, ctx) {
  const direct = declaration?.reason ?? declaration?.['ui:reason'];
  const rules = declaration?.reasonBy || declaration?.['ui:reasonBy'] || direct?.rules || direct?.['ui:rules'];
  for (const rule of asArray(rules)) {
    const filter = rule.filter || rule['ui:filter'] || rule.when || rule['ui:when'];
    if (evalFilter(filter, node, ctx)) return rule.value || rule.reason || rule['ui:value'] || rule['ui:reason'] || null;
  }
  if (typeof direct === 'string') return direct;
  return direct?.default || direct?.['ui:default'] || null;
}

function directBlockerCounts(nodes, index) {
  const counts = new Map();
  for (const node of nodes) {
    const seen = new Set();
    for (const edge of effectiveEdges(index, idOf(node), true)) {
      if (seen.has(edge.source)) continue;
      seen.add(edge.source);
      counts.set(edge.source, (counts.get(edge.source) || 0) + 1);
    }
  }
  return counts;
}

function hiddenCountsFor(nodes, declaration, ctx) {
  const requested = declaration || [];
  const values = {};
  for (const item of asArray(requested)) {
    const key = typeof item === 'string' ? item : item.name || item.id || item['@id'] || item.category || item['ui:name'];
    const filter = typeof item === 'object' ? item.filter || item['ui:filter'] : { derived: item };
    if (!key) continue;
    values[key] = nodes.filter(node => evalFilter(filter, node, ctx)).length;
  }
  return values;
}

function viewParameterName(spec) {
  if (typeof spec !== 'string') return null;
  const match = spec.match(/(?:parameter|param)[/:]([^/]+)$/i);
  return match?.[1] || (local(spec).toLowerCase() === 'groupby' ? 'groupBy' : null);
}

function groupParameterName(spec, ctx) {
  const explicit = keyOf(spec, 'parameter');
  const ref = scalar(explicit ?? spec);
  const declaration = ctx.byUiId?.get(ref);
  if (declaration && typeNames(declaration).some(type => type.toLowerCase() === 'parameter')) {
    return keyOf(declaration, 'name') || local(idOf(declaration));
  }
  return viewParameterName(ref) || (typeof explicit === 'string' ? explicit : null);
}

function parameterValue(ctx, name) {
  return ctx.params?.[name] ?? ctx[name];
}

function viewGrouping(view, ctx) {
  const declared = keyOf(view, 'groupBy');
  const parameter = groupParameterName(declared, ctx);
  if (!parameter) return { spec: declared, parameter: null, value: null, options: [] };
  const fixed = keyOf(view, 'groupOptions');
  const parameterOptions = ctx.__parameterOptions?.[parameter] || [];
  const extraNamespaces = normalizeLayout(keyOf(view, 'layout')) === 'bottleneck' ? []
    : parameterOptions.filter(option => String(option.value).startsWith('ns:'));
  const choices = fixed ? [...asArray(fixed), ...extraNamespaces] : parameterOptions;
  const normalized = choices.filter(option => !keyOf(option, 'workspaceOnly') || !ctx.scopeNode).map(option => {
    const value = typeof option === 'string' ? option : keyOf(option, 'value');
    return { value, label: keyOf(option, 'label') || humanField(value), spec: keyOf(option, 'groupBy') || value, aliases: asArray(keyOf(option, 'aliases')) };
  });
  const selected = parameterValue(ctx, parameter);
  const find = value => normalized.find(option => option.value === value || option.aliases.includes(value));
  const choice = find(selected) || find(ctx.__parameterDefaults?.[parameter]) || normalized[0];
  const value = choice?.value ?? (choices.length ? null : selected ?? null);
  return { spec: choice?.spec ?? value, parameter, value, options: normalized.map(({ value, label }) => ({ value, label })) };
}

function applyVisibility(nodes, declarations, ctx) {
  if (!declarations?.length) return { nodes, hidden: undefined };
  const hidden = {};
  const excluded = new Set();
  for (const rule of declarations) {
    const name = keyOf(rule, 'name');
    hidden[name] = 0;
    if (parameterValue(ctx, keyOf(rule, 'unlessParameter'))) continue;
    const filter = keyOf(rule, 'filter');
    for (const node of nodes) {
      if (evalFilter(filter, node, ctx)) {
        hidden[name]++;
        excluded.add(node);
      }
    }
  }
  return { nodes: nodes.filter(node => !excluded.has(node)), hidden };
}

function sectionText(section, field, ctx) {
  const declared = keyOf(section, field) || '';
  const fallback = keyOf(section, field === 'title' ? 'fallbackTitle' : 'fallbackDescription');
  let missing = false;
  const text = declared.replace(/\{([\w.-]+)\}/g, (_, parameter) => {
    const value = parameterValue(ctx, parameter);
    if (!value) missing = true;
    return value || '';
  });
  const parameter = keyOf(section, 'textParameter');
  return fallback && (missing || (parameter && !parameterValue(ctx, parameter))) ? fallback : text;
}

function nodesForTypes(index, types) {
  if (!types.length) return index.nodes;
  const key = types.map(type => type.toLowerCase()).join('|');
  if (!index.sourceSets) index.sourceSets = new Map();
  if (index.sourceSets.has(key)) return index.sourceSets.get(key);
  const expected = new Set(types.map(type => type.toLowerCase()));
  const sources = [...index.byType].filter(([type]) => expected.has(type.toLowerCase())).map(([, records]) => records);
  // Keep domain order, including ties in declared sorts and multi-typed records.
  let matches = sources[0] || [];
  if (sources.length > 1) {
    const candidates = new Set(sources.flat());
    matches = index.nodes.filter(node => candidates.has(node));
  }
  index.sourceSets.set(key, matches);
  return matches;
}

function collectionPanel(spec, scope, ctx) {
  if (!spec) return null;
  const panel = {
    title: keyOf(spec, 'title') || '', complete: false, rows: [],
    emptyText: keyOf(spec, 'emptyText') || '', unknownText: keyOf(spec, 'unknownText') || '',
  };
  const freshness = keyOf(ctx.domain, 'freshness');
  if (freshness?.status !== 'live' || freshness.restored || freshness.error) return panel;

  const sources = nodesForTypes(ctx.index, sourceTypes(spec));
  const scopeId = idOf(scope) || scope;
  const selected = scopeId ? sources.filter(node => idOf(node) === scopeId) : sources;
  panel.complete = selected.length > 0;
  for (const node of selected) {
    const entries = fieldValue(node, keyOf(spec, 'field'), ctx);
    if (fieldValue(node, keyOf(spec, 'availableField'), ctx) !== true || !Array.isArray(entries)) {
      panel.complete = false;
      continue;
    }
    for (const entry of entries) {
      panel.rows.push({
        scopeNode: idOf(node),
        title: display(deepGet(entry, keyOf(spec, 'titleField'))),
        detail: asArray(deepGet(entry, keyOf(spec, 'detailField'))).map(value => idOf(value) || scalar(value)),
      });
    }
  }
  return panel;
}

export function buildViewModel(view, domain, params = {}) {
  let index = params.index || graphIndex(domain);
  const ontology = params.ontology || domain;
  const types = sourceTypes(view), errors = params.specErrors?.get(view) ?? configForView(view, index, ontologyTypes(domain), params.byUiId);
  const scope = view.scope || view['ui:scope'];
  const layout = normalizeLayout(keyOf(view, 'layout'));
  const model = {
    id: viewKey(view), '@id': idOf(view),
    title: keyOf(view, 'title') || keyOf(view, 'label') || view.name || viewKey(view),
    description: keyOf(view, 'description') || '', reason: keyOf(view, 'reason') || null,
    countKind: keyOf(view, 'countKind') || null, countSection: keyOf(view, 'countSection') || null,
    tile: Boolean(keyOf(view, 'tile')), opens: keyOf(view, 'opens') || null,
    opensPrefs: keyOf(view, 'opensPrefs') ?? null,
    layout, sourceTypes: types, scope: scope || 'workspace', configErrors: errors,
    count: null, countValue: null, visibleCount: null, empty: false,
    rows: [], groups: [], sections: [], headerSections: null, collectionPanel: null, columns: [],
    groupParameter: null, groupValue: null, groupKind: null, groupOptions: [], hiddenCounts: {},
    params: params.params || {},
  };
  if (errors.length) return model;
  const scopeRef = scalar(scope);
  const currentScope = scope === 'current' || local(scopeRef) === 'currentNode';
  const workspaceScope = !scope || scopeRef === params.workspaceId || local(scopeRef).toLowerCase() === 'workspace' ||
    typeNames(params.byUiId?.get(scopeRef) || index.byId.get(scopeRef)).some(type => type.toLowerCase() === 'workspace');
  const target = currentScope ? params.currentNode : workspaceScope ? params.scopeNode : scopeRef;
  const targetId = refValue(target) ?? target;
  if (targetId && index.typed && scopeKey(index.byId.get(targetId))) index = scopeIndex(domain, graphIndex(domain), targetId);
  let nodes = layout === 'ontology' ? ontologyDocuments(domain, index) : nodesForTypes(index, types);
  let scopedIds = null;
  if (target) {
    const scopeId = idOf(target) || target;
    const selectsChanges = types.length === 1 && typeMatches(types, 'Change') &&
      !['scopeEdges', 'scopeDirection', 'scopeProperties', 'scopeArchived', 'scopeNested']
        .some(key => keyOf(view, key) !== undefined);
    // An ontology's scope identifies the owner of schema metadata. It does
    // not imply that declarations are work records with membership edges.
    if (layout === 'ontology') scopedIds = new Set(nodes.filter(node => refValue(keyOf(node, 'scope')) === scopeId).map(idOf));
    else if (layout === 'node-page') scopedIds = new Set([scopeId]);
    else if ((layout === 'feed' || selectsChanges) && index.typed && scopeKey(index.byId.get(scopeId))) {
      // Change views, including list tiles, use the event's scope attribution.
      scopedIds = new Set(nodes.filter(event => eventScopes(event, index).includes(scopeId)).map(idOf));
    } else scopedIds = selectScopedIds(scopeId, view, index);
    if (!scopedIds) {
      model.configErrors = [{ code: 'unsupported_scope_selector', view: model.id, path: 'scopeNested',
        value: scopeId, message: 'Nested scope membership requires an authoritative closure. Set scopeNested to false to select direct members.' }];
      return model;
    }
    nodes = nodes.filter(node => scopedIds.has(idOf(node)));
  }
  const scopedCandidates = nodes;
  const ctx = { ...params, domain, index, ontology, directCandidates: nodes, scopedIds, target };
  const filter = keyOf(view, 'filter');
  const filteredNodes = filter ? nodes.filter(node => evalFilter(filter, node, ctx)) : nodes;
  const visibility = applyVisibility(filteredNodes, keyOf(view, 'hideFilters'), ctx);
  nodes = layout === 'rollup' ? visibility.nodes : sortNodes(visibility.nodes, keyOf(view, 'sort'), ctx);
  const grouping = viewGrouping(view, ctx);
  const rowById = new Map();
  // Exclusive sections select a small subset of the source. Materialize a
  // row on selection so the page and its groups contain the same records.
  function rowFor(node) {
    const id = idOf(node);
    let row = rowById.get(id);
    if (!row) {
      row = { id, type: typeNames(node)[0] || null, node, lifecycle: deriveLifecycle(node, ontology, index),
        reason: reasonFor(view, node, ctx), cells: cellsFor(node, view, ctx) };
      rowById.set(id, row);
    }
    return row;
  }
  const claimed = new Set();
  const sectionSpecs = asArray(keyOf(view, 'sections'));
  const headerSections = sectionSpecs.some(section => keyOf(section, 'summary')) ? [] : null;
  const sections = sectionSpecs.filter(section => {
    const parameter = keyOf(section, 'requiresParameter');
    return !parameter || parameterValue(ctx, parameter);
  }).map(section => {
    const exclusive = Boolean(keyOf(section, 'exclusive'));
    const available = exclusive ? nodes.filter(node => !claimed.has(idOf(node))) : nodes;
    const matches = available.filter(node => evalFilter(keyOf(section, 'filter'), node, ctx));
    if (exclusive) for (const node of matches) claimed.add(idOf(node));
    const sectionSort = keyOf(section, 'sort');
    const members = sectionSort ? sortNodes(matches, sectionSort, ctx) : matches;
    const sectionRows = members.map(node => {
      const row = rowFor(node);
      const sectionReason = reasonFor(section, node, ctx);
      // A node can occur in multiple non-exclusive sections. Keep the cached
      // base row immutable and give each occurrence its own section reason.
      // `none` is an explicit suppression token and must not fall back.
      return sectionReason == null ? row : { ...row, reason: sectionReason };
    });
    const summary = keyOf(section, 'summary');
    const id = idOf(section) || section.name;
    const title = sectionText(section, 'title', ctx) || keyOf(section, 'label') || section.name || '';
    if (summary === 'always' || (summary === 'nonempty' && members.length)) {
      headerSections.push({ id, title, count: members.length });
    }
    return {
      id, title,
      description: sectionText(section, 'description', ctx),
      reason: keyOf(section, 'reason') || null,
      limit: keyOf(section, 'limit') ?? null,
      collapsed: keyOf(section, 'collapsed') === true,
      hiddenCounts: hiddenCountsFor(available, keyOf(section, 'hiddenCounts'), ctx),
      count: members.length,
      rows: sectionRows,
      exclusive,
    };
  });
  const sectionRows = sections.length ? [...rowById.values()] : nodes.map(rowFor);
  if (sections.length) nodes = nodes.filter(node => rowById.has(idOf(node)));
  const groups = layout === 'bottleneck' ? [] : groupNodes(nodes, grouping.spec, ctx);
  const grouped = groups.map(group => ({ ...group, rows: group.nodes.map(node => rowById.get(idOf(node))) }));
  const result = {
    ...model,
    collectionPanel: collectionPanel(keyOf(view, 'collectionPanel'), target, ctx),
    count: sectionRows.length,
    visibleCount: sectionRows.length,
    rows: sectionRows,
    groups: grouped,
    sections,
    headerSections,
    groupParameter: grouping.parameter,
    groupValue: grouping.value,
    groupKind: layout === 'bottleneck' ? 'relation' : groupKind(grouping.spec),
    groupOptions: grouping.options,
    columns: fieldDeclarations(view).map(column => {
      const presentation = presentationFor(columnField(column), ctx);
      return { field: columnField(column), widget: bareWidget(column.widget || column.presentation || column['ui:widget'] || presentation?.widget || 'text'), label: column.label || column.title || column['ui:label'] || presentation?.label || humanField(columnField(column)) };
    }),
    hiddenCounts: hiddenCountsFor(scopedCandidates, view.hiddenCounts || view['ui:hiddenCounts'], ctx),
    hidden: visibility.hidden,
    empty: sectionRows.length === 0,
  };
  if (layout === 'bottleneck') {
    const plan = bottleneckPlan(view, grouping.spec);
    result.bottleneck = plan;
    result.groups = groupsForBottlenecks(nodes, index, rowById, ctx, plan);
    const members = new Set(result.groups.flatMap(group => group.rows));
    result.rows = result.rows.filter(row => members.has(row));
    result.count = result.visibleCount = result.rows.length;
    result.empty = !result.count;
  }
  else if (layout === 'rollup') {
    result.rollups = rollups(nodes, view, index, ctx, target);
    result.activeCount = result.rollups.filter(rollup => rollup.active !== false).length;
    const showAll = String(params.msScope || 'active').toLowerCase() === 'all';
    result.count = showAll ? result.rollups.length : result.activeCount;
    result.visibleCount = result.count;
    result.empty = result.count === 0;
  }
  else if (layout === 'ontology') result.ontologies = nodes.map(node => ontologyModel(node, index));
  else if (layout === 'feed') Object.assign(result, feedEvents(domain, view, { ...ctx, nodes }));
  else if (layout === 'node-page') result.relations = relationPanels(view, params.currentNode || nodes[0], index);
  return result;
}

const defaultGroupSort = ['-ui:derived/downstreamCount', '-ui:derived/directCount', 'pl:@id'];

function bottleneckPlan(view, spec) {
  const direction = keyOf(spec, 'direction') ?? keyOf(view, 'direction') ?? 'in';
  return {
    relation: spec == null ? 'effective-blocker' : groupingRelation(spec),
    direction: ({ incoming: 'in', outgoing: 'out' })[direction] || direction,
    sort: sortRules(keyOf(view, 'groupSort') ?? defaultGroupSort),
  };
}

function validateBottleneck(view, ctx) {
  const spec = keyOf(view, 'groupBy');
  const parameter = groupParameterName(spec, ctx);
  if (parameter && !asArray(keyOf(view, 'groupOptions')).length) {
    ctx.error('unsupported_bottleneck_grouping', 'groupOptions', parameter, 'Declare each selectable bottleneck relation in groupOptions');
  }
  const choices = parameter ? asArray(keyOf(view, 'groupOptions')).map((option, i) => [
    keyOf(option, 'groupBy') || keyOf(option, 'value') || option, 'groupOptions[' + i + '].groupBy'
  ]) : [[spec, 'groupBy']];
  for (const [selection, path] of choices) {
    const plan = bottleneckPlan(view, selection);
    if (!plan.relation) ctx.error('unsupported_bottleneck_grouping', path, selection, 'A bottleneck group requires a dependency relation');
    if (!['in', 'out'].includes(plan.direction)) ctx.error('unsupported_bottleneck_direction', path + '.direction', plan.direction, 'A bottleneck direction must be in or out');
  }
  // Group rank fields belong to the opposite endpoint of the edge. Its type
  // may differ from the sourceType used to select the member rows.
  const endpoints = { ...ctx, types: [], schemas: [...ctx.catalog.values()] };
  for (const [i, rule] of sortRules(keyOf(view, 'groupSort')).entries()) {
    const path = 'groupSort[' + i + ']';
    validateFieldRef(rule.field, endpoints, path);
    if (!['asc', 'desc'].includes(rule.direction)) ctx.error('unknown_sort_direction', path + '.direction', rule.direction, 'A group sort direction must be asc or desc');
  }
}

function groupsForBottlenecks(nodes, index, rows, ctx, plan) {
  const groups = new Map();
  const memberIncoming = plan.direction === 'in';
  for (const node of nodes) {
    const edges = dependencyEdges(index, idOf(node), plan.relation, memberIncoming);
    const keys = new Set(edges.map(edge => memberIncoming ? edge.source : edge.target));
    if (!keys.size && plan.relation === 'effective-blocker' && memberIncoming) {
      const life = deriveLifecycle(node, ctx.ontology, index);
      if (life.blockedHidden > 0) keys.add('hidden-blocker');
      else if (life.markedBlocked) keys.add('marked-blocked');
    }
    for (const key of keys) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(rows.get(idOf(node)));
    }
  }
  const ranked = [...groups.entries()].map(([key, grouped]) => {
    const blocker = index.byId.get(key);
    const markedOnly = !blocker && key === 'marked-blocked';
    const hiddenOnly = !blocker && key === 'hidden-blocker';
    const downstream = markedOnly || hiddenOnly ? 0 : downstreamNodes(key, index, ctx.domain, plan.relation, !memberIncoming).length;
    const group = {
      key, kind: 'relation',
      label: blocker ? (display(fieldValue(blocker, 'title', ctx)) || key) : markedOnly ? 'Marked blocked, no blocker linked' : 'Waiting on an unavailable blocker',
      description: markedOnly ? 'Link the real blocker in Plug so it shows up here' : blocker ? null : 'Plug reported a blocker that is not present in the current graph.',
      node: blocker || null,
      downstream,
      direct: grouped.length,
      blockerBlocked: blocker ? (plan.relation === 'effective-blocker' && memberIncoming
        ? deriveLifecycle(blocker, ctx.ontology, index).blocked
        : dependencyEdges(index, key, plan.relation, memberIncoming).length > 0) : false,
      count: grouped.length,
      rows: grouped,
    };
    const keys = plan.sort.map(rule => {
      const name = local(rule.field).replace(/^derived[./]/, '');
      if (name === 'downstreamCount') return downstream;
      if (name === 'directCount') return group.direct;
      if (name === '@id' || name === 'id') return key;
      return blocker ? fieldValue(blocker, rule.field, ctx) : null;
    });
    return { group, keys };
  });
  return ranked.sort((a, b) => compareKeys(a.keys, b.keys, plan.sort) || String(a.group.key).localeCompare(String(b.group.key)))
    .map(entry => entry.group);
}
// Link identities carry the declaring view and its scope. A headerless label
// can be bookmarked before it gains a header, and custom views can differ in
// their member relations for the same record.
function rollupRouteId(view, scope, cohort, source, key, partition) {
  const parts = [idOf(view), scope || '', cohort || '', source, key];
  if (partition) parts.push(partition);
  return 'rollup:' + parts.map(encodeURIComponent).join('|');
}

function parseRollupId(id) {
  if (typeof id !== 'string' || !id.startsWith('rollup:')) return null;
  try {
    const parts = id.slice(7).split('|').map(decodeURIComponent);
    if (parts.length !== 5 && parts.length !== 6) return null;
    const [viewId, scope, cohort, source, key, partition = ''] = parts;
    return viewId && ['label', 'header'].includes(source) && key ? { viewId, scope, cohort, source, key, partition } : null;
  } catch {
    return null;
  }
}

function translateRollupRoute(route, index) {
  if (!route || !index.typed) return route;
  const { scope, cohort, source, key, partition } = route;
  const isLegacyScope = id => id.startsWith('plug://legacy/project/');
  const translateScope = id => {
    if (!id || scopeKey(index.byId.get(id))) return id;
    if (!isLegacyScope(id)) return null;
    const matches = index.nodes.filter(node => scopeKey(node) && legacyNames(node).some(name => legacyScopeId(name) === id));
    return matches.length === 1 ? idOf(matches[0]) : null;
  };
  const translateRecord = id => {
    if (!id || index.byId.has(id)) return id;
    if (!id.startsWith('plug://legacy/')) return null;
    const matches = index.nodes.filter(node => {
      const raw = scalar(keyOf(node, 'recordId') ?? keyOf(keyOf(node, 'fields'), 'id') ?? node['pl:id']);
      return typeof raw === 'string' && legacyRecordId(raw) === id;
    });
    return matches.length === 1 ? idOf(matches[0]) : null;
  };
  const translated = { ...route, scope: translateScope(scope), cohort: translateScope(cohort),
    key: source === 'header' ? translateRecord(key) : key, partition: translateRecord(partition) };
  if (Object.values(translated).includes(null)) return null;
  // The older scoped identity encoded a home as well as the selected scope.
  // The selected cohort now determines membership for that view.
  if (translated.scope && (isLegacyScope(scope) || isLegacyScope(cohort))) translated.cohort = translated.scope;
  return translated;
}

function labelProjection(node, index) {
  if (keyOf(node, 'source') === 'label_namespace' && keyOf(node, 'derived') === true) return true;
  // Graphs saved before the explicit provenance marker carry it on the edge.
  return keyOf(node, 'legacy') === true && (index.outgoing.get(idOf(node)) || [])
    .some(edge => edge.derived && keyOf(edge.raw, 'source') === 'label_namespace' && relationName(edge.relation) !== 'scope');
}

function rollupStats(members, header, closedField, ctx) {
  const counts = { done: 0, canceled: 0, working: 0, blocked: 0, todo: 0, frozen: 0 };
  const cutoff = (ctx.now ? Date.parse(ctx.now) : Date.now()) - 14 * 86400000;
  const inside = new Set(members.map(idOf));
  if (header) inside.add(idOf(header));
  const external = new Map();
  const collectBlockers = node => {
    const sources = new Set(effectiveEdges(ctx.index, idOf(node), true).map(edge => edge.source));
    for (const id of sources) if (!inside.has(id)) external.set(id, (external.get(id) || 0) + 1);
  };
  let closed14 = 0;
  for (const member of members) {
    const state = deriveLifecycle(member, ctx.ontology, ctx.index);
    counts[state.lifecycle === 'deferred' ? 'frozen' : state.lifecycle]++;
    if (!state.terminal) collectBlockers(member);
    if (closedField && state.lifecycle === 'done' && Date.parse(fieldValue(member, closedField, ctx)) >= cutoff) closed14++;
  }
  const state = header ? deriveLifecycle(header, ctx.ontology, ctx.index) : null;
  if (state && !state.terminal) collectBlockers(header);
  const externalBlockers = [...external].map(([id, count]) => ({ id, count, node: ctx.index.byId.get(id) || null }))
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const total = members.length, completed = counts.done + counts.canceled, remaining = total - completed;
  return { counts, ...counts, total, completed, closed14, externalBlockers, blockers: externalBlockers,
    active: state ? !state.terminal && state.lifecycle !== 'deferred' : remaining > 0,
    closed: state ? state.terminal : total > 0 && remaining === 0,
    headerCanceled: state?.lifecycle === 'canceled',
    progress: total > counts.canceled ? counts.done / (total - counts.canceled) : null,
    pace: closed14 >= 3 && remaining > 0 ? Math.max(1, Math.round(remaining / (closed14 / 2))) : null };
}

const ROLLUP_SORT_FIELDS = new Set(['ui:rollup/kindRank', 'ui:rollup/closed', 'ui:rollup/labelOrder', 'ui:rollup/progress']);

function sortRollups(rows, view, spec, ctx) {
  const rules = sortRules(keyOf(view, 'sort'));
  const kindOrder = asArray(keyOf(spec, 'kindOrder'));
  const labelKind = keyOf(spec, 'labelKind');
  function value(row, field) {
    switch (field) {
      case 'ui:rollup/kindRank': {
        const position = kindOrder.indexOf(row.kind);
        return position >= 0 ? position : kindOrder.length;
      }
      case 'ui:rollup/closed': return Number(row.closed);
      case 'ui:rollup/labelOrder': return row.kind === labelKind ? row.labelKey || row.title : null;
      case 'ui:rollup/progress': return row.progress;
      default: return row.node && fieldValue(row.node, field, ctx);
    }
  }
  const ranked = rows.map(row => ({ row, keys: rules.map(rule => value(row, rule.field)) }));
  return ranked.sort((a, b) => {
    for (let i = 0; i < rules.length; i++) {
      const left = a.keys[i], right = b.keys[i];
      if (left === right || (left == null && right == null)) continue;
      if (left == null || right == null) return left == null ? 1 : -1;
      const difference = typeof left === 'number' && typeof right === 'number' ? left - right : groupCollator.compare(left, right);
      if (difference) return rules[i].direction === 'desc' ? -difference : difference;
    }
    return a.row.rollupId.localeCompare(b.row.rollupId);
  }).map(item => item.row);
}

function workspaceRollupCohort(node, index) {
  const home = homeScopeId(node, index);
  if (!index.typed || home) return home;
  const memberships = new Set(scopeMemberships(node, index).map(edge => edge.target));
  return memberships.size === 1 ? memberships.values().next().value : null;
}

function rollups(nodes, view, index, ctx, target) {
  const spec = keyOf(view, 'rollup') || {};
  const relations = asArray(keyOf(spec, 'memberEdges') || keyOf(view, 'rollupRelation') || 'parent-child').map(relationName);
  const namespace = String(keyOf(spec, 'labelNamespace') || '').replace(/:$/, '');
  const headerFilter = keyOf(spec, 'headerFilter');
  const titleField = keyOf(spec, 'titleField'), kindField = keyOf(spec, 'kindField'), due = keyOf(spec, 'due');
  const labelKind = keyOf(spec, 'labelKind') || namespace;
  const labelField = keyOf(spec, 'labelField') || 'labels';
  const titleOf = node => display((titleField ? fieldValue(node, titleField, ctx) : fieldValue(node, 'title', ctx) || fieldValue(node, 'name', ctx)) ?? idOf(node));
  const kindOf = node => (kindField && fieldValue(node, kindField, ctx)) || typeNames(node)[0];
  const scope = refValue(target);
  const selected = index.typed && scopeKey(index.byId.get(scope)) ? scope : null;
  const byCohort = new Map(), results = [];
  for (const node of nodes) {
    if (labelProjection(node, index)) continue;
    const cohort = selected || workspaceRollupCohort(node, index);
    const partition = index.typed && !cohort ? idOf(node) : '';
    const bucket = JSON.stringify([cohort, partition]);
    if (!byCohort.has(bucket)) byCohort.set(bucket, { cohort, partition, candidates: [] });
    byCohort.get(bucket).candidates.push(node);
  }
  for (const { cohort, partition, candidates } of byCohort.values()) {
    const headers = headerFilter ? candidates.filter(node => evalFilter(headerFilter, node, ctx)) : [];
    const markedHeaders = new Set(headers);
    const buckets = new Map();
    if (namespace) for (const node of candidates) {
      for (const name of namespacedLabels(fieldValue(node, labelField, ctx), namespace)) {
        const key = name.toLowerCase();
        if (!buckets.has(key)) buckets.set(key, new Set());
        buckets.get(key).add(node);
      }
    }
    const entries = [], byHeader = new Map();
    for (const [labelKey, members] of [...buckets].sort(([a], [b]) => groupCollator.compare(a, b))) {
      // The identifier m3 matches "M3 · …" without matching "M3.5 · …".
      const header = headers.find(node => {
        const title = titleOf(node).trim().toLowerCase();
        return title.startsWith(labelKey) && !/^(?:\d|\.\d)/.test(title.slice(labelKey.length));
      }) || null;
      const previous = header && byHeader.get(header);
      if (previous) {
        previous.labelKeys.push(labelKey);
        for (const node of members) previous.members.add(node);
      } else {
        const bucket = { header, labelKeys: [labelKey], members };
        entries.push(bucket);
        if (header) byHeader.set(header, bucket);
      }
    }
    for (const node of candidates) {
      const children = (index.outgoing.get(idOf(node)) || [])
        .filter(edge => (!ctx.scopedIds || ctx.scopedIds.has(edge.target)) && relations.some(relation =>
          matchesRelation(edge, relation, index) &&
          !(index.typed && relation === 'milestone-membership' && isMembershipEdge(edge, index))))
        .map(edge => index.byId.get(edge.target)).filter(Boolean);
      const bucket = byHeader.get(node);
      if (bucket) {
        for (const child of children) bucket.members.add(child);
      } else if (children.length || markedHeaders.has(node) || (!namespace && !headerFilter)) {
        entries.push({ header: node, members: new Set(children), labelKeys: [] });
      }
    }
    for (const { header, members, labelKeys } of entries) {
      members.delete(header);
      const labelKey = labelKeys[0] ?? null;
      const headerId = idOf(header), children = [...members];
      const rollupId = rollupRouteId(view, scope, cohort, labelKey ? 'label' : 'header', labelKey || headerId, labelKey && partition);
      const legacyId = header && (rawPath(header, 'fields.id') || keyOf(header, 'id') || headerId);
      const parentKey = legacyId ? 'parent:' + legacyId : null;
      const title = header ? titleOf(header) : labelKey;
      const kind = labelKey || markedHeaders.has(header) ? labelKind || kindOf(header) : keyOf(spec, 'parentKind') || kindOf(header);
      results.push({ id: headerId || rollupId, rollupId, node: header, header: headerId,
        kind, title, label: labelKey || title, labelKey, labelKeys, scopeNode: cohort,
        legacyKey: labelKey ? 'label:' + labelKey : parentKey, parentKey,
        due: header && due ? fieldValue(header, due, ctx) ?? null : null,
        children: children.map(idOf), ...rollupStats(children, header, keyOf(spec, 'closedAt'), ctx) });
    }
  }
  return sortRollups(results, view, spec, ctx);
}
function eventScopes(event, index) {
  const refs = keyOf(event, 'scopeNodes') ?? keyOf(event, 'scopes') ??
    keyOf(event, 'scopeNode') ?? keyOf(event, 'scope');
  return [...new Set(asArray(refs).map(refValue).filter(id => scopeKey(index.byId.get(id))))];
}

// Date.parse normalizes offsets but truncates fractions to milliseconds.
function feedTimeKey(event) {
  const time = keyOf(event, 'time') || keyOf(event, 'sourceEvent')?.time || keyOf(event, 'createdAt');
  const millis = Date.parse(time);
  if (!Number.isFinite(millis)) return { event, millis: -Infinity, nanos: 0 };
  const tail = /\.\d{3}(\d{1,6})/.exec(time)?.[1] || '';
  return { event, millis, nanos: Number(tail.padEnd(6, '0')) };
}

function feedEvents(domain, view, ctx) {
  let entries = asArray(domain.events || domain.feed || domain['pl:events']);
  if (!entries.length && ctx.nodes) {
    // Reuse the scoped candidate set selected by buildViewModel so a
    // current-node feed cannot fall back to the workspace-wide feed.
    entries = ctx.nodes;
  } else if (!entries.length && ctx.index?.byType) {
    const wanted = sourceTypes(view).map(type => String(type).toLowerCase());
    entries = [...ctx.index.byType.entries()].filter(([type]) => wanted.includes(String(type).toLowerCase())).flatMap(([, values]) => values);
  }
  const selectedScope = refValue(ctx.target);
  if (selectedScope && entries !== ctx.nodes) {
    entries = ctx.index.typed && scopeKey(ctx.index.byId.get(selectedScope))
      ? entries.filter(event => eventScopes(event, ctx.index).includes(selectedScope))
      : entries.filter(event => ctx.scopedIds?.has(idOf(event)));
  }
  const selectedKind = String(ctx.params?.changesKind || ctx.changesKind || 'all').toLowerCase();
  const matchesKind = event => {
    if (selectedKind === 'all' || !selectedKind) return true;
    const kind = String(keyOf(event, 'kind') || keyOf(keyOf(event, 'sourceEvent') || {}, 'kind') || '').toLowerCase();
    return selectedKind === 'status' ? ['status', 'field', 'labels', 'link', 'removed'].includes(kind) : kind === selectedKind;
  };
  const normalized = entries.filter(event => evalFilter(view.filter || view['ui:filter'], event, ctx))
    .map(feedTimeKey)
    .sort((a, b) => b.millis - a.millis || b.nanos - a.nanos)
    .flatMap(({ event }) => {
      const source = keyOf(event, 'sourceEvent') || {};
      const target = keyOf(event, 'nodeId') || keyOf(event, 'target') || keyOf(event, 'node') || keyOf(event, 'subject') || source.nodeId || source.id || null;
      const targetId = typeof target === 'object' ? idOf(target) : target;
      const scope = keyOf(event, 'scopeNode') || keyOf(event, 'scope') || source.scopeNode || source.project || null;
      const scopeNodes = ctx.index.typed ? eventScopes(event, ctx.index) : null;
      if (scopeNodes && !scopeNodes.length) return [];
      // The chip names the selected scope when the event belongs to it, else
      // the first attributed scope. Events with no readable scope are dropped
      // above rather than shown unattributed.
      const primaryScope = scopeNodes ? (scopeNodes.includes(selectedScope) ? selectedScope : scopeNodes[0]) : refValue(scope);
      const field = keyOf(event, 'field') ?? source.field ?? null;
      return {
        id: idOf(event) || source.id,
        kind: keyOf(event, 'kind') || source.kind || keyOf(event, 'type'),
        time: keyOf(event, 'time') || source.time || keyOf(event, 'createdAt'),
        from: keyOf(event, 'from') ?? source.from ?? null,
        to: keyOf(event, 'to') ?? source.to ?? null,
        field,
        fieldLabel: keyOf(event, 'fieldLabel') ?? source.fieldLabel ?? (field ? humanField(field) : null),
        op: keyOf(event, 'op') ?? source.op ?? null,
        linkKind: keyOf(event, 'linkKind') ?? source.linkKind ?? null,
        ...(source.added || keyOf(event, 'added') ? { added: source.added || keyOf(event, 'added') } : {}),
        ...(source.removed || keyOf(event, 'removed') ? { removed: source.removed || keyOf(event, 'removed') } : {}),
        text: keyOf(event, 'text') || keyOf(event, 'summary') || source.text || keyOf(event, 'title') || keyOf(event, 'kind') || '',
        who: keyOf(event, 'who') || keyOf(event, 'actor') || source.who || source.actor || null,
        canceled: Boolean(keyOf(event, 'canceled') ?? source.canceled),
        observed: Boolean(keyOf(event, 'observed') ?? source.observed),
        nodeId: targetId,
        scopeNode: primaryScope,
        ...(scopeNodes ? { scopeNodes } : {}),
        raw: event,
      };
    });
  if (keyOf(view, 'mergeComments') === false) return { rawEvents: normalized, events: normalized };
  const merged = [];
  for (const event of normalized) {
    if (!matchesKind(event)) continue;
    const previous = merged[merged.length - 1];
    const sameScope = !ctx.index.typed || previous?.scopeNode === event.scopeNode;
    if (event.kind === 'comment' && previous?.kind === 'comment' && previous.nodeId === event.nodeId && sameScope && Math.abs(Date.parse(String(previous.time)) - Date.parse(String(event.time))) < 2 * 3600000) {
      previous.count = (previous.count || 1) + 1;
      previous.oldest = event.time;
      continue;
    }
    merged.push({ ...event });
  }
  return { rawEvents: normalized, events: merged };
}
function nodePageSpec(page, domain = null, index = null, params = {}) {
  const relations = relationDeclarations(page).filter(isRelationPanel).map(panel => {
    const raw = typeof panel === 'string' ? panel : panel.relation || panel.kind || panel.edge || panel['ui:edge'] || panel.name;
    const relation = local(raw || '').replace(/([A-Z])/g, '-$1').toLowerCase().replace(/^edges[./]/, '');
    const direction = typeof panel === 'object' ? panel.direction || panel['ui:direction'] || 'out' : 'out';
    return { id: typeof panel === 'object' ? panel['@id'] || panel.id || relation : relation, title: typeof panel === 'object' ? panel.title || panel['ui:title'] || panel.label || panel['ui:label'] || relation : relation, relation, direction };
  });
  const current = params.currentNode;
  const resolvedRelations = current && index && sourceTypes(page).some(type => typeMatches(typeNames(current), type)) ? relationPanels(page, current, index) : [];
  const fields = fieldDeclarations(page).map(column => {
    const field = columnField(column), presentation = presentationFor(field, params);
    return { field, widget: bareWidget(keyOf(column, 'widget') || column.presentation || presentation?.widget),
      label: keyOf(column, 'label') || column.title || presentation?.label || humanField(field) };
  });
  return {
    '@id': idOf(page), id: idOf(page) || page.name,
    title: keyOf(page, 'title') || keyOf(page, 'label') || page.name || idOf(page),
    titleField: keyOf(page, 'titleField') || null, layout: normalizeLayout(keyOf(page, 'layout') || 'node-page'),
    sourceTypes: sourceTypes(page), scope: keyOf(page, 'scope') || 'current', fields, relations,
    views: asArray(keyOf(page, 'views')).map(refValue).filter(Boolean),
    actions: asArray(keyOf(page, 'actions')).map(action => ({ '@id': refValue(action), enabled: false })),
    resolvedRelations
  };
}

function relationPanels(view, current, index) {
  if (!current) return [];
  return relationDeclarations(view).filter(isRelationPanel).map(panel => {
    const raw = typeof panel === 'string' ? panel : panel.relation || panel.kind || panel.edge || panel['ui:edge'] || panel.name;
    const relation = local(raw || '').replace(/([A-Z])/g, '-$1').toLowerCase().replace(/^edges[./]/, '');
    const directionRaw = typeof panel === 'object' ? panel.direction || panel['ui:direction'] : null;
    const directions = directionRaw === 'both' ? ['incoming', 'outgoing'] : [directionRaw === 'in' || directionRaw === 'incoming' ? 'incoming' : 'outgoing'];
    // Effective blockers are stored blocker -> blocked. Semantic `out` means
    // Waiting on, which reads an incoming edge from the current node.
    const edgeDirections = relation === 'effective-blocker' ? directions.map(direction => direction === 'incoming' ? 'outgoing' : 'incoming') : directions;
    const excluded = asArray(keyOf(panel, 'excludeEdges')).map(relationName);
    const includeOtherAsserted = keyOf(panel, 'otherAssertedEdges');
    const typedScope = index.typed && relation === 'scope';
    const typedRelated = index.typed && relation === 'related' && includeOtherAsserted;
    const rows = [];
    for (const direction of edgeDirections) {
      const archived = keyOf(panel, 'scopeArchived') === true;
      const adjacency = direction === 'incoming' ? (archived ? index.archivedIncoming : index.incoming) :
        (archived ? index.archivedOutgoing : index.outgoing);
      const edges = adjacency.get(idOf(current)) || [];
      for (const edge of edges) {
        if (!edgePropertiesMatch(edge, keyOf(panel, 'scopeProperties'))) continue;
        const kind = relationName(edge.relation);
        if (excluded.includes(kind)) continue;
        const effective = relation === 'effective-blocker';
        const structural = !index.typed && relation === 'parent-child' && ['parent', 'sub-issue', 'subissues'].includes(kind);
        if (typedScope && !isMembershipEdge(edge, index)) continue;
        if (typedRelated && (isMembershipEdge(edge, index) || !isProjectedRecordEdge(edge))) continue;
        const otherAsserted = includeOtherAsserted && !edge.derived &&
          typeNames(edge.raw).some(type => type.toLowerCase() === 'edge');
        if (effective ? !isEffectiveEdge(edge, index.typed) :
          !typedScope && !matchesRelation(edge, relation, index) && !structural && !otherAsserted) continue;
        const id = direction === 'incoming' ? edge.source : edge.target;
        rows.push({ id, node: index.byId.get(id) || null, edge });
      }
    }
    const hidden = relation === 'effective-blocker' && edgeDirections.includes('incoming')
      ? Number(keyOf(current, 'blockedHidden') ?? keyOf(keyOf(current, 'fields'), 'blockedHidden') ?? 0) : 0;
    return { id: idOf(panel) || relation, title: keyOf(panel, 'title') || keyOf(panel, 'label') || relation,
      relation, direction: directionRaw || 'out', count: rows.length + hidden, hidden, rows };
  });
}

function workspaceView(view, workspaceId) {
  const raw = view?.scope || view?.['ui:scope'];
  if (!raw) return true;
  const value = typeof raw === 'object' ? raw['@id'] || raw.id || raw.value : raw;
  return value === workspaceId || String(local(value || '')).toLowerCase() === 'workspace';
}

function parameterNodes(graph) {
  return graph.filter(node => typeNames(node).some(type => ['Parameter', 'parameter'].includes(type)));
}

function optionValue(option) {
  if (typeof option === 'string') return { value: option, label: humanField(option) };
  const value = option?.value ?? option?.['ui:value'] ?? option?.id ?? option?.['@id'];
  return value == null ? null : { ...option, value: String(value), label: option?.label || option?.['ui:label'] || humanField(value) };
}

// A new JSON-LD response is a new immutable revision. Keep indexes and UI
// declarations with that pair so navigation only evaluates the selected view.
const preparations = new WeakMap();

function prepare(domain, ui) {
  let revisions = preparations.get(domain);
  if (!revisions) preparations.set(domain, revisions = new WeakMap());
  if (revisions.has(ui)) return revisions.get(ui);
  const index = graphIndex(domain);
  const ontology = ontologyTypes(domain);
  const graph = nodeList(ui);
  const nodesOfType = wanted => graph.filter(node => typeNames(node).some(type => type.toLowerCase() === wanted));
  const nodePages = nodesOfType('nodepage');
  const views = graph.filter(node => !nodePages.includes(node) &&
    (typeNames(node).some(type => type.toLowerCase() === 'view') || keyOf(node, 'layout')));
  const options = {}, defaults = {};
  const parameters = parameterNodes(graph).map(parameter => {
    const name = keyOf(parameter, 'name') || local(idOf(parameter));
    const values = asArray(keyOf(parameter, 'options')).map(optionValue).filter(Boolean);
    if (keyOf(parameter, 'optionSource') === 'labelNamespaces') {
      const excluded = new Set(asArray(keyOf(parameter, 'excludeNamespaces')));
      const namespaces = new Set();
      for (const node of index.nodes) {
        const labels = node['pl:labels'] ?? node.labels ?? node['pl:fields']?.labels ?? node.fields?.labels;
        for (const label of asArray(labels)) {
          const split = String(label).indexOf(':');
          if (split <= 0) continue;
          const ns = label.slice(0, split).toLowerCase();
          if (!excluded.has(ns)) namespaces.add(ns);
        }
      }
      for (const ns of [...namespaces].sort()) values.push({ value: 'ns:' + ns, label: 'Label: ' + ns });
    }
    options[name] = [...new Map(values.map(item => [item.value, item])).values()];
    const domainField = keyOf(parameter, 'domainField');
    const defaultValue = (domainField ? deepGet(domain, domainField) : undefined) ?? scalar(keyOf(parameter, 'default'));
    if (defaultValue !== undefined) defaults[name] = defaultValue;
    return { id: idOf(parameter), name, datatype: keyOf(parameter, 'datatype'),
      default: defaultValue, options: options[name].map(item => item.value) };
  });
  const presentations = nodesOfType('fieldpresentation').map(item => ({
    field: keyOf(item, 'field'), widget: bareWidget(keyOf(item, 'widget')), label: keyOf(item, 'label')
  }));
  const byUiId = new Map(graph.map(node => [idOf(node), node]));
  const specErrors = new Map([...views, ...nodePages].map(spec => [spec, configForView(spec, index, ontology, byUiId)]));
  const invalidUi = ui['ui:error'] ? [{ code: 'ui_graph_invalid', message: String(ui['ui:error']) }] : [];
  const configErrors = [...invalidUi, ...[...specErrors.values()].flat()];
  const counts = nodesOfType('count').map(count => prepareCount(count, views, index, ontology));
  for (const count of counts) configErrors.push(...count.configErrors);
  const workspace = nodesOfType('workspace')[0];
  const defaultView = refValue(keyOf(workspace, 'defaultView'));
  if (defaultView && !views.some(view => sameViewRef(view, defaultView))) {
    configErrors.push({ code: 'unknown_view', view: idOf(workspace), path: 'defaultView', value: defaultView,
      message: 'Unknown default view ' + defaultView });
  }
  const allSections = nodesOfType('sidebarsection');
  const side = graph.find(node => idOf(node) === refValue(keyOf(workspace, 'sidebar')));
  const sectionOrder = asArray(keyOf(side, 'sections')).map(refValue);
  const sidebarSections = side ? sectionOrder.map(id => allSections.find(section => idOf(section) === id)).filter(Boolean) : allSections;
  const manifest = {
    '@context': { ...CONTEXT },
    workspace: workspace ? { id: idOf(workspace), title: keyOf(workspace, 'title') || workspace.name || 'Workspace', defaultView } : null,
    freshness: domain['pl:freshness'] ?? null,
    sidebar: nodesOfType('navitem').map(item => ({
      id: idOf(item), title: keyOf(item, 'title') || keyOf(item, 'label') || item.name,
      href: keyOf(item, 'href') ?? null, hrefTemplate: keyOf(item, 'hrefTemplate') ?? null,
      nodePage: refValue(keyOf(item, 'nodePage')), titleField: keyOf(item, 'titleField') ?? null,
      alternateViews: asArray(keyOf(item, 'alternateViews')).map(refValue),
      view: keyOf(item, 'view') || item.target, icon: keyOf(item, 'icon') || null, count: keyOf(item, 'count') || null
    })),
    sidebarSections: sidebarSections.map(section => ({
      id: idOf(section), title: keyOf(section, 'title'), items: asArray(keyOf(section, 'items')).map(refValue),
      dynamic: Boolean(keyOf(section, 'dynamic')), sourceTypes: sourceTypes(section)
    })),
    parameters, fieldPresentations: presentations,
    nodePages: nodePages.map(spec => nodePageSpec(spec, domain, index, { presentations })),
    actions: nodesOfType('action').map(action => ({ ...action, enabled: false })), configErrors,
  };
  const result = { index, ontology, domain, ui, views, nodePages, options, defaults, manifest, presentations,
    specErrors, invalidUi, counts, byUiId,
    clock: new Date().toISOString() };
  revisions.set(ui, result);
  return result;
}

function refValue(value) {
  return value && typeof value === 'object' ? idOf(value) : value || null;
}

function sameViewRef(view, reference) {
  if (!reference) return false;
  const ref = refValue(reference);
  return idOf(view) === ref || viewKey(view) === viewKey({ '@id': ref }) || viewKey(view) === local(ref);
}

function prepareCount(count, views, index, ontology) {
  const id = idOf(count) || count.name;
  const view = refValue(keyOf(count, 'view'));
  const section = refValue(keyOf(count, 'section'));
  const filter = keyOf(count, 'filter') ?? null;
  const configErrors = [];
  // Count declarations are navigation configuration. An invalid badge should
  // leave the target view usable and appear in the global configuration banner.
  const error = (code, path, value, message) => configErrors.push({
    code, count: id, targetView: view, path, value, message: (id || 'Count') + ': ' + message,
  });
  // Accept the two compact view-ID spellings used by existing UI graphs
  // and a short view key. Never match another resource solely by its suffix.
  const canonical = reference => typeof reference === 'string' ? reference.replace(/^ui\/view\//, 'ui:view/') : reference;
  const target = views.find(candidate => canonical(idOf(candidate)) === canonical(view) || viewKey(candidate) === view);
  if (!target) {
    error('unknown_view', 'view', view, 'Unknown count view ' + view);
  } else {
    if (keyOf(count, 'section') !== undefined) {
      const declared = asArray(keyOf(target, 'sections')).some(spec => (idOf(spec) || spec.name) === section);
      if (!section || !declared) error('unknown_section', 'section', section, 'Unknown count section ' + section);
    }
    if (filter !== null) validateFilter(filter, validationContext(target, index, ontology, error), 'filter');
  }
  return { id, view: target ? idOf(target) : view, section, kind: keyOf(count, 'kind') || 'rows', label: keyOf(count, 'label') || count.name || null,
    filter, configErrors };
}

function applyCountDeclarations(viewModels, counts, ctx) {
  const countModels = counts.map(count => {
    const model = viewModels.find(candidate => idOf(candidate) === count.view);
    let value = null;
    if (model && !model.configErrors.length && !count.configErrors.length && count.kind !== 'unread') {
      if (count.section) {
        // A section can be present in the UI graph and hidden by a parameter.
        value = model.sections.find(section => section.id === count.section)?.count ?? 0;
      } else if (count.filter !== null) {
        value = model.rows.filter(row => evalFilter(count.filter, row.node, ctx)).length;
      } else {
        value = model.count;
      }
    }
    return { ...count, value };
  });
  for (const count of countModels) {
    const model = viewModels.find(candidate => idOf(candidate) === count.view);
    if (model) {
      model.countKind = count.configErrors.length ? null : count.kind;
      model.countSection = count.section;
      model.countValue = count.value;
      if (model.countKind !== 'unread') {
        model.visibleCount = model.count;
        model.count = count.value;
      }
    }
  }
  return countModels;
}

function compilationParams(prepared, input) {
  const { currentNode, scopeNode, route, params, ...values } = input;
  const resolved = { ...prepared.defaults, ...params };
  for (const [key, value] of Object.entries(values)) if (value !== undefined) resolved[key] = value;
  resolved.now ??= prepared.clock;
  return resolved;
}

function viewContext(prepared, params) {
  return { ...params, params, workspaceId: prepared.manifest.workspace?.id, domain: prepared.domain, index: prepared.index, ui: prepared.ui,
    presentations: prepared.presentations, __parameterOptions: prepared.options, __parameterDefaults: prepared.defaults,
    specErrors: prepared.specErrors, byUiId: prepared.byUiId };
}

function resultOf(manifest, viewModels, nodePageModels) {
  const configErrors = [...new Set([...manifest.configErrors, ...viewModels.flatMap(view => view.configErrors || []),
    ...nodePageModels.flatMap(page => page.configErrors || [])])];
  return { manifest: { ...manifest, configErrors, views: viewModels, nodePageModels },
    views: Object.fromEntries(viewModels.map(view => [view.id, view])),
    nodePages: Object.fromEntries(nodePageModels.map(page => [page.id, page])),
    viewModels, nodePageModels, configErrors, errors: configErrors };
}

function oneView(spec, prepared, ctx) {
  const view = buildViewModel(spec, prepared.domain, ctx);
  view.freshness = prepared.manifest.freshness;
  return view;
}

function makeCounts(models, prepared, ctx) {
  return applyCountDeclarations(models, prepared.counts, ctx);
}

export function compileWorkspace(domain, ui, input = {}) {
  const prepared = prepare(domain, ui);
  const params = compilationParams(prepared, input);
  // Retain only the latest set of preferences per graph revision. Arbitrary
  // declared parameters participate in invalidation, including an explicit clock.
  const cacheKey = JSON.stringify(Object.keys(params).sort().map(key => [key, params[key]]));
  if (prepared.workspaceKey === cacheKey) return prepared.workspaceResult;
  const ctx = viewContext(prepared, params);
  const models = prepared.views.filter(view => workspaceView(view, prepared.manifest.workspace?.id)).map(spec => oneView(spec, prepared, ctx));
  const manifest = { ...prepared.manifest, params, generatedAt: params.now, counts: makeCounts(models, prepared, ctx) };
  prepared.workspaceResult = resultOf(manifest, models, []);
  prepared.workspaceKey = cacheKey;
  return prepared.workspaceResult;
}

function rollupDetail(rollup, spec, ctx) {
  const ref = refValue(keyOf(keyOf(spec, 'rollup'), 'memberView'));
  const memberView = ctx.byUiId.get(ref) || { columns: [{ field: 'pl:@id', widget: 'identity' }] };
  const nodes = rollup.children.map(id => ctx.index.byId.get(id));
  const rows = sortNodes(nodes, keyOf(memberView, 'sort'), ctx).map(node => ({
    id: idOf(node), node, type: typeNames(node)[0], lifecycle: deriveLifecycle(node, ctx.domain, ctx.index),
    reason: reasonFor(memberView, node, ctx), cells: cellsFor(node, memberView, ctx),
  }));
  const labels = { working: 'In progress', blocked: 'Blocked', todo: 'To do', deferred: 'Deferred', done: 'Done', canceled: 'Canceled' };
  const groups = Object.entries(labels).map(([key, label]) => {
    const members = rows.filter(row => row.lifecycle.lifecycle === key);
    return { key, label, count: members.length, rows: members };
  }).filter(group => group.count);
  return { ...rollup, rollup, rows, groups };
}

function resolveRollupRow(rows, route, spec, ctx) {
  const { cohort, key, partition, source, scope } = route;
  const inCohort = row => (row.scopeNode || '') === cohort;
  // Older typed links could omit the cohort. The saved record must identify
  // a unique row in the selected scope when there is no cohort to check.
  const inSavedCohort = row => inCohort(row) ||
    (ctx.index.typed && !cohort && (!scope || row.scopeNode === scope));
  let matches;
  if (source === 'header') {
    if (partition) return null;
    matches = rows.filter(row => row.header === key && inSavedCohort(row));
  } else if (partition) {
    if (!ctx.index.typed || cohort) return null;
    const node = ctx.index.byId.get(partition);
    const rollup = keyOf(spec, 'rollup');
    const namespace = String(keyOf(rollup, 'labelNamespace') || '').replace(/:$/, '');
    const labels = node && fieldValue(node, keyOf(rollup, 'labelField') || 'labels', ctx);
    if (!namespace || !namespacedLabels(labels, namespace).some(label => label.toLowerCase() === key)) return null;
    matches = rows.filter(row => inSavedCohort(row) && row.labelKeys.includes(key) &&
      (row.header === partition || row.children.includes(partition)));
    const ownPartition = matches.filter(row => parseRollupId(row.rollupId)?.partition === partition);
    if (ownPartition.length) matches = ownPartition;
  } else {
    matches = rows.filter(row => inCohort(row) && row.labelKeys.includes(key) &&
      parseRollupId(row.rollupId)?.partition === '');
  }
  return matches.length === 1 ? matches[0] : null;
}

export function compileScoped(domain, ui, { viewId, pageId, rollupId, currentNode, accessScope, params = {} } = {}) {
  const prepared = prepare(domain, ui);
  const workspace = compileWorkspace(domain, ui, params);
  const manifest = workspace.manifest;
  const nodeId = refValue(currentNode);
  const index = scopeIndex(domain, prepared.index, accessScope || nodeId);
  const node = nodeId ? index.byId.get(String(nodeId)) : null;
  const ctx = { ...viewContext(prepared, manifest.params), index, currentNode: node, scopeNode: node };
  const fail = (code, message) => resultOf({ ...manifest, configErrors: [...manifest.configErrors,
    { code, view: viewId || pageId || rollupId, message }] }, [], []);
  if (rollupId !== undefined && !pageId) {
    const route = translateRollupRoute(parseRollupId(rollupId), prepared.index);
    const spec = route && prepared.byUiId.get(route.viewId);
    if (!spec || normalizeLayout(keyOf(spec, 'layout')) !== 'rollup' || (viewId && !sameViewRef(spec, viewId)) ||
        (nodeId && route.scope && nodeId !== route.scope)) return fail('unknown_rollup', 'Unknown rollup ' + rollupId);
    const scope = nodeId || route.scope;
    const selected = scope ? prepared.index.byId.get(scope) : null;
    if (scope && !selected) return fail('unknown_node', 'Unknown node ' + scope);
    const memberCtx = { ...ctx, index: scopeIndex(domain, prepared.index, scope), currentNode: selected, scopeNode: selected };
    const model = (!scope && workspace.views[viewKey(spec)]) || oneView(spec, prepared, memberCtx);
    if (model.configErrors.length) return resultOf({ ...manifest, configErrors: [...new Set([...manifest.configErrors, ...model.configErrors])] }, [model], []);
    const row = resolveRollupRow(model.rollups, route, spec, memberCtx);
    if (!row) return fail('unknown_rollup', 'Unknown rollup ' + rollupId);
    return { ...resultOf(manifest, [], []), rollupDetail: rollupDetail(row, spec, memberCtx) };
  }
  if (rollupId !== undefined || (!viewId && !pageId) || (viewId && pageId)) return fail('invalid_route', 'Select one view or one node page');
  if (nodeId && !node) return fail('unknown_node', `Unknown node ${nodeId}`);
  if (pageId) {
    const spec = prepared.nodePages.find(page => idOf(page) === pageId);
    if (!spec) return fail('unknown_page', `Unknown page ${pageId}`);
    if (index.typed && node) {
      const admitted = admittedRecordScopes(node, index);
      if (accessScope ? !admitted.has(accessScope) : !scopeKey(node) && !admitted.size) {
        return fail('unavailable_record_scope', 'The record is unavailable in the selected scope.');
      }
    }
    const page = buildNodePageModel(spec, domain, ui, ctx);
    const configErrors = [...new Set([...manifest.configErrors, ...page.configErrors])];
    return resultOf({ ...manifest, configErrors }, [], [page]);
  }
  const spec = prepared.views.find(candidate => sameViewRef(candidate, viewId));
  if (!spec) return fail('unknown_view', `Unknown view ${viewId}`);
  const cached = !node && workspace.views[viewKey(spec)];
  if (cached) return resultOf(manifest, [cached], []);
  const model = oneView(spec, prepared, ctx);
  makeCounts([model], prepared, ctx);
  return resultOf(manifest, [model], []);
}

// Legacy callers expect both the embedded views and the selected node page.
// Navigation can use compileScoped directly to avoid compiling these siblings.
export function compileGraph(domain, ui, input = {}) {
  const workspace = compileWorkspace(domain, ui, input);
  const prepared = prepare(domain, ui);
  const currentNode = input.currentNode ? prepared.index.byId.get(refValue(input.currentNode)) : null;
  const ctx = { ...viewContext(prepared, workspace.manifest.params), currentNode };
  const embedded = prepared.views.filter(spec => !workspaceView(spec, prepared.manifest.workspace?.id)).map(spec => oneView(spec, prepared, ctx));
  const pages = prepared.nodePages.map(spec => {
    const matches = currentNode && sourceTypes(spec).some(type => typeMatches(typeNames(currentNode), type));
    return buildNodePageModel(spec, domain, ui, { ...ctx, currentNode: matches ? currentNode : null });
  });
  const manifest = { ...workspace.manifest, nodePages: prepared.nodePages.map(spec => nodePageSpec(spec, domain, prepared.index, ctx)) };
  return resultOf(manifest, [...workspace.viewModels, ...embedded], pages);
}

export const compileManifest = compileGraph;

export function buildNodePageModel(page, domain, ui = null, params = {}) {
  // Preserve the three-argument `(page, domain, params)` API while allowing
  // compileGraph to pass the UI graph for child view declarations.
  if (ui && !Array.isArray(ui['@graph']) && !ui['@context'] && !ui['@id']) {
    params = ui;
    ui = null;
  }
  const index = params.index || graphIndex(domain);
  const currentNode = params.currentNode || null;
  const spec = nodePageSpec(page, domain, index, { ...params, currentNode });
  const uiNodes = ui ? nodeList(ui) : [];
  const byUiId = params.byUiId || new Map(uiNodes.map(node => [idOf(node), node]));
  const errors = [...(params.specErrors?.get(page) ?? configForView(page, index, ontologyTypes(domain), byUiId))];
  const views = [];
  for (const ref of spec.views) {
    const child = byUiId.get(ref) || uiNodes.find(candidate => sameViewRef(candidate, ref) && typeNames(candidate).includes('View'));
    if (!child) {
      if (ui) errors.push({ code: 'unknown_view', view: spec.id, path: 'views', value: ref, message: `Unknown embedded view ${ref}` });
      continue;
    }
    const required = keyOf(child, 'requiresParameter');
    if (!currentNode || (required && !params[required])) continue;
    const model = buildViewModel(child, domain, { ...params, currentNode, index });
    views.push(model);
    errors.push(...model.configErrors);
  }
  const ctx = { ...params, currentNode, domain, index, ontology: params.ontology || domain };
  const fields = spec.fields.map(field => {
    const presentation = presentationFor(field.field, ctx);
    const raw = currentNode ? cellValue(currentNode, field.field, ctx) : undefined;
    return { ...field, widget: bareWidget(field.widget || presentation?.widget || 'text'), label: field.label || presentation?.label || humanField(field.field), raw, display: display(raw), nodeId: currentNode ? idOf(currentNode) : null };
  });
  if (currentNode && spec.sourceTypes.length && !spec.sourceTypes.some(type => typeMatches(typeNames(currentNode), type))) {
    errors.push({ code: 'node_type_mismatch', view: spec.id, value: idOf(currentNode),
      message: `Node ${idOf(currentNode)} does not match ${spec.sourceTypes.join(', ')}` });
  }
  const titleValue = currentNode ? display(spec.titleField ? fieldValue(currentNode, spec.titleField, ctx) : keyOf(currentNode, 'title')) : '';
  return { ...spec, nodeId: idOf(currentNode), node: currentNode, titleValue, fields, views,
    freshness: domain['pl:freshness'] ?? null, empty: !currentNode, configErrors: errors };

}

export { display as displayValue, fieldValue };
