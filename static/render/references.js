// The model preserves JSON-LD references. For a legacy string we need its
// field declaration too: a text or enum value can be identical to a node ID.
import { graphTerms, localName, matchesType, membershipEdges, refId } from './kit.js';

const asArray = (value) => [].concat(value ?? []);
const scalar = (value) => value?.['@value'] ?? refId(value);
const schemasByIndex = new WeakMap();

function referenceSchema(domain, index) {
  if (schemasByIndex.has(index)) return schemasByIndex.get(index);
  const pl = graphTerms(domain, 'pl');
  const docs = index.nodes.filter((node) => matchesType(node, ['ontology']));
  if (domain?.ontology && !docs.includes(domain.ontology)) docs.push(domain.ontology);
  const byId = new Map(docs.map((doc) => [refId(doc), doc]));
  const base = docs.filter((doc) => !scalar(pl(doc, 'scope')));
  const resolve = (value) => index.byId.get(refId(value)) || value;
  const standaloneTypes = index.nodes.filter((node) => matchesType(node, ['nodetype', 'type']));
  const nameOf = (declaration) => scalar(pl(declaration, 'name') ?? pl(declaration, 'label')) || localName(refId(declaration));
  const matches = new WeakMap();

  function typesFor(node) {
    if (matches.has(node)) return matches.get(node);
    const explicit = scalar(pl(node, 'ontology'));
    const edges = membershipEdges(index, node);
    const homes = edges.filter((edge) => pl(edge.properties, 'home') === true);
    const targets = new Set((homes.length ? homes : edges).map((edge) => edge.target));
    // Very old adapters projected the home on the record rather than an edge.
    const legacy = scalar(pl(node, 'scope'));
    if (!targets.size && legacy && !membershipEdges(index, node, true).some((edge) => edge.target === legacy)) targets.add(legacy);
    const scoped = explicit ? [] : docs.filter((doc) => targets.has(scalar(pl(doc, 'scope'))));
    const catalogs = explicit ? [byId.get(explicit)].filter(Boolean) : scoped.length ? scoped : base;
    const types = new Set();
    // An ambiguous or missing explicit ontology must not confer a datatype.
    if (catalogs.length === 1 || (!catalogs.length && !explicit)) {
      const [catalog] = catalogs;
      for (const type of asArray(pl(catalog, 'nodeTypes') ?? pl(catalog, 'types'))) types.add(resolve(type));
      for (const type of standaloneTypes) {
        const owner = scalar(pl(type, 'ontology'));
        if (owner ? owner === refId(catalog) : !explicit && !scoped.length) types.add(type);
      }
    }
    const native = scalar(pl(node, 'typeKey'));
    const matching = [...types].filter((type) => {
      const names = [nameOf(type), localName(refId(type))];
      return native != null ? names.includes(native) : matchesType(node, names);
    });
    matches.set(node, matching);
    return matching;
  }

  const schema = { pl, resolve, nameOf, typesFor };
  schemasByIndex.set(index, schema);
  return schema;
}

export function isNodeRefField(node, path, { domain, index }) {
  if (!node || typeof path !== 'string' || /(?:^|[:#])derived[./]/.test(path)) return false;
  const field = localName(path).replace(/^(fields|properties)\./, '');
  const { pl, resolve, nameOf, typesFor } = referenceSchema(domain, index);
  const types = typesFor(node);
  return types.length > 0 && types.every((type) => {
    const fields = pl(type, 'fields') ?? pl(type, 'properties');
    const declaration = Array.isArray(fields) ? fields.map(resolve).find((entry) => localName(nameOf(entry)) === field) : resolve(pl(fields, field));
    const datatype = typeof declaration === 'string' ? declaration : scalar(pl(declaration, 'datatype') ?? pl(declaration, 'type'));
    return localName(datatype).toLowerCase() === 'node_ref';
  });
}
