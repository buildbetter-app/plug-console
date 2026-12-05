// Schema diagrams use declarations only. Scope selectors name a scope type,
// whose node_type supplies the endpoint in the type graph.
import { esc } from '../md.js';

const entries = obj => Object.entries(obj || {});
const text = value => esc(String(value));
const words = value => text(String(value).replaceAll('_', ' '));
const code = value => `<code>${text(value)}</code>`;
const list = values => (values || []).map(code).join(' ');
const data = value => `<pre>${text(JSON.stringify(value, null, 2))}</pre>`;
const details = (name, body) => `<details class="schema-disclosure"><summary>${text(name)}</summary>${body}</details>`;

function typeButton(key, types, active) {
  const type = Object.hasOwn(types, key) ? types[key] : null;
  if (!type) return code(key);
  return `<button type="button" data-schema-type="${text(key)}" aria-label="Inspect ${text(type.name || key)}" aria-pressed="${key === active}">${text(type.name || key)}</button>`;
}

const endpointLabels = new Map([
  ['@external', 'External reference'], ['@provider', 'Provider reference'],
  ['@unspecified', 'Unspecified'], ['@any', 'Any node type'],
]);

function edgeTargets(def, generalized) {
  const arms = def.target_arms || [];
  const local = !arms.length || arms.includes('local');
  const types = def.target_types?.length ? def.target_types : [generalized ? '@any' : '@unspecified'];
  return [...(local ? types : []), ...arms.filter(a => a !== 'local').map(a => '@' + a)];
}

function relationDefinitions(doc) {
  const generalized = doc.format === 'plug.ontology/2';
  return [
    ...entries(doc.edge_kinds).map(([key, def]) => ({
      key, def, sources: def.source_types?.length ? def.source_types : [generalized ? '@any' : '@unspecified'],
      targets: edgeTargets(def, generalized),
    })),
    ...entries(doc.scope_relations).map(([key, def]) => ({
      key, def, scope: true, sources: def.source_types || [],
      targets: [...new Set((def.target_scope_types || []).map(t => doc.scope_types?.[t]?.node_type || t))],
    })),
  ];
}

function relationRules(row, doc) {
  const { def } = row, edge = row.scope ? doc.edge_kinds?.[def.edge_kind] || {} : def;
  const rules = [];
  const add = (name, value) => rules.push(`<div><dt>${name}</dt><dd>${value}</dd></div>`);
  if (def.archived) add('Status', 'Archived');
  if (row.scope) {
    add('Edge kind', code(def.edge_kind));
    add('Scope selector', list(def.target_scope_types));
    add('Direction', def.directed ? 'Directed' : 'Undirected');
    const membership = def.membership;
    if (membership) {
      const range = m => m.max === m.min ? `Exactly ${text(m.min)}` : `${text(m.min)} to ${m.max == null ? 'unbounded' : text(m.max)}`;
      if (membership.active) add('Active memberships', range(membership.active));
      for (const p of membership.predicates || []) add('Membership predicate', `${range(p)} with ${code(p.property)} = ${code(JSON.stringify(p.equals))}`);
      if (membership.overlay) {
        const o = membership.overlay;
        add('Overlay selection', words(o.mode) + (o.property ? ` · ${code(o.property)} = ${code(JSON.stringify(o.equals))}` : ''));
      }
      if (membership.allow_nested_scopes != null) add('Nested scopes', membership.allow_nested_scopes ? 'Allowed' : 'Disabled');
    }
  }
  if (edge.hierarchy) add('Hierarchy', words(edge.hierarchy) + ' · child to parent');
  if (edge.acyclic != null) add('Cycle policy', typeof edge.acyclic === 'string' ? `Acyclic group ${code(edge.acyclic)}` : edge.acyclic ? 'Acyclic' : 'Cycles allowed');
  if (edge.pair_unique) add('Pair uniqueness', code(edge.pair_unique));
  if (edge.on_delete) add('On delete', code(edge.on_delete));
  if (edge.satisfaction) add('Satisfied by', code(edge.satisfaction));
  for (const p of edge.propagation || []) add('Propagation', `${code(p.guard)} via ${code(p.hierarchy)} · max depth ${text(p.max_depth)}`);
  if (edge.target_arms?.length) add('Target arms', list(edge.target_arms));
  return rules.length ? `<dl class="schema-rules">${rules.join('')}</dl>` : '<p class="muted-line">No structural rules published.</p>';
}

