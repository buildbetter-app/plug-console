// Field widgets and the list row. A compiled cell carries a widget token
// ("priority", "status", "labels", …) chosen by the UI graph; this module decides
// how each token looks. Unknown tokens fall back to quiet text, so a new ontology
// field always renders something legible without a code change.
import { statusIcon, priorityIcon, icon, PRIORITY_NAMES } from '../icons.js';
import { renderMarkdown } from '../md.js';
import { fieldValue } from '../model/compiler.js';
import {
  esc, rel, ago, absTime, absDate, relDay, relLong, isDateOnly, plural, human, cap, localName, nsColor, personBadge, fmtN,
  CATEGORY_CLASS, LIFECYCLE_CLASS, refId, graphTermKeys,
} from './kit.js';
import { isNodeRefField } from './references.js';

export const widgetName = (w) => String(w || 'text').replace(/^ui:/, '').toLowerCase();
const workflowFields = (ui) => graphTermKeys(ui, 'pl', 'status', 'fields.status');
const coreWorkflowFields = workflowFields(null), workflowFieldsByUI = new WeakMap();
export function isWorkflowStatus(field, { ui } = {}) {
  if (coreWorkflowFields.has(field) || !ui) return coreWorkflowFields.has(field);
  if (!workflowFieldsByUI.has(ui)) workflowFieldsByUI.set(ui, workflowFields(ui));
  return workflowFieldsByUI.get(ui).has(field);
}
// Some model versions leave an expanded binding unset. Read only the equivalent
// Plug field, and never replace a declared custom status or an existing value.
export function withWorkflowValue(cell, node, ctx) {
  if (cell.raw != null || widgetName(cell.widget) !== 'status' || !isWorkflowStatus(cell.field, ctx)) return cell;
  const field = cell.field.endsWith('fields.status') ? 'pl:fields.status' : 'pl:status';
  const raw = fieldValue(node, field, ctx);
  return raw == null ? cell : { ...cell, raw };
}
const isCoreScope = (field) => field === 'pl:scope' || field === 'scope';
const isCoreLabel = (field) => ['pl:labels', 'pl:fields.labels', 'labels', 'fields.labels'].includes(field);
const isCanonicalId = (field) => field === 'pl:@id' || field === '@id';
export const hasValue = (raw) => raw != null && raw !== '' && (!Array.isArray(raw) || raw.length > 0);

function pick(node, name) {
  const value = node?.[`pl:${name}`] ?? node?.[name] ?? (node?.['pl:fields'] || node?.fields)?.[name];
  return value && typeof value === 'object' && '@value' in value ? value['@value'] : value;
}

