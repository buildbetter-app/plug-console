// Shared presentation helpers for the render layer. Pure functions only: no
// state, no DOM access. Everything that turns a value into markup lives here or
// in a sibling render module, never in static/model.
import { esc } from '../md.js';

export { esc };

export const DAY = 86400000;
export const ts = (iso) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : null; };

// A calendar date ("2026-12-01") names a day, not an instant: it must never
// shift with the viewer's timezone. Timestamps keep their instant semantics.
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
export const isDateOnly = (v) => typeof v === 'string' && DATE_ONLY.test(v);
const calendarTime = (v) => {
  const t = ts(v);
  // UTC is just a coordinate for the calendar date, not its deadline.
  return t != null && new Date(t).toISOString().slice(0, 10) === v ? t : null;
};
const localDay = (time) => {
  const d = new Date(time);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n, i) => String(n).padStart(i ? 2 : 4, '0')).join('-');
};
export function isOverdue(value, now = Date.now()) {
  if (isDateOnly(value)) return calendarTime(value) != null && value < localDay(now);
  const t = ts(value);
  return t != null && t < now;
}
function span(ms) {
  const m = ms / 60000;
  if (m < 1) return null;
  if (m < 60) return `${Math.floor(m)}m`;
  const h = m / 60; if (h < 24) return `${Math.floor(h)}h`;
  const d = h / 24; if (d < 14) return `${Math.floor(d)}d`;
  if (d < 60) return `${Math.floor(d / 7)}w`;
  if (d < 365) return `${Math.floor(d / 30)}mo`;
  return `${Math.floor(d / 365)}y`;
}
// Age of a past instant ("3d"). Future instants are not clamped to "now".
export function rel(iso, now = Date.now()) {
  const t = ts(iso); if (t == null) return '—';
  if (t > now + 60000) return `in ${span(t - now)}`;
  return span(now - t) || 'now';
}
const UNIT = { m: 'minute', h: 'hour', d: 'day', w: 'week', mo: 'month', y: 'year' };
const words = (r) => { const n = parseInt(r, 10), u = r.replace(/\d+/, ''); return `${n} ${UNIT[u]}${n === 1 ? '' : 's'}`; };
export function relLong(iso) {
  const r = rel(iso); if (r === '—') return 'at an unknown time';
  if (r === 'now') return 'just now';
  if (r.startsWith('in ')) return `in ${words(r.slice(3))}`;
  return `${words(r)} ago`;
}
// Relative wording for a calendar day: today, tomorrow, in 3 days, 2 days ago.
export function relDay(v, now = Date.now()) {
  const calendar = isDateOnly(v);
  const t = calendar ? calendarTime(v) : ts(v);
  if (t == null) return '';
  const targetDay = calendar ? t : Date.parse(localDay(t));
  const n = (targetDay - Date.parse(localDay(now))) / DAY;
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  return n > 0 ? `in ${n} days` : `${-n} days ago`;
}
export const ago = (iso) => relLong(iso).replace(/ ago$/, '');
const FMT = new Map();
const fmt = (key, opts) => { let f = FMT.get(key); if (!f) { f = new Intl.DateTimeFormat(undefined, opts); FMT.set(key, f); } return f; };
export const absTime = (iso) => { if (isDateOnly(iso)) return absDate(iso); const t = ts(iso); return t == null ? '' : fmt('time', { dateStyle: 'medium', timeStyle: 'short' }).format(t); };
export function absDate(iso) {
  const calendar = isDateOnly(iso);
  const t = calendar ? calendarTime(iso) : ts(iso);
  if (t == null) return '';
  const year = calendar ? new Date(t).getUTCFullYear() : new Date(t).getFullYear();
  const thisYear = year === new Date().getFullYear();
  return fmt(`${calendar ? 'calendar' : 'date'}:${thisYear}`, {
    month: 'short', day: 'numeric', year: thisYear ? undefined : 'numeric', timeZone: calendar ? 'UTC' : undefined,
  }).format(t);
}
export const fmtN = (n) => (n === Infinity ? '5,000+' : Number.isFinite(n) ? n.toLocaleString() : String(n ?? ''));
export const plural = (n, w, ws = `${w}s`) => `${fmtN(n)} ${n === 1 ? w : ws}`;
export const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
export const human = (s) => cap(String(s ?? '').replace(/^[a-z]+:/i, '').replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim());
export const localName = (v) => String(v ?? '').split(/[#:/]/).pop();

// A few presentation bindings are not part of the compiled model yet. Read
// their declaration terms using the document's embedded namespace prefixes.
const vocabularies = { ui: 'https://plug.dev/ui#', pl: 'https://plug.dev/ontology#' };
function namespacePrefixes(doc, prefix) {
  const namespace = vocabularies[prefix];
  const contexts = [].concat(doc?.['@context'] ?? []).filter((entry) => entry && typeof entry === 'object');
  const context = Object.assign(Object.create(null), ...contexts);
  const prefixes = ['', `${prefix}:`, namespace];
  for (const [alias, definition] of Object.entries(context)) {
    if (alias !== prefix && (definition?.['@id'] ?? definition) === namespace) prefixes.push(`${alias}:`);
  }
  return prefixes;
}
export function graphTermKeys(doc, prefix, ...fields) {
  return new Set(namespacePrefixes(doc, prefix).flatMap((spelling) => fields.map((field) => spelling + field)));
}
export function graphTerms(doc, prefix) {
  const prefixes = namespacePrefixes(doc, prefix);
  return (object, term) => {
    if (!object) return undefined;
    for (const prefix of prefixes) {
      const key = prefix + term;
      if (Object.hasOwn(object, key)) return object[key];
    }
  };
}

export const refId = (v) => (v && typeof v === 'object' ? v['@id'] || v.id : v) || null;
export const typeKey = (type) => localName(refId(type)).toLowerCase();
export const typeNames = (node) => [].concat(node?.['@type'] || node?.type || []).map(typeKey);
export const matchesType = (node, types = []) => types.some((t) => typeNames(node).includes(typeKey(t)));

// Only a matching scope binding (or the default scope relation) establishes
// membership. Whether the edge is active is part of the index, not its label.
export function membershipEdges(index, node, archived = false) {
  const adjacent = archived ? index.archivedOutgoing : index.outgoing;
  return (adjacent.get(node['@id']) || []).filter((edge) => {
    const bindings = index.scopePolicies?.get(edge.target) ?? index.scopePolicies?.get('');
    const relation = String(edge.relation).split(/[#:]/).pop().replace(/^edges?[./]/i, '').replace(/([A-Z])/g, '-$1').toLowerCase();
    return bindings ? bindings.some((rule) => rule.relation === relation &&
      (!rule.targets.length || matchesType(index.byId.get(edge.target), rule.targets)) &&
      (!rule.sources.length || matchesType(index.byId.get(edge.source), rule.sources))) : relation === 'scope';
  });
}

// Only the adapter's legacy record namespace has a short-form ID. Do not
// guess one from the trailing path segment of an arbitrary opaque ID.
const LEGACY_RECORD_PREFIX = 'plug://legacy/';
export const shortLegacyId = (id) => typeof id === 'string' && id.startsWith(LEGACY_RECORD_PREFIX) ? id.slice(LEGACY_RECORD_PREFIX.length) : null;

function hash(s) { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }
export const hue = (s) => hash(s) % 360;
export const nsColor = (ns) => `oklch(0.68 0.11 ${hue(`ns:${ns}`)})`;
export const personColor = (p) => `oklch(0.58 0.12 ${hue(`person:${p}`)})`;

export function personBadge(name) {
  const initials = String(name).split(/[\s._@-]+/).filter(Boolean).map((x) => x[0]).join('').slice(0, 2).toUpperCase();
  return `<span class="person" style="background:${personColor(name)}" title="${esc(cap(String(name)))}">${esc(initials)}</span>`;
}

// Plug's workflow categories reduced to the lifecycle classes the glyphs use.
export const CATEGORY_CLASS = {
  done: 'done', completed: 'done', canceled: 'canceled', cancelled: 'canceled',
  wip: 'working', started: 'working', blocked: 'working', in_progress: 'working', 'in-progress': 'working',
  frozen: 'frozen', backlog: 'frozen', deferred: 'frozen',
  active: 'todo', unstarted: 'todo', triage: 'todo',
};
export const LIFECYCLE_CLASS = { done: 'done', canceled: 'canceled', deferred: 'frozen', frozen: 'frozen', working: 'working', blocked: 'working', todo: 'todo' };
export const LIFECYCLE_LABEL = { working: 'In progress', blocked: 'Blocked', todo: 'To do', deferred: 'Deferred', frozen: 'Deferred', done: 'Done', canceled: 'Canceled' };