export function relationshipMap(doc, active) {
  const rows = relationDefinitions(doc), types = doc.types || {};
  if (!rows.length) return '<section class="schema-map"><h2>Relationships</h2><p class="muted-line">This schema declares no relationships.</p></section>';
  const keys = (row, side) => row[side].length ? row[side] : ['@unspecified'];
  const unique = side => [...new Set(rows.flatMap(row => keys(row, side)))];
  const left = unique('sources'), right = unique('targets');
  const height = Math.max(3, rows.length, left.length, right.length) * 46;
  const y = (i, n) => (i + 0.5) * height / n;
  const lines = [];
  const curve = (x1, y1, x2, y2, cls, arrow) => {
    const mid = (x1 + x2) / 2;
    return `<path class="${cls}" d="M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}"${arrow ? ' marker-end="url(#schema-arrow)"' : ''}/>`;
  };
  rows.forEach((row, i) => {
    const cy = y(i, rows.length), cls = row.scope ? 'scope-link' : 'type-link';
    for (const k of keys(row, 'sources')) lines.push(curve(21, y(left.indexOf(k), left.length), 37, cy, cls, false));
    for (const k of keys(row, 'targets')) lines.push(curve(63, cy, 78.5, y(right.indexOf(k), right.length), cls, !row.scope || row.def.directed));
  });
  const nodes = side => side.map(k => `<div>${endpointLabels.has(k) ? `<span class="schema-endpoint">${endpointLabels.get(k)}</span>` : typeButton(k, types, active)}</div>`).join('');
  const name = k => endpointLabels.get(k) || types[k]?.name || k;
  const description = row => `${keys(row, 'sources').map(name).join(', ')} ${row.scope && !row.def.directed ? '↔' : '→'} ${keys(row, 'targets').map(name).join(', ')}`;
  return `<section class="schema-map"><div class="schema-heading"><h2>Relationships</h2><div class="schema-legend"><span>Edge kind</span>${rows.some(r => r.scope) ? '<span>Scope relation</span>' : ''}</div></div>
    <div class="schema-network"><div class="schema-columns"><span>Source type</span><span>Relationship</span><span>Target type</span></div>
    <div class="schema-drawing" style="height:${height}px">
    <svg viewBox="0 0 100 ${height}" preserveAspectRatio="none" aria-hidden="true"><defs><marker id="schema-arrow" markerUnits="userSpaceOnUse" markerWidth="1.4" markerHeight="7" refX="1" refY="3.5" orient="0"><path d="M 0 0 L 1.2 3.5 L 0 7" fill="none" stroke="currentColor" vector-effect="non-scaling-stroke"/></marker></defs>${lines.join('')}</svg>
    <div class="schema-vertices">${nodes(left)}</div><div class="schema-vertices schema-rels">${rows.map((r,i) => `<div><button data-schema-edge="${i}" class="${r.scope ? 'schema-scope-edge' : ''}" aria-label="${text(r.key + ', ' + description(r))}">${text(r.key)}</button></div>`).join('')}</div>
    <div class="schema-vertices schema-targets">${nodes(right)}</div></div></div>
    <div class="schema-rule-list">${rows.map((row,i) => `<details data-edge-rules="${i}"${i === 0 ? ' open' : ''}><summary>${code(row.key)}<span>${text(description(row))}</span></summary>${relationRules(row, doc)}</details>`).join('')}</div></section>`;
}