// A node's display title, wherever the ontology keeps it: Plug core, an
// unprefixed JSON-LD term, schema.org name or a label.
export function titleOf(node) {
  if (!node) return '';
  for (const k of ['pl:title', 'title', 'schema:name', 'name', 'pl:name', 'label', 'rdfs:label', 'ui:title']) {
    const v = node[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (v && typeof v === 'object' && typeof v['@value'] === 'string') return v['@value'];
  }
  const f = node['pl:fields'] || node.fields;
  return (f && (f.title || f.name)) || '';
}

// Presentation facts about a domain node. Only generic Plug-core terms are read
// here (title, status category, labels, scope); domain-specific fields reach the
// screen through cells and their widgets.
export function facts(node, row = null) {
  if (!node) return null;
  const id = node['@id'];
  const category = String(row?.lifecycle?.category ?? pick(node, 'category') ?? pick(node, 'statusCategory') ?? '').toLowerCase();
  const recorded = pick(node, 'lifecycle') || pick(node, 'cls');
  const life = row?.lifecycle?.lifecycle ?? recorded;
  const status = row?.lifecycle?.status ?? pick(node, 'status');
  const categoryClass = Object.hasOwn(CATEGORY_CLASS, category) ? CATEGORY_CLASS[category] : null;
  const recordedClass = recorded && Object.hasOwn(LIFECYCLE_CLASS, recorded) ? LIFECYCLE_CLASS[recorded] : null;
  // Neither the derived default of "todo" nor an unrelated category is workflow data.
  const hasWorkflow = Boolean(status || categoryClass || recordedClass);
  const cls = !hasWorkflow ? null : life === 'canceled' ? 'canceled' : categoryClass || recordedClass || 'unknown';
  const labels = pick(node, 'labels');
  return {
    id,
    displayId: pick(node, 'id') || localName(id),
    title: titleOf(node) || localName(id),
    status: hasWorkflow ? status || recorded || category : '',
    cls,
    life,
    priority: Number.isInteger(pick(node, 'priority')) ? pick(node, 'priority') : null,
    labels: Array.isArray(labels) ? labels : [],
    kind: pick(node, 'kind') || null,
    scope: refId(pick(node, 'scope')),
    parent: refId(pick(node, 'parent')),
    lastActivity: pick(node, 'lastActivity') || pick(node, 'createdAt') || null,
    closedAt: pick(node, 'closedAt') || null,
    dueAt: pick(node, 'dueAt') || null,
    assignee: pick(node, 'assignee') || null,
    startedAt: pick(node, 'startedAt') || null,
    imported: pick(node, 'lastActivitySource') === 'imported',
  };
}

// Labels that sit on most of a project's issues say nothing about any one of
// them; hide those in rows (they stay visible in the detail view).
const ambientCache = new WeakMap();
function ambient(index) {
  if (ambientCache.has(index)) return ambientCache.get(index);
  const perScope = new Map(), counts = new Map();
  for (const node of index.nodes) {
    const f = facts(node); if (!f?.labels.length || !f.scope) continue;
    perScope.set(f.scope, (perScope.get(f.scope) || 0) + 1);
    for (const l of f.labels) { const k = `${f.scope}\u0000${l}`; counts.set(k, (counts.get(k) || 0) + 1); }
  }
  const set = new Set();
  for (const [k, n] of counts) { const total = perScope.get(k.split('\u0000')[0]) || 0; if (total >= 10 && n >= 0.6 * total) set.add(k); }
  ambientCache.set(index, set);
  return set;
}

export function scopeChip(scopeId, ctx, { col = true } = {}) {
  const node = scopeId ? ctx.index.byId.get(scopeId) : null;
  if (!node) return '';
  const name = titleOf(node) || localName(scopeId);
  return `<span class="chip proj${col ? ' proj-col' : ''}" title="${esc(name)}"><span class="dot" style="background:${ctx.projColor(scopeId)}"></span><span class="chip-t">${esc(name)}</span></span>`;
}

export function labelChips(f, ctx, max = 2, { labels = f.labels, core = true } = {}) {
  const amb = core ? ambient(ctx.index) : null;
  return (Array.isArray(labels) ? labels : [labels]).map(String)
    .filter((l) => !core || (!/^waiting:/i.test(l) && !/^thread:/i.test(l) && l.toLowerCase() !== 'milestone' && !amb.has(`${f.scope}\u0000${l}`)))
    .slice(0, max)
    .map((l) => { const i = l.indexOf(':'); const ns = i > 0 ? l.slice(0, i) : l; return `<span class="chip chips-col" title="${esc(l)}"><span class="dot" style="background:${nsColor(ns)}"></span><span class="chip-t">${esc(l)}</span></span>`; })
    .join('');
}

const kindAmbience = new WeakMap();
const firstType = (node) => String([].concat(node?.['@type'] || [])[0] || '');
// Ambience is measured among records of the same type in the same scope, so
// events (which carry kinds of their own) don't dilute it. Only a strict
// majority is ambient: an even split (five bugs, five decisions) informs.
function ambientKind(ctx, f, kind) {
  if (!kind || !f?.scope || !ctx?.index) return false;
  let m = kindAmbience.get(ctx.index);
  if (!m) {
    const perGroup = new Map(), counts = new Map();
    for (const node of ctx.index.nodes) {
      const g = facts(node); if (!g?.kind || !g.scope) continue;
      const group = `${g.scope}\u0000${firstType(node)}`;
      perGroup.set(group, (perGroup.get(group) || 0) + 1);
      const k = `${group}\u0000${String(g.kind).toLowerCase()}`; counts.set(k, (counts.get(k) || 0) + 1);
    }
    m = new Set();
    for (const [k, n] of counts) { const total = perGroup.get(k.slice(0, k.lastIndexOf('\u0000'))) || 0; if (total >= 10 && n > 0.5 * total) m.add(k); }
    kindAmbience.set(ctx.index, m);
  }
  const node = ctx.index.byId.get(f.id);
  return m.has(`${f.scope}\u0000${firstType(node)}\u0000${String(kind).toLowerCase()}`);
}
const kindChip = (kind) => `<span class="chip kind chips-col">${esc(human(kind))}</span>`;
export function identityText(cell, f) {
  const { raw, field, display } = cell;
  const ref = refId(raw);
  if (isCanonicalId(field) && ref === f?.id && (!display || display === ref)) return String(f.displayId);
  return String(display || ref || '');
}
// Keep alternate identity fields unless the record header already shows them.
export const isHeaderIdentity = (cell, f) => widgetName(cell.widget) === 'identity'
  && ['id', 'pl:id', 'pl:fields.id', 'fields.id', '@id', 'pl:@id'].includes(cell.field)
  && identityText(cell, f) === String(f?.displayId);

function ageCell(f, when, label = '') {
  if (!when) return '';
  if (isDateOnly(when)) return dateCell(when, label);
  const stale = f?.life === 'working' && Date.now() - Date.parse(when) > 7 * 86400000;
  const what = label || (f?.cls === 'done' ? 'Closed' : f?.imported ? 'Last activity (from the source system)' : 'Last activity');
  return `<span class="age${stale ? ' stale' : ''}" title="${esc(what)} ${esc(absTime(when))}">${rel(when)}</span>`;
}
// A declared date that is not the activity clock: its own label, calendar
// dates kept as days, future instants as "in 3d".
function dateCell(raw, label) {
  if (raw == null || raw === '') return '';
  const text = isDateOnly(raw) ? absDate(raw) : rel(raw);
  const tip = `${label ? `${label}: ` : ''}${absTime(raw)}${isDateOnly(raw) ? ` (${relDay(raw)})` : ''}`;
  return `<span class="w-date tnum" title="${esc(tip)}">${esc(text)}</span>`;
}
const isActivity = (w, field) => w === 'activity-age' || (w === 'date' && field === 'pl:lastActivity');
// One escaped line in either compact layout; don't nest Markdown links in a card.
function markdownExcerpt(raw, label) {
  const source = String(raw);
  const prose = source.replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|[-+*][ \t]+|>[ \t]*)/gm, '')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/(\*\*|__|~~|`|\*|_)(\S[^\n]*?)\1/g, '$2');
  const text = (prose.trim() || source.trim()).replace(/\s+/g, ' ');
  return `<span class="w-text w-excerpt" title="${esc(label)}">${esc(text.length > 90 ? `${text.slice(0, 89)}…` : text)}</span>`;
}

export function ring(pct, size = 16) {
  const r = (size - 3) / 2, c = 2 * Math.PI * r;
  return `<svg class="ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true"><circle class="track" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="2"/><circle class="fill" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="2" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - pct / 100)}"/></svg>`;
}