export function inspectRelationship(button) {
  const details = button.closest('.schema-map').querySelectorAll('[data-edge-rules]');
  for (const rule of details) rule.open = rule.dataset.edgeRules === button.dataset.schemaEdge;
}

function fieldRow([key, field]) {
  const { type, write, required, target_types: targets, ...constraints } = field;
  const limits = entries(constraints).length ? details('Constraints', data(constraints)) : '';
  return `<dt>${code(key)}</dt><dd>${words(type)} · ${code(write || 'ordinary')}${required ? ' · required' : ''}${targets?.length ? ' → ' + list(targets) : ''}${limits}</dd>`;
}

function inspector(doc, key) {
  const type = doc.types[key], wf = doc.workflows[type.workflow];
  const statuses = wf?.statuses || [], actions = entries(wf?.actions);
  const fields = entries(type.fields);
  const scopes = entries(doc.scope_types).filter(([, decl]) => decl.node_type === key);
  const queues = entries(doc.queues).filter(([, decl]) => decl.candidate_types?.includes(key));
  return `<section class="schema-inspector" aria-label="Selected node type"><div class="schema-heading"><h2>${text(type.name)}</h2>${code(key)}</div>
    ${type.archived ? '<span class="schema-kicker">Archived type</span>' : ''}
    ${wf ? `<div class="schema-kicker">Workflow ${code(type.workflow)}${wf.archived ? ' · Archived' : ''}</div>
    <div class="schema-states">${statuses.map(s => `<span>${text(doc.statuses[s]?.name || s)}${wf.initial === s ? '<small>Initial</small>' : ''}${doc.statuses[s]?.archived ? '<small>Archived</small>' : ''}</span>`).join('')}</div>
    <h3>Typed actions</h3>${actions.length ? actions.map(([id, a]) => `<details class="schema-action"><summary><b>${text(id)}</b><span>${(a.from || []).map(code).join(', ') || 'No source statuses'} → ${(a.targets || []).map(code).join(', ')}</span></summary>
      <dl><dt>Default target</dt><dd>${code(a.default)}</dd>${a.guards?.length ? `<dt>Guards</dt><dd>${list(a.guards)}</dd>` : ''}
      ${a.effects?.length ? `<dt>Effects, in order</dt><dd><ol>${a.effects.map(e => `<li>${code(e.op)} · ${words(e.when)} ${e.event ? code(e.event) : ''}</li>`).join('')}</ol></dd>` : ''}</dl></details>`).join('')
    : '<p class="muted-line">This workflow declares no actions.</p>'}
    ${[['Creation', wf.creation], ['State sets', wf.state_sets], ['Target guards', wf.target_guards], ['Ready order', type.ready_order || wf.ready_order]].filter(([,v]) => v).map(([k,v]) => details(k, data(v))).join('')}` : ''}
    ${fields.length ? details(`Fields (${fields.length})`, `<dl class="schema-fields">${fields.map(fieldRow).join('')}</dl>`) : ''}
    ${scopes.map(([id,s]) => details('Scope type · ' + id, s.active.status_in.length ? `<p>Active in ${list(s.active.status_in)}</p>` : '<p>No active statuses.</p>')).join('')}
    ${queues.map(([id,q]) => details('Queue · ' + id, data(q))).join('')}</section>`;
}

export function catalogBody(doc, selected) {
  const types = entries(doc.types);
  const key = types.some(([id]) => id === selected) ? selected :
    (types.find(([,t]) => entries(doc.workflows[t.workflow]?.actions).length) || types[0])?.[0];
  return `<div class="schema-types"><h2>Node types</h2><div>${types.map(([id]) => typeButton(id, doc.types, key)).join('')}</div></div>
    ${relationshipMap(doc, key)}${key ? inspector(doc, key) : ''}
    ${entries(doc.guards).length ? details('Guard definitions', data(doc.guards)) : ''}`;
}