const textCell = (text) => `<span class="w-text" title="${esc(text)}">${esc(text)}</span>`;
function refCell(raw, ctx) {
  const id = refId(raw);
  const ref = facts(ctx.index.byId.get(id));
  return ref ? `<a class="chip ref-chip" href="#/i/${encodeURIComponent(ref.id)}" data-open="${esc(ref.id)}" title="${esc(ref.displayId)}">${statusIcon(ref, false)}${esc(ref.title)}</a>` : textCell(id || '');
}

// Layouts place the cell; the widget reads the selected value. Only canonical
// bindings can use matching workflow facts or compact away a repeated scope.
export function renderCell(cell, ctx, { f = null, place = 'row' } = {}) {
  const { raw, field, display } = cell;
  const w = widgetName(cell.widget);
  const label = cell.label || '';
  const detail = place === 'detail';
  if (!hasValue(raw)) return detail ? '<span class="muted">—</span>' : '';
  switch (w) {
    case 'priority': {
      const p = Number(raw);
      if (!/^\s*[0-4]\s*$/.test(String(raw))) return textCell(display || raw);
      return `${priorityIcon(p)}${detail ? esc(PRIORITY_NAMES[p]) : ''}`;
    }
    case 'status': {
      const status = String(raw);
      const workflow = isWorkflowStatus(field, ctx) && status === String(f?.status);
      const st = { status, cls: workflow ? f?.cls : 'unknown' };
      const text = esc(human(display || status));
      if (detail) return `${statusIcon(st, false)}${text}`;
      if (!workflow || !st.cls || st.cls === 'unknown') return `<span class="chip">${statusIcon(st, false)}${text}</span>`;
      return statusIcon(st);
    }
    case 'labels': return labelChips(f || { labels: [] }, ctx, detail ? Infinity : 2, { labels: raw, core: !detail && isCoreLabel(field) });
    case 'scope': return [].concat(raw).map((item) => {
      const id = refId(item);
      if (!detail && isCoreScope(field) && id === ctx.scopeId) return '';
      return scopeChip(id, ctx, { col: place === 'row' && isCoreScope(field) }) || textCell(id || '');
    }).join('');
    case 'activity-age': case 'date': {
      if (!detail) return isActivity(w, field) ? ageCell(f, raw, label) : dateCell(raw, label);
      const date = absDate(raw);
      if (!date) return '<span class="muted">—</span>';
      const day = isDateOnly(raw);
      return `<span title="${esc(day ? relDay(raw) : absTime(raw))}">${esc(`${date} · ${day ? relDay(raw) : relLong(raw)}`)}</span>`;
    }
    case 'person': return `${personBadge(String(raw))}${detail ? esc(String(raw)) : ''}`;
    case 'markdown': return detail ? `<div class="prose">${renderMarkdown(String(raw), ctx.resolveRef)}</div>` : markdownExcerpt(raw, label);
    case 'progress': { const pct = Math.round(Number(raw) * (Number(raw) <= 1 ? 100 : 1)); return `<span class="w-progress">${ring(pct, 14)}<span class="tnum">${pct}%</span></span>`; }
    case 'count': return `<span class="w-count tnum" title="${esc(label)}">${esc(fmtN(Number(raw)))}${label ? ` <span class="w-unit">${esc(label)}</span>` : ''}</span>`;
    // A kind most of a scope's records share ("task") says nothing in a row;
    // distinctive kinds (bug, decision, a custom kind) still show.
    case 'kind': return !detail && ambientKind(ctx, f, display || raw) ? '' : kindChip(display || raw);
    case 'blockers': return `<span class="t-blocked">${plural(typeof raw === 'number' ? raw : [].concat(raw).length, 'outside blocker')}</span>`;
    case 'boolean': return raw ? icon('check', 'w-bool') : '<span class="muted">No</span>';
    case 'identity': { const id = identityText(cell, f); return `<span class="rid" title="${esc(id)}">${esc(id)}</span>`; }
    case 'node-ref': case 'ref': case 'node_ref': return [].concat(raw).map((ref) => refCell(ref, ctx)).join('');
    default: {
      const items = [].concat(raw);
      const declaredRef = items.some((item) => typeof item === 'string' && ctx.index.byId.has(item))
        && isNodeRefField(ctx.index.byId.get(f?.id), field, ctx);
      if (declaredRef || items.some((item) => item?.['@id'])) {
        return items.map((item) => item?.['@id'] || (declaredRef && typeof item === 'string') ? refCell(item, ctx) : textCell(item)).join(' ');
      }
      const text = display ?? raw;
      return detail ? esc(text) : textCell(text);
    }
  }
}

// ---------------------------------------------------------------- reasons
const notLinked = () => `${icon('warning')}<span>Marked blocked, but no blocker is linked</span>`;
function blockersReason(row, f, ctx) {
  const life = row.lifecycle || {};
  const edges = life.effectiveBlockers || [];
  const hidden = life.blockedHidden || 0;
  if (edges.length) {
    const first = ctx.index.byId.get(edges[0].source);
    const ff = facts(first);
    const more = edges.length - 1 + hidden;
    return `${icon('blocked')}<span>Waiting on ${ff ? `<b>${esc(ff.displayId)}</b> ${esc(ff.title)}${ff.status ? ` · ${esc(human(ff.status))}` : ''}` : `<b>${esc(localName(edges[0].source))}</b> (not visible)`}${more ? ` · +${more} more` : ''}</span>`;
  }
  if (hidden) return `${icon('blocked')}<span>Waiting on ${plural(hidden, 'issue')} you can't see</span>`;
  if (life.markedBlocked || f.status === 'blocked') return notLinked();
  return '';
}
function parentReason(f, ctx) {
  if (!f.parent) return '';
  const p = facts(ctx.index.byId.get(f.parent));
  return `${icon('parent')}<span>${esc(p ? p.title : localName(f.parent))}</span>`;
}