// Keep the form and its focus while the containing board repaints. Requests
// belong to one ledger generation and target, including when Back is used.
export function createCatalogExplorer(read, authority, navigate) {
  const element = document.createElement('div');
  element.className = 'overview schema-explorer';
  element.innerHTML = `<div class="schema-target"><div><h1></h1><span class="schema-revision"></span></div>
    <div class="schema-tools"><button class="btn schema-base" type="button">View base</button>
    <details class="schema-picker"><summary class="btn">Inspect scope</summary><form>
    <label>Scope type<input name="type" list="schema-scope-types" required pattern="[a-z][a-z0-9_\\-]*" autocomplete="off"></label><datalist id="schema-scope-types"></datalist>
    <label>Node ID<input name="id" required autocomplete="off"></label><button type="submit" class="btn">Inspect</button></form></details></div></div>
    <div class="schema-content" aria-live="polite"></div>`;
  const content = element.querySelector('.schema-content'), form = element.querySelector('form');
  let request, requestKey, target, latest, report, selected;
  function show(scope, version, force = false) {
    const key = JSON.stringify([scope, version]);
    if (!force && requestKey === key) return;
    const changed = JSON.stringify(scope) !== JSON.stringify(target);
    target = scope; latest = version; requestKey = key;
    request?.abort();
    const controller = request = new AbortController();
    if (changed || !report) {
      report = null;
      form.elements.type.value = scope?.type || '';
      form.elements.id.value = scope?.id || '';
      element.querySelector('h1').textContent = scope ? scope.type + '/' + scope.id : 'Base ontology';
      element.querySelector('.schema-base').hidden = !scope;
      element.querySelector('.schema-revision').textContent = '';
      content.textContent = 'Loading declarations…';
    }
    const query = scope ? '?' + new URLSearchParams(scope) : '';
    read('/api/ontology' + query, { controller, readError: true }).then(({ r, body }) => {
      if (controller !== request) return;
      if (!r.ok) throw new Error(body.error || 'The catalog is unavailable.');
      const sameTarget = scope ? body.target?.kind === 'scope' && body.target.scope?.id === scope.id && body.target.scope?.type === scope.type : body.target?.kind === 'base';
      if (!sameTarget || body.bootId !== authority.bootId || body.incarnation !== authority.incarnation ||
          body.contractGeneration !== authority.contractGeneration || body.catalog?.format !== 'plug.ontology/2') {
        throw new Error('The ledger or requested ontology changed. Refresh to read the current catalog.');
      }
      if (report && body.revision === report.revision) return;
      report = body;
      element.querySelector('.schema-revision').textContent = (scope ? 'Effective ontology · ' : '') + 'Edition 2 · revision ' + body.revision;
      element.querySelector('datalist').innerHTML = Object.keys(body.catalog.scope_types || {}).map(k => `<option value="${text(k)}"></option>`).join('');
      content.innerHTML = catalogBody(body.catalog, selected);
    }).catch(error => {
      if (controller !== request) return;
      report = null;
      element.querySelector('.schema-revision').textContent = '';
      content.innerHTML = `<div class="callout" role="alert">${text(error.message)} <button class="btn" data-schema-retry>Retry</button></div>`;
    });
  }
  form.addEventListener('submit', event => {
    event.preventDefault();
    form.closest('details').open = false;
    navigate({ type: form.elements.type.value.trim(), id: form.elements.id.value.trim() });
  });
  element.addEventListener('click', event => {
    if (event.target.closest('.schema-base')) navigate(null);
    if (event.target.closest('[data-schema-retry]')) show(target, latest, true);
    const button = event.target.closest('[data-schema-type]');
    if (button && report) {
      selected = button.dataset.schemaType;
      content.innerHTML = catalogBody(report.catalog, selected);
      const inspector = content.querySelector('.schema-inspector');
      const heading = inspector.querySelector('h2');
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      inspector.scrollIntoView({ block: 'nearest' });
    }
  });
  return { element, show, dispose() { request?.abort(); request = null; } };
}