function alsoWaitingReason(row, f, ctx, groupBlocker) {
  const life = row.lifecycle;
  const remaining = new Set((life?.effectiveBlockers || []).map((edge) => edge.source));
  remaining.delete(groupBlocker);
  const n = remaining.size + (life?.blockedHidden || 0);
  return n ? `<span>also waiting on ${plural(n, 'other blocker')}</span>` : parentReason(f, ctx);
}

function reasonFor(token, row, f, ctx, groupBlocker) {
  switch (token) {
    case 'blockers': return groupBlocker != null ? alsoWaitingReason(row, f, ctx, groupBlocker) : blockersReason(row, f, ctx) || parentReason(f, ctx);
    case 'marked-blocked': return blockersReason(row, f, ctx) || notLinked();
    case 'parent': return parentReason(f, ctx);
    case 'stale': return (row.lifecycle?.markedBlocked || f.status === 'blocked') && !(row.lifecycle?.effectiveBlockers || []).length && !row.lifecycle?.blockedHidden
      ? notLinked()
      : `${icon('warning')}<span>In progress, but untouched for ${esc(ago(f.lastActivity))}</span>`;
    case 'waiting-on-others': {
      const others = f.labels.filter((l) => /^waiting:/i.test(l)).map((l) => l.slice(8).trim()).filter((p) => p && p.toLowerCase() !== String(ctx.me || '').toLowerCase());
      if (!others.length) return parentReason(f, ctx);
      return `${others.map(personBadge).join('')}<span><b>${esc(others.map(cap).join(', '))}</b>${f.parent ? ` · ${esc(facts(ctx.index.byId.get(f.parent))?.title || '')}` : ''}</span>`;
    }
    case 'owner': {
      const started = f.startedAt ? `started ${ago(f.startedAt)} ago` : '';
      return f.assignee ? `${personBadge(f.assignee)}<span><b>${esc(f.assignee)}</b>${started ? ` · ${started}` : ''}</span>` : `<span>${started || 'No owner recorded'}</span>`;
    }
    case 'also-waiting': return alsoWaitingReason(row, f, ctx, groupBlocker);
    case 'none': return '';
    default: return row.lifecycle?.blocked ? blockersReason(row, f, ctx) || parentReason(f, ctx) : parentReason(f, ctx);
  }
}

// ---------------------------------------------------------------- row
// Rows without configured columns (e.g. relation endpoints) use display facts
// that actually exist. An absent status or priority does not get a glyph.
function fallbackCells(f) {
  return [
    { widget: 'priority', field: 'pl:fields.priority', raw: f.priority },
    { widget: 'identity', field: 'pl:@id', raw: f.id },
    { widget: 'status', field: 'pl:status', raw: f.status },
    { widget: 'kind', field: 'pl:kind', raw: f.kind },
    { widget: 'labels', field: 'pl:labels', raw: f.labels },
    { widget: 'scope', field: 'pl:scope', raw: f.scope },
    { widget: 'activity-age', field: 'pl:lastActivity', raw: ['done', 'canceled'].includes(f.cls) ? f.closedAt || f.lastActivity : f.lastActivity },
  ];
}
const titleCell = (cells) => cells.find((c) => widgetName(c.widget) === 'title' && hasValue(c.raw));
export const rowTitle = (cells, fallback) => { const c = titleCell(cells); return c ? String(c.display || c.raw) : fallback; };

// Both compact layouts keep the activity clock last, without conflating it
// with other date widgets. Repeated widget kinds may occupy the same slot.
function compactCells(row, ctx, f, place, cells) {
  const title = titleCell(cells);
  const excerpts = [];
  let priority = '', rid = '', glyph = '', meta = '', activity = '';
  let deferred = false;
  for (const column of cells) {
    if (column === title) continue;
    const cell = withWorkflowValue(column, row.node || ctx.index.byId.get(f.id), ctx);
    const w = widgetName(cell.widget);
    const html = renderCell(cell, ctx, { f, place });
    if (w === 'identity') rid += html;
    else if (w === 'status') {
      glyph += html;
      // The record can be both deferred and blocked; don't mistake a
      // Deferred status in the dependency reason for the row's own state.
      deferred ||= isWorkflowStatus(cell.field, ctx) && cell.raw === f.status
        && row.lifecycle?.lifecycle === 'deferred' && row.lifecycle.blocked;
    }
    else if (w === 'priority' && place === 'row') priority += html;
    else if (isActivity(w, cell.field)) activity += html;
    else if (w === 'markdown' && place === 'card' && html) excerpts.push(html);
    else meta += html;
  }
  return { priority, rid, glyph, meta: (deferred ? '<span class="chip">Deferred</span>' : '') + meta + activity, excerpts };
}

export function rowHTML(row, ctx, { reason, groupBlocker, tail: extraTail = '' } = {}) {
  const node = row.node && row.node['@id'] ? row.node : ctx.index.byId.get(row.id);
  if (!node) return '';
  const f = facts(node, row);
  const id = f.id;
  const cells = row.cells?.length ? row.cells : fallbackCells(f);
  const title = esc(rowTitle(cells, f.title));
  const { priority, rid, glyph, meta } = compactCells(row, ctx, f, 'row', cells);
  const why = reasonFor(row.reason ?? reason, row, f, ctx, groupBlocker);
  const sel = ctx.peek === id ? ' sel' : '';
  const flash = ctx.flash?.has(id) ? ' flash' : '';
  const unread = ctx.unread?.(id) ? '<span class="unread" title="Changed since you last looked"></span>' : '';
  return `<div class="row${sel}${flash}" data-open="${esc(id)}" data-nav="${esc(id)}" data-k="${ctx.nextKey()}" tabindex="-1" role="listitem">${unread}${priority}${rid}${glyph}<span class="title" title="${title}">${title}</span><span class="row-context"><span class="why${why ? '' : ' empty'}"${why ? ` title="${esc(why.replace(/<[^>]+>/g, ''))}"` : ''}>${why}</span><span class="tail">${extraTail}${meta}</span></span></div>`;
}

export function cardCells(row, ctx, f) {
  return compactCells(row, ctx, f, 'card', row.cells || []);
}
