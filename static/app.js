import { statusIcon, priorityIcon, icon, PRIORITY_NAMES } from './icons.js';
import { createCatalogExplorer, inspectRelationship } from './render/ontology.js';
import { renderMarkdown, esc } from './md.js';
// The compiler is deliberately kept beside the legacy presentation. It turns
// the JSON-LD domain and UI graphs into plain view-models. Existing markup is
// still used below while the presentation migration is in progress.
import { compareRecordIds, compileWorkspace, compileScoped, buildNodePageModel, buildViewModel, graphIndex, scopeIndex, deriveLifecycle, isTerminalInScope, fieldValue, displayValue, homeScopeId, scopeMemberships, admittedRecordScopes } from './model/compiler.js';
import { legacyDigest, legacyNames, legacyRecordId, legacyScopeId, legacyScopeSlug, scopeKey } from './model/scope-identity.js';
import { renderView, renderNodePage, renderRollupDetail, nodePageChildren, configErrorItems, configNotice } from './render/views.js';
import {
  LIFECYCLE_LABEL, localName, human as humanTerm, absDate as calendarDate, isOverdue, graphTerms, graphTermKeys, shortLegacyId,
  refId, typeKey, typeNames, matchesType, membershipEdges,
} from './render/kit.js';
import { renderCell, facts, titleOf, scopeChip, hasValue, isHeaderIdentity, isWorkflowStatus, widgetName, withWorkflowValue } from './render/widgets.js';

// ---------------------------------------------------------------- utilities
const $ = (sel, el = document) => el.querySelector(sel);
const LS = {
  get(k, d) { try { const v = localStorage.getItem('plugc.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) {
    try { localStorage.setItem('plugc.' + k, JSON.stringify(v)); return true; }
    catch { return false; }
  },
};
const push = (m, k, v) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const DAY = 86400000;
const PAGE = 8;
const HEARTBEAT_LOST_MS = 45000;

function hash(s) { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }
const hue = (s) => hash(s) % 360;
const PROJ_HUES = [250, 30, 150, 300, 75, 195, 340, 110, 220, 5, 270, 170];
let projHueMap = new Map();
function assignProjectHues(names) {
  projHueMap = new Map(); const used = new Set();
  for (const n of [...names].sort()) {
    let i = hash(n) % PROJ_HUES.length, tries = 0;
    while (used.has(i) && tries++ < PROJ_HUES.length) i = (i + 1) % PROJ_HUES.length;
    used.add(i); projHueMap.set(n, PROJ_HUES[i]);
  }
}
const projColor = (p) => `oklch(0.7 0.13 ${projHueMap.get(p) ?? hue(p)})`;
const scopeColor = (node, id = node?.['@id']) => projColor(scopeKey(node) ? id : fieldValue(node, 'pl:name') || fieldValue(node, 'pl:title') || id);
const personColor = (p) => `oklch(0.58 0.12 ${hue('person:' + p)})`;
const nsColor = (ns) => `oklch(0.68 0.11 ${hue('ns:' + ns)})`;

const ts = (iso) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : null; };
function rel(iso, now = Date.now()) {
  const t = ts(iso); if (t == null) return '—';
  const m = Math.max(0, now - t) / 60000;
  if (m < 1) return 'now';
  if (m < 60) return `${Math.floor(m)}m`;
  const h = m / 60; if (h < 24) return `${Math.floor(h)}h`;
  const d = h / 24; if (d < 14) return `${Math.floor(d)}d`;
  if (d < 60) return `${Math.floor(d / 7)}w`;
  if (d < 365) return `${Math.floor(d / 30)}mo`;
  return `${Math.floor(d / 365)}y`;
}
function relLong(iso) {
  const r = rel(iso); if (r === '—') return 'at an unknown time';
  if (r === 'now') return 'just now';
  const n = parseInt(r, 10), u = r.replace(/\d+/, '');
  const word = { m: 'minute', h: 'hour', d: 'day', w: 'week', mo: 'month', y: 'year' }[u];
  return `${n} ${word}${n === 1 ? '' : 's'} ago`;
}
const ago = (iso) => relLong(iso).replace(/ ago$/, '');
const absTime = (iso) => { const t = ts(iso); return t == null ? '' : new Date(t).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); };
const absDate = (iso) => { const t = ts(iso); return t == null ? '' : new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: new Date(t).getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }); };
const fmtN = (n) => (n === Infinity ? '5,000+' : String(n));
const plural = (n, w, ws = w + 's') => `${fmtN(n)} ${n === 1 ? w : ws}`;
const prio = (it) => (it?.priority == null ? 5 : it.priority);
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const human = (s) => cap(String(s || '').replace(/[_-]+/g, ' '));
const shq = (s) => (/^[A-Za-z0-9._:/@%+=-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

// ---------------------------------------------------------------- state
const S = {
  snap: null, X: null, etag: null,
  domainGraph: null, uiGraph: null, model: null, compiled: null, configErrors: [], me: null,
  status: null,                  // stream health for the snapshot on screen
  lastBeat: 0, connLost: false,
  route: { view: 'inbox' }, peek: null, peekScope: null, selKey: null,
  collapsed: LS.get('collapsed', {}), expanded: {},
  read: LS.get('read', null),
  theme: LS.get('theme', 'system'),
  details: new Map(), pending: new Map(),
  prefs: { ...LS.get('prefs', {}) },
  chainOpen: new Set(), prevRevs: new Map(), flash: new Set(), q: '',
};
if (!S.read?.ids) S.read = { since: new Date(Date.now() - DAY).toISOString(), ids: {} };
function savePrefs(change) {
  const saved = { ...LS.get('prefs', S.prefs) };
  S.prefs = { ...saved, ...change(saved) };
  LS.set('prefs', S.prefs);
}

// ---------------------------------------------------------------- JSON-LD model bridge
// The server publishes the snapshot (legacy issue index, feed) and the domain
// graph together under one (boot, version). The browser shows a pair only when
// both halves match, so the footer revision is always the revision on screen.
// A failed graph read keeps the last complete pair, marked stale, and retries;
// with no pair yet, compiled views say what failed instead of loading forever.
const M = { snapshotError: null, error: null, uiError: null, pending: null, retry: 0, timer: null, uiRetry: 0, uiTimer: null };
const retiredBoots = new Set();
const CONTRACT_CHANGED = 'scope contract changed';
const retiredRequest = controller => controller.signal.reason === CONTRACT_CHANGED;
function artifactGraph(doc) {
  if (!doc || typeof doc !== 'object') return null;
  if (Array.isArray(doc['@graph'])) return doc;
  if (doc.graph && typeof doc.graph === 'object') return doc.graph;
  if (doc.domainGraph && typeof doc.domainGraph === 'object') return doc.domainGraph;
  if (doc.uiGraph && typeof doc.uiGraph === 'object') return doc.uiGraph;
  return doc;
}
async function getJSON(path, { timeout = 20000, headers = {}, controller = new AbortController(), readError = false } = {}) {
  const endpoint = path.split('?')[0];
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const r = await fetch(path, { cache: 'no-store', signal: controller.signal, headers });
    if (r.status === 304) return { status: 304, r };
    const json = /json/.test(r.headers.get('content-type') || '');
    if (!r.ok && !(readError && json)) throw new Error(`${endpoint} answered ${r.status}${r.statusText ? ` ${r.statusText}` : ''}`);
    if (!json) throw new Error(`${endpoint} did not return JSON`);
    return { status: r.status, r, body: await r.json() };
  } catch (e) { throw e?.name === 'AbortError' ? new Error(`${endpoint} timed out`) : e; }
  finally { clearTimeout(timer); }
}
const modelReady = () => !!(S.domainGraph && S.uiGraph && S.compiled);
const boardReady = () => ready() && modelReady();
const modelFailure = () => boardReady() ? null : M.snapshotError || M.error || M.uiError;
const retryDelay = n => Math.min(30000, 2000 * 2 ** n);
function scheduleRetry() {
  if (M.timer !== null) return;
  M.timer = setTimeout(() => { M.timer = null; loadSnapshot(); }, retryDelay(M.retry++));
}
function failUi(message) {
  M.uiError = message;
  if (M.uiTimer !== null) return;
  M.uiTimer = setTimeout(() => { M.uiTimer = null; loadUi(); }, retryDelay(M.uiRetry++));
}
let uiCandidate = null;
function rejectUi(previous) {
  const problem = S.configErrors[0]?.message || 'unknown compilation error';
  Object.assign(S, previous.state);
  if (location.href !== previous.href) replaceRoute(previous.href);
  failUi(`UI configuration could not be compiled: ${problem}`);
  render();
}
// Compile and show whatever complete model the browser holds. A fetched UI
// candidate does not replace the working configuration if compilation throws.
function publishModel() {
  S.me = (S.domainGraph && own(S.domainGraph, 'pl:me') ? S.domainGraph['pl:me'] : S.snap?.me) ?? null;
  if (S.domainGraph && (S.uiGraph || uiCandidate)) {
    const previous = uiCandidate && {
      state: {
        uiGraph: S.uiGraph, compiled: S.compiled, model: S.model, configErrors: S.configErrors,
        scoped: S.scoped, scopeNode: S.scopeNode, rollupDetail: S.rollupDetail,
        route: S.route, peek: S.peek, peekScope: S.peekScope,
      },
      href: location.href,
    };
    if (uiCandidate) { S.uiGraph = uiCandidate; uiCandidate = null; }
    compileModel({ resolveLocation: true });
    if (previous && !S.compiled) return rejectUi(previous);
    if (previous && !M.uiError) M.uiRetry = 0;
  }
  if (S.snap) render();
}
let uiFetching = null, uiAgain = false;
let uiController;
function loadUi() {
  if (uiFetching) { uiAgain = true; return uiFetching; }
  uiFetching = (async () => {
    do {
      uiAgain = false;
      clearTimeout(M.uiTimer); M.uiTimer = null;
      const controller = uiController = new AbortController();
      try {
        const { body } = await getJSON('/api/ui-graph', { controller });
        if (retiredRequest(controller)) continue;
        const graph = artifactGraph(body);
        if (!Array.isArray(graph?.['@graph'])) throw new Error('/api/ui-graph did not return a UI graph');
        uiCandidate = graph;
        M.uiError = null;
      } catch (e) {
        if (retiredRequest(controller)) continue;
        failUi(String(e?.message || e));
      }
      publishModel();
    } while (uiAgain);
  })().finally(() => { uiFetching = null; });
  return uiFetching;
}
const compactViewRef = (ref) => String(ref ?? '').replace(/^ui\/view\//, 'ui:view/');
function viewByRef(views, ref) {
  if (!ref || !views) return null;
  return (own(views, ref) ? views[ref] : Object.values(views).find((view) => compactViewRef(view['@id']) === compactViewRef(ref))) || null;
}
function viewKeyOf(ref) {
  const raw = String(refId(ref) || '');
  const match = raw.match(/(?:^|[:/])view[/:](.+)$/i);
  return viewByRef(S.compiled?.views, raw)?.id || (match ? match[1].replace(/[/:]+/g, '-') : raw.split(/[#:/]/).pop());
}
const pathKey = (parts) => parts.map(encodeURIComponent).join('/');
const viewPath = (id) => `v/${encodeURIComponent(id)}`;
// Decode each segment once; an encoded slash inside an ID is not a separator.
function routeParts(path, { bookmark = false } = {}) {
  const raw = String(path).replace(/^#/, '');
  if (raw === '' || raw === '/') return [];
  const parts = raw.replace(/^\//, '').replace(/\/$/, '').split('/');
  // Older bookmarks ignored empty segments. Keep declaration validation strict.
  if ((!bookmark && parts.includes('')) || /[?#]/.test(raw) || raw.includes('://')) return null;
  try { return (bookmark ? parts.filter(Boolean) : parts).map(decodeURIComponent); } catch { return null; }
}
function fixedRoute(parts) {
  const [head, a, b, c] = parts;
  if (parts.length === 2 && head === 'i') return { view: 'issue', id: a };
  if (parts.length === 3 && head === 'm') return { view: 'milestone', key: b, ...(a === '-' ? {} : { project: a }) };
  if (parts.length === 2 && head === 'v') return { view: 'v', viewId: a };
  if (parts.length === 4 && head === 'p' && b === 'v') return { view: 'v', viewId: c, project: a, scopeTail: viewPath(c) };
  return null;
}
const dynamicTemplate = (items) => items.find((n) => n.hrefTemplate || n.nodePage);
function isRecordTemplate(template) {
  return !!template && ['{@id}', '{slug}'].includes(fixedRoute(routeParts(template) || [])?.id);
}
// Keep sidebar and palette order from the section references. Routes also
// include declared hrefs that aren't listed in a section.
let navigationCache;
function navigation() {
  const manifest = S.compiled?.manifest;
  const ui = manifest ? S.uiGraph : null;
  if (navigationCache?.ui === ui && navigationCache?.graph === S.domainGraph) return navigationCache;
  const byId = new Map((manifest?.sidebar || []).map((it) => {
    const viewRef = refId(it.view);
    const key = viewKeyOf(viewRef);
    const parts = it.href ? routeParts(it.href) : null;
    const route = it.href ? (parts?.length ? pathKey(parts) : null) : key ? viewPath(key) : null;
    return [it.id, { ...it, viewRef, key, route, icon: it.icon || 'project', alternates: (it.alternateViews || []).map(viewKeyOf) }];
  }));
  const sections = (manifest?.sidebarSections || []).map((sec) => ({ ...sec, items: (sec.items || []).map((id) => byId.get(id)).filter(Boolean) }));
  const errors = [], declared = new Map(), dynamicPaths = new Map(), scopeAliasPaths = new Map(), byNode = new Map();
  const invalid = (id, path, value) => errors.push({ code: 'invalid_route', path, message: `${id}: invalid or conflicting navigation path ${value}` });
  const items = [...new Set(sections.length ? sections.filter((s) => !s.dynamic).flatMap((s) => s.items) : byId.values())].filter((n) => n.key);
  for (const n of new Set([...items, ...byId.values()])) {
    if (!n.key || !n.href) continue;
    const parts = n.route ? routeParts(n.route) : [];
    const fixed = fixedRoute(parts);
    const exactScope = parts.length === 2 && parts[0] === 'p' && scopes().ids.has(parts[1]);
    if (!n.route || declared.has(n.route) || exactScope || (fixed && (fixed.view !== 'v' || fixed.project || viewKeyOf(fixed.viewId) !== n.key))) {
      invalid(n.id, 'href', n.href); n.route = null;
    } else declared.set(n.route, n);
  }
  let recordSlugs;
  for (const sec of sections) {
    if (!sec.dynamic) continue;
    const tpl = dynamicTemplate(sec.items);
    const template = String(tpl?.hrefTemplate ?? '/p/{slug}');
    const recordLink = isRecordTemplate(template);
    const usesSlug = template.includes('{slug}');
    const substitution = /\{@id\}|\{slug\}/g;
    sec.entries = [];
    const sample = template.replace(substitution, 'node');
    const sampleParts = routeParts(sample);
    if (sample === template || /[{}]/.test(sample) || !sampleParts?.length || (fixedRoute(sampleParts) && !recordLink)) {
      invalid(tpl?.id || sec.id, 'hrefTemplate', template);
      continue;
    }
    const candidates = recordLink ? modelIndex().byId.values() : scopes().nodes;
    if (recordLink && usesSlug && !recordSlugs) {
      recordSlugs = new Map();
      for (const node of modelIndex().byId.values()) {
        const slug = fieldValue(node, 'pl:slug');
        if (slug) push(recordSlugs, String(slug), node);
      }
    }
    for (const node of candidates) {
      if (!matchesType(node, sec.sourceTypes)) continue;
      const raw = template.replace(substitution, (key) => encodeURIComponent(key === '{@id}' ? node['@id']
        : recordLink ? recordSlugToken(node, recordSlugs) : scopeToken(node)));
      const parts = routeParts(raw);
      const route = pathKey(parts);
      const otherScope = parts.length === 2 && parts[0] === 'p' && parts[1] !== node['@id'] && scopes().ids.has(parts[1]);
      if ((fixedRoute(parts) && !recordLink) || otherScope || declared.has(route) || dynamicPaths.has(route) || items.some((n) => n.route === route)) {
        invalid(tpl?.id || sec.id, 'hrefTemplate', template);
        continue;
      }
      const entry = { node, tpl, route, title: scopeTitle(node, tpl) };
      dynamicPaths.set(route, entry);
      if (!recordLink) {
        push(byNode, node['@id'], entry);
        if (modelIndex().typed && template !== '/p/{slug}') {
          const aliases = new Map();
          // Before readable tokens, typed templates spelled {slug} as the full
          // node URI. Keep those saved addresses working; they normalize here.
          if (usesSlug) {
            const full = pathKey(routeParts(template.replace(substitution, () => encodeURIComponent(node['@id']))));
            if (full !== route) aliases.set(full, { entry, token: node['@id'], generated: true });
          }
          for (const name of legacyNames(node)) {
            const tokens = legacyScopeTokens(name);
            const [, slug, id] = tokens;
            for (const token of tokens) {
              if (resolveScope(token) !== node) continue;
              const raw = template.replace(substitution, (key) => encodeURIComponent(key === '{@id}' && usesSlug ? id : token));
              const generated = token === id || (usesSlug && token === slug);
              aliases.set(pathKey(routeParts(raw)), { entry, token, generated });
            }
          }
          for (const [path, alias] of aliases) push(scopeAliasPaths, path, alias);
        }
      }
      sec.entries.push(entry);
    }
  }
  navigationCache = { ui, graph: S.domainGraph, items: items.filter((n) => n.route), sections, byId, declared, dynamicPaths, scopeAliasPaths, byNode, errors };
  return navigationCache;
}
function navTable() { return navigation().items; }
function navById(id) {
  const nav = navigation().byId.get(id);
  return nav?.route ? nav : null;
}
function navForRoute(route = S.route) {
  const items = navTable();
  const navId = route.layoutFor || route.navId;
  if (navId) return navById(navId);
  if (route.view === 'v') {
    const key = viewByRef(S.compiled?.views, route.viewId)?.id || (route.project ? viewKeyOf(route.viewId) : null);
    return items.find((n) => n.key === key) || items.find((n) => n.alternates.includes(key)) || null;
  }
  return items.find((n) => n.route === route.view) || null;
}
// With no route in the URL, open the workspace's declared default view.
function applyDefaultView() {
  const [path, query] = hashParts();
  const def = S.compiled?.manifest?.workspace?.defaultView;
  if (!['', '/'].includes(path) || !def) return;
  const key = viewKeyOf(def);
  const nav = navTable().find((item) => item.key === key);
  // A sidebar visit can use a saved alternate; startup names the default itself.
  const route = nav && savedLayout(nav) === key ? nav.route : viewPath(key);
  replaceRoute(`#/${route}${query}`);
}
function savedLayout(nav) {
  const key = S.prefs.alt?.[nav.id];
  if (key === nav.key || nav.alternates.includes(key)) return key;
  // Preserve preferences written before layout choices were keyed by nav ID.
  if (nav.key === MODEL_VIEW_IDS.blocked && S.prefs.blockedMode === 'issue' && nav.alternates.includes('blocked-by-issue')) return 'blocked-by-issue';
  return nav.key;
}
const declaredViewId = (route) => route.view === 'v' ? route.viewId : MODEL_VIEW_IDS[route.view];
function routeViewId(route = S.route) {
  const id = declaredViewId(route);
  // Explicit view links stay exact. An ordinary sidebar alias lands on the
  // user's last layout for that particular nav item.
  if (route.layoutFor || !route.navId) return id;
  const nav = navForRoute(route);
  if (!nav?.alternates.length || fixedRoute(routeParts(nav.route))) return id;
  const key = savedLayout(nav);
  return key === nav.key ? id : key;
}
function layoutHref(nav, href, query = '') {
  const params = new URLSearchParams(query);
  params.set('layoutFor', nav.id);
  return hashWithQuery(href.slice(1), params);
}
function navHref(nav) {
  const key = savedLayout(nav);
  // A nav item without an alias uses an exact /v/ link. Point the sidebar
  // directly at its saved layout without changing the meaning of /v/ URLs.
  return key !== nav.key && fixedRoute(routeParts(nav.route))
    ? layoutHref(nav, `#/${viewPath(key)}`) : `#/${nav.route}`;
}
function viewRoutePath(id) {
  return navTable().find((n) => n.key === viewKeyOf(id))?.route || viewPath(id);
}
function pageIdFor(node, workspace) {
  const pages = workspace?.manifest?.nodePages || [];
  const page = pages.find((p) => matchesType(node, p.sourceTypes)) || pages.find((p) => !p.sourceTypes?.length);
  return page ? page.id || page['@id'] : null;
}
// ---------------------------------------------------------------- scopes
// A route names a scope by exact @id, else by a unique slug, else by a unique
// legacy name. An ambiguous name resolves to nothing, never a guess.
const legacyScopeTokens = name => [name, legacyScopeSlug(name), legacyScopeId(name)];
function scopeTypes() {
  const manifest = S.compiled?.manifest;
  if (!manifest) return new Set();
  const items = new Map(manifest.sidebar.map((n) => [n.id, n]));
  const declared = manifest.sidebarSections.flatMap((section) => {
    if (!section.dynamic) return [];
    const template = dynamicTemplate(section.items.map((id) => items.get(id)).filter(Boolean));
    return isRecordTemplate(template?.hrefTemplate) ? [] : section.sourceTypes;
  });
  // A typed overview can be bookmarked even without sidebar navigation.
  // The compiler normalizes Overview and Detail to node-page.
  const ui = graphTerms(S.uiGraph, 'ui');
  const specs = graphIndex(S.uiGraph).byId;
  const pages = manifest.nodePages.filter((page) => {
    const layout = typeKey(ui(specs.get(page['@id']), 'layout'));
    return layout === 'overview' || (!declared.length && (page.views.length || ['', 'nodepage', 'node-page'].includes(layout)));
  });
  // Plug's core Project type is always a scope, even when the UI graph lists
  // no projects (a readable bookmark to an empty project still resolves).
  return new Set([...declared, ...pages.flatMap((p) => p.sourceTypes), 'Project'].map(typeKey));
}
function recordScopeId(node) {
  if (!node) return null;
  const index = modelIndex();
  if (index.typed) return homeScopeId(node, index);
  const edges = membershipEdges(index, node);
  const homes = edges.filter((edge) => fieldValue(edge.properties, 'home') === true);
  const targets = new Set((homes.length ? homes : edges).map((edge) => edge.target));
  if (targets.size) return targets.size === 1 ? targets.values().next().value : null;
  return projectedScopeId(node, index);
}
function projectedScopeId(node, index) {
  const legacy = refId(fieldValue(node, 'pl:scope'));
  return legacy && !membershipEdges(index, node, true).some((edge) => edge.target === legacy) ? legacy : null;
}
let scopeCache;
function scopes() {
  const index = modelIndex();
  const ui = S.compiled ? S.uiGraph : null;
  if (scopeCache?.index === index && scopeCache.ui === ui) return scopeCache;
  const want = scopeTypes();
  const targets = new Set(index.scopePolicies.keys());
  for (const rule of index.scopePolicies.get('') || []) for (const type of rule.targets) want.add(type);
  // Recognize the type of an observed scope even for its empty peers. A
  // navigation declaration or an active member is not required on each node.
  const memberships = new Map();
  for (const n of index.byId.values()) {
    const members = new Set((index.typed ? scopeMemberships(n, index) : membershipEdges(index, n)).map((edge) => edge.target));
    for (const id of members) targets.add(id);
    if (!index.typed && !members.size) {
      const projected = projectedScopeId(n, index);
      if (projected) members.add(projected);
    }
    if (members.size) memberships.set(n, members);
  }
  for (const target of targets) for (const type of typeNames(index.byId.get(target))) want.add(type);
  const nodes = [...index.byId.values()].filter((n) => index.typed ? scopeKey(n) : targets.has(n['@id']) || typeNames(n).some((t) => want.has(t)));
  const ids = new Set(nodes.map((n) => n['@id']));
  const bySlug = new Map(), byName = new Map(), byKey = new Map(), byLocal = new Map(), legacyAliases = new Map();
  const open = new Map(), memberTypes = new Map(), recordTotals = new Map();
  for (const n of nodes) {
    const slug = fieldValue(n, 'pl:slug'), name = fieldValue(n, 'pl:name');
    if (slug) push(bySlug, String(slug), n);
    if (!index.typed && name) push(byName, String(name), n);
    if (index.typed) {
      push(byKey, scopeKey(n), n);
      push(byLocal, scopeLocalId(n), n);
      const aliases = new Set(legacyNames(n).flatMap(legacyScopeTokens));
      for (const alias of aliases) if (alias) push(legacyAliases, alias, n);
    }
  }
  const { work, nonWork } = scopeWorkTypes(index, memberships);
  const ctx = { domain: S.domainGraph, index };
  for (const [n, members] of memberships) {
    const nodeTypes = typeNames(n).filter((type) => !nonWork.has(type));
    const types = nodeTypes.filter((type) => work.has(type));
    const visibleWork = types.length && !ids.has(n['@id']) && fieldValue(n, 'visible', ctx);
    // A published record total can include types with no collection view.
    const stored = nodeTypes.length && fieldValue(n, 'pl:derived') !== true;
    if (!stored && !visibleWork) continue;
    for (const id of members) {
      if (!ids.has(id)) continue;
      if (stored) {
        const total = recordTotals.get(id) || { count: 0, types: new Set() };
        total.count++;
        for (const type of nodeTypes) total.types.add(type);
        recordTotals.set(id, total);
      }
      if (!visibleWork) continue;
      const kinds = memberTypes.get(id) || new Set();
      for (const type of types) kinds.add(type);
      memberTypes.set(id, kinds);
      if (!isTerminalInScope(n, S.domainGraph, index, id)) open.set(id, (open.get(id) || 0) + 1);
    }
  }
  scopeCache = { index, ui, nodes, ids, bySlug, byName, byKey, byLocal, legacyAliases, open, memberTypes, recordTotals, nonWork };
  return scopeCache;
}
const isScopeNode = (n) => !!n && scopes().ids.has(n['@id']);
const collectionLayouts = new Set(['list', 'grouped', 'grouped-list', 'board', 'bottleneck']);
function scopeWorkTypes(index, memberships) {
  const work = new Set(), feeds = new Set();
  // Catalogs and edges aren't records, even when a view lists them.
  const nonWork = new Set(['ontology', 'nodetype', 'field', 'status', 'workflow', 'transition', 'edge']);
  const workspace = S.compiled;
  if (!workspace) return { work, nonWork };
  const specs = graphIndex(S.uiGraph);
  const ui = graphTerms(S.uiGraph, 'ui');
  const byId = new Map(workspace.viewModels.map((view) => [view['@id'], view]));
  const errors = new Map();
  for (const error of workspace.configErrors) if (error.view) push(errors, error.view, error);
  for (const spec of specs.nodes) {
    const view = byId.get(spec['@id']);
    const declaredLayout = typeKey(ui(spec, 'layout'));
    if (!view && (matchesType(spec, ['nodepage']) || (!declaredLayout && !matchesType(spec, ['view'])))) continue;
    // The manifest also validates the scoped-only declarations that don't
    // have a workspace model. A summary tile doesn't expose a record list.
    if ((view?.configErrors ?? errors.get(viewKeyOf(spec['@id'])))?.length) continue;
    // Declared layout names vary (groupedList, bottleneckGrouping); classify
    // them by family, as the compiler does.
    const family = /^bottleneck/.test(declaredLayout) ? 'bottleneck' : /^grouped/.test(declaredLayout) ? 'grouped' : declaredLayout;
    const layout = view?.layout ?? (family || 'list');
    const target = layout === 'feed' ? feeds : collectionLayouts.has(layout) && !(view?.tile ?? ui(spec, 'tile')) ? work : null;
    if (!target) continue;
    const sources = view?.sourceTypes ?? [].concat(ui(spec, 'sourceTypes') ?? ui(spec, 'source') ?? ui(spec, 'sourceType') ?? []);
    for (const type of sources.map(typeKey).filter(Boolean)) target.add(type);
    if (!sources.length && target === work) {
      for (const row of view?.rows || []) for (const type of typeNames(row.node)) work.add(type);
    }
  }
  const missing = new Set([...memberships.keys()].flatMap(typeNames).filter((type) => !work.has(type) && !nonWork.has(type)));
  if (missing.size) addRelationWorkTypes(work, index, missing, { pages: workspace.manifest.nodePages, specs: specs.byId, ui, errors });
  for (const type of feeds) if (!work.has(type)) nonWork.add(type);
  return { work, nonWork };
}
function addRelationWorkTypes(work, index, missing, { pages, specs, ui, errors }) {
  // Relation panels don't declare their endpoint types. Ask the compiler
  // for those rows, only on nodes linked to types a badge could still count.
  const endpoints = new Set(index.nodes.filter((node) => typeNames(node).some((type) => missing.has(type))).map((node) => node['@id']));
  const anchors = new Set();
  for (const edge of index.edges) {
    if (endpoints.has(edge.source)) anchors.add(index.byId.get(edge.target));
    if (endpoints.has(edge.target)) anchors.add(index.byId.get(edge.source));
  }
  const panelIndex = (error) => /^relations\[(\d+)\](?:\.|$)/.exec(error.path)?.[1];
  for (const page of pages) {
    if (!page.relations.length) continue;
    const problems = errors.get(viewKeyOf(page['@id'])) || [];
    if (problems.some((error) => panelIndex(error) == null)) continue;
    const invalid = new Set(problems.map(panelIndex).map(Number));
    const spec = specs.get(page['@id']);
    const relations = [].concat(ui(spec, 'relations') ?? ui(spec, 'panels') ?? []).filter((_, i) => !invalid.has(i));
    if (!relations.length) continue;
    // Only resolve the already-validated panel declarations, not fields or
    // child views on every matching page.
    const projection = { '@id': page['@id'], sourceTypes: page.sourceTypes, relations };
    for (const currentNode of anchors) {
      if (!matchesType(currentNode, page.sourceTypes)) continue;
      const model = buildNodePageModel(projection, S.domainGraph, null, { index, currentNode });
      for (const panel of model.resolvedRelations) for (const row of panel.rows) for (const type of typeNames(row.node)) {
        if (missing.delete(type)) work.add(type);
      }
      if (!missing.size) return;
    }
  }
}
function resolveScope(token, allowExactNode = false) {
  if (!token || !S.domainGraph) return null;
  const c = scopes();
  if (c.ids.has(token)) return c.index.byId.get(token);
  if (c.index.typed) {
    const aliases = new Set([...(c.byKey.get(token) || []), ...(c.bySlug.get(token) || []), ...(c.legacyAliases.get(token) || [])]);
    if (aliases.size) return aliases.size === 1 ? aliases.values().next().value : null;
    // A bare local ID (`proj-ops`) is accepted only when no key, slug or
    // legacy alias claims the token, so older bookmarks resolve as before.
    const local = c.byLocal.get(token) || [];
    return local.length === 1 ? local[0] : null;
  }
  const slug = c.bySlug.get(token) || [];
  if (slug.length) return slug.length === 1 ? slug[0] : null;
  const name = c.byName.get(token) || [];
  if (name.length) return name.length === 1 ? name[0] : null;
  // Exact scoped view links can address undeclared nodes, but a non-scope ID
  // must not steal a scope's known alias.
  return allowExactNode ? c.index.byId.get(token) || null : null;
}
// A typed scope's immutable local ID (the part after `type/` in its key).
function scopeLocalId(n) {
  const key = scopeKey(n);
  return key ? key.slice(key.indexOf('/') + 1) : null;
}
// A scope's URL token. Typed scopes use their immutable local ID (`proj-ops`)
// when it resolves back to exactly that scope, so addresses stay readable and
// survive renames; legacy scopes use an unambiguous slug. Otherwise the @id.
function scopeToken(n) {
  if (modelIndex().typed) {
    const local = scopeLocalId(n);
    return local && local !== n['@id'] && resolveScope(local) === n ? local : n['@id'];
  }
  const slug = fieldValue(n, 'pl:slug');
  return slug && scopes().bySlug.get(String(slug))?.length === 1 && !scopes().ids.has(String(slug)) ? String(slug) : n['@id'];
}
function scopeTitle(node, tpl) {
  const value = tpl?.titleField && fieldValue(node, tpl.titleField, { domain: S.domainGraph, index: modelIndex() });
  return String(displayValue(value)).trim() || titleOf(node) || localName(node['@id']);
}
function navTemplate(node, route = S.route) {
  const entries = navigation().byNode.get(node?.['@id']);
  return entries?.find((e) => e.route === route.scopePath) || entries?.[0];
}
// The token an address uses for a scope @id (see scopeToken).
function scopeAddress(id) {
  if (!modelIndex().typed) return id;
  const node = modelIndex().byId.get(id);
  return node && scopes().ids.has(id) ? scopeToken(node) : id;
}
// Milestone paths reserve `-` for the workspace, so a scope whose readable
// token is `-` keeps its exact URI there.
function milestoneScopeToken(id) {
  const token = scopeAddress(id);
  return token === '-' ? id : token;
}
const canonicalScopeHref = (n) => `#/p/${encodeURIComponent(modelIndex().typed ? scopeToken(n) : n['@id'])}`;
function scopedRouteHref(node, route, viewId, token = modelIndex().typed ? scopeToken(node) : node['@id']) {
  const path = `p/${encodeURIComponent(token)}/${route}`;
  const { declared, dynamicPaths } = navigation();
  // A template (or a workspace alias) may already own the readable path.
  // The reserved scoped view route still addresses the exact list and scope.
  return declared.has(path) || dynamicPaths.has(path)
    ? `${canonicalScopeHref(node)}/${viewPath(viewId)}` : `#/${path}`;
}
function scopeHref(n) {
  const entry = navTemplate(n);
  return entry ? `#/${entry.route}` : canonicalScopeHref(n);
}
// Recognize an unrestricted or visibility-only collection without looking at
// today's rows, which could make a narrower filter appear unrestricted.
function includesVisibleRecords(filter, ui) {
  if (filter == null || filter === true || filter === '') return true;
  const visible = (field) => ['visible', 'derived/visible', 'derived.visible'].includes(String(field).split(/[#:]/).pop());
  if (typeof filter === 'string') return visible(filter.trim());
  if (Array.isArray(filter)) return filter.every((part) => includesVisibleRecords(part, ui));
  if (typeof filter !== 'object') return false;
  const keys = Object.keys(filter).length;
  if (keys === 1) {
    const all = ui(filter, 'all') ?? ui(filter, 'and');
    if (all != null) return [].concat(all).every((part) => includesVisibleRecords(part, ui));
    const any = ui(filter, 'any') ?? ui(filter, 'or');
    if (any != null) return [].concat(any).some((part) => includesVisibleRecords(part, ui));
  }
  const field = ui(filter, 'field') ?? ui(filter, 'path') ?? ui(filter, 'property') ?? ui(filter, 'derived');
  return visible(field) && (keys === 1 || (keys === 2 && (ui(filter, 'exists') === true || ui(filter, 'eq') === true)));
}
// The overview and drawer share a shortcut to the primary collection, not
// whichever alternate was last chosen for ordinary sidebar navigation.
function scopeCollectionLink(node) {
  const { index, memberTypes, nonWork } = scopes();
  const id = node['@id'];
  let types = memberTypes.get(id);
  if (!types?.size) {
    const rules = index.scopePolicies.get(id) ?? index.scopePolicies.get('') ?? [];
    const bindings = rules.filter((rule) => !rule.targets.length || matchesType(node, rule.targets));
    if (bindings.length && bindings.every((rule) => rule.sources.length)) {
      types = new Set(bindings.flatMap((rule) => rule.sources).filter((type) => !nonWork.has(type)));
    }
  }
  const ui = graphTerms(S.uiGraph, 'ui');
  const specs = graphIndex(S.uiGraph).byId;
  const qualifies = (view, requiredTypes) => {
    if (!view || view.tile || view.configErrors.length || !collectionLayouts.has(view.layout)) return false;
    const sources = new Set(view.sourceTypes.map(typeKey).filter((type) => !nonWork.has(type)));
    if (view.sourceTypes.length && (!sources.size || (requiredTypes && [...requiredTypes].some((type) => !sources.has(type))))) return false;
    const spec = specs.get(view['@id']);
    return !ui(spec, 'sections')?.length && includesVisibleRecords(ui(spec, 'filter'), ui);
  };
  const shortcut = (nav, view) => {
    const path = nav.alternates.length ? viewPath(view.id) : nav.route;
    return { id: nav.id, href: scopedRouteHref(node, path, view.id), label: nav.title || view.title };
  };
  const workspace = S.compiled;
  const primary = (item) => viewByRef(workspace.views, item.viewRef);
  const items = navTable();
  for (const item of items) {
    const view = primary(item);
    if (qualifies(view, types)) return shortcut(item, view);
  }
  // A scoped-only collection can declare its own membership (e.g. outgoing
  // edges). Validate it in this scope rather than applying workspace coverage.
  for (const item of items) {
    if (primary(item)) continue;
    const view = compileScoped(S.domainGraph, S.uiGraph, { viewId: item.viewRef, currentNode: node, params: workspace.manifest.params }).viewModels[0];
    if ((refId(view?.scope) === id || ['current', 'currentnode'].includes(typeKey(view?.scope))) && qualifies(view)) return shortcut(item, view);
  }
  return null;
}
// The legacy record index keys projects by name; only legacy paths use this.
// Use a type-specific noun only when the graph accounts for the whole total.
function memberNoun(node) {
  const total = scopes().recordTotals.get(node['@id']);
  return total?.count === node['pl:recordCount'] && total?.types.size === 1
    ? human(total.types.values().next().value).toLowerCase() : 'record';
}

// The URL layers temporary values over saved preferences for this compilation.
function modelParams() {
  const overlay = Object.entries(S.route.prefs || {}).map(([name, pref]) => [name, pref.value]);
  return { ...(S.me ? { me: S.me } : {}), ...S.prefs, ...Object.fromEntries(overlay) };
}
function compileModel({ resolveLocation = false } = {}) {
  if (!S.domainGraph || !S.uiGraph) return;
  try {
    let params = modelParams();
    // Install the new workspace before resolving the current address. A UI
    // edit can add or retarget an alias without changing the URL.
    S.compiled = compileWorkspace(S.domainGraph, S.uiGraph, { params });
    if (resolveLocation) {
      const priorPrefs = JSON.stringify(S.route.prefs);
      applyDefaultView();
      resolvePublishedRoute();
      if (JSON.stringify(S.route.prefs) !== priorPrefs) {
        params = modelParams();
        S.compiled = compileWorkspace(S.domainGraph, S.uiGraph, { params });
      }
    }
    const workspace = S.compiled;
    S.model = workspace.manifest;
    S.scopeNode = S.route.scopeId ? modelIndex().byId.get(S.route.scopeId) || null : null;
    const node = S.scopeNode;
    let scoped = null;
    S.rollupDetail = null;
    if (S.route.view === 'milestone') S.rollupDetail = compileRollupDetail(params);
    else if (node && S.route.view === 'project') {
      const pageId = navTemplate(node)?.tpl?.nodePage || pageIdFor(node, workspace);
      if (pageId) scoped = compileScoped(S.domainGraph, S.uiGraph, { pageId, currentNode: node, params });
    } else if (node && routeViewId()) {
      scoped = compileScoped(S.domainGraph, S.uiGraph, { viewId: routeViewId(), currentNode: node, params });
    }
    S.scoped = scoped;
    const seen = new Set();
    S.configErrors = [...workspace.configErrors, ...navigation().errors, ...(scoped?.configErrors || [])].filter((e) => {
      const key = JSON.stringify([e.code, e.view, e.path, e.message]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } catch (error) {
    S.compiled = null; S.scoped = null; S.model = null; S.rollupDetail = null;
    S.configErrors = [{ code: 'model_compile', message: String(error?.message || error) }];
  }
}

// ---------------------------------------------------------------- rollups (milestone and epic detail)
// The detail page shows the same compiled rollup as its row. Routes carry the
// rollup ID; old bookmarks (#/m/<project>/label:M2, parent:<id>) still resolve.
function rollupKeyOf(r) { return r.rollupId || r.id; }
function rollupHref(r) {
  const scope = S.scopeNode;
  const owner = scope && (compiledViewForRoute() || S.scoped?.nodePageModels.flatMap((page) => page.views).find((view) => view.rollups?.includes(r)));
  // The compiler owns identity. Carry the scoped source for the return link
  // separately, without decoding or reconstructing the opaque rollup ID.
  const query = owner ? `?${new URLSearchParams({ rollupView: owner['@id'] })}` : '';
  return `#/m/${pathKey([scope ? milestoneScopeToken(scope['@id']) : '-', rollupKeyOf(r)])}${query}`;
}
function findRollup(key, { legacy = false, views = S.compiled.viewModels } = {}) {
  const shortcut = key.toLowerCase();
  const matches = views.flatMap((view) => (view.rollups || []).filter((r) => {
    if (!legacy) return r.rollupId === key;
    if (S.route.project && (!S.scopeNode || refId(r.scopeNode) !== S.scopeNode['@id'])) return false;
    return r.id === key || r.parentKey?.toLowerCase() === shortcut ||
      (shortcut.startsWith('label:') && r.labelKeys.includes(shortcut.slice(6)));
  }).map((rollup) => ({ view, rollup })));
  const [first, ...rest] = matches;
  if (!first || !rest.length) return first || null;
  if (!legacy) return null;
  // An alternate may declare the very same rollup. Prefer the first such
  // declaration, but don't guess between different rollups sharing an alias.
  const identity = (r) => JSON.stringify([refId(r.scopeNode), refId(r.header), r.kind, r.labelKey, [...r.children].sort()]);
  const expected = identity(first.rollup);
  return rest.every(({ rollup }) => identity(rollup) === expected) ? first : null;
}
function compileRollupDetail(params) {
  const typed = modelIndex().typed;
  if (typed && S.route.project && !S.scopeNode) return { listHref: '#/', listTitle: 'Workspace' };
  const resolve = (rollupId, viewId, currentNode) => compileScoped(S.domainGraph, S.uiGraph, { rollupId, viewId, currentNode, params }).rollupDetail;
  const key = S.route.key;
  const sourceRef = S.route.rollupView;
  // A legacy outer scope token can name a home rather than the scope in
  // which the row was evaluated. A typed bookmark must match its scope.
  const currentNode = typed ? S.scopeNode : null;
  const scopedDetail = S.scopeNode && sourceRef && resolve(key, sourceRef, currentNode);
  let detail = scopedDetail || resolve(key, undefined, currentNode);
  let source;
  if (detail) {
    source = findRollup(detail.rollupId);
  } else {
    // Shared records can be separate workspace rows and still form a single
    // label rollup in the cohort named by a legacy shortcut.
    const views = currentNode && key.toLowerCase().startsWith('label:')
      ? S.compiled.viewModels.filter(view => view.layout === 'rollup').flatMap(view =>
        compileScoped(S.domainGraph, S.uiGraph, { viewId: view['@id'], currentNode, params }).viewModels)
      : S.compiled.viewModels;
    source = findRollup(key, { legacy: true, views });
    if (source) detail = resolve(source.rollup.rollupId, source.view['@id'], S.scopeNode);
  }
  if (source && detail) {
    const route = viewRoutePath(source.view.id);
    // A workspace ID returns to its workspace view. A scoped legacy bookmark
    // names a home scope explicitly, even though it resolved via a workspace row.
    const scope = key === source.rollup.rollupId && !typed ? null : S.scopeNode;
    const listHref = scope ? scopedRouteHref(scope, route, source.view.id, scopeToken(scope)) : `#/${route}`;
    return { ...detail, listHref, listTitle: source.view.title };
  }
  if (scopedDetail) {
    const spec = graphIndex(S.uiGraph).byId.get(sourceRef);
    return { ...detail, listHref: `${canonicalScopeHref(S.scopeNode)}/${viewPath(viewKeyOf(sourceRef))}`, listTitle: fieldValue(spec, 'ui:title') || viewKeyOf(sourceRef) };
  }
  const nav = navTemplate(S.scopeNode)?.tpl;
  return { ...detail, listHref: S.scopeNode ? scopeHref(S.scopeNode) : '#/', listTitle: S.scopeNode ? scopeTitle(S.scopeNode, nav) : 'Workspace' };
}
window.plugConsole = {
  get model() { return S.model; },
  get compiled() { return S.compiled; },
  get configErrors() { return S.configErrors; },
  get graph() { return S.domainGraph; },
  get uiGraph() { return S.uiGraph; },
  recompile: compileModel,
};
// Re-render after a UI graph revision or validation error. The compiler is
// intentionally independent of presentation, but a live edit must become
// visible in the already-open browser without a manual route change.
// The presentation lane can subscribe without depending on this module's
// private state. The detail stays plain JSON and contains no DOM nodes.
window.addEventListener('plug-model-refresh', () => { loadUi(); });

// ---------------------------------------------------------------- theme
function applyTheme() {
  const sys = matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  document.documentElement.dataset.theme = S.theme === 'system' ? sys : S.theme;
}
applyTheme();
matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);

// ---------------------------------------------------------------- lifecycle model
// One classifier decides an issue's state everywhere (lists, counts, progress):
// done > canceled > deferred > blocked > in progress > to do.
const isTerminal = (it) => it.cls === 'done' || it.cls === 'canceled';
const isOpen = (it) => !isTerminal(it);
const isFrozen = (it) => it.cls === 'frozen';
const markedBlocked = (it) => it.status === 'blocked';
const isBlocked = (it) => isOpen(it) && (it.blockedBy.length > 0 || it.blockedHidden > 0 || markedBlocked(it));
const recordedWorking = (it) => it.cls === 'working' && !markedBlocked(it);
function stateOf(it) {
  if (isTerminal(it)) return it.cls;
  if (isFrozen(it)) return 'frozen';
  if (isBlocked(it)) return 'blocked';
  if (recordedWorking(it)) return 'working';
  return 'todo';
}
const waitingOn = (it) => it.labels.filter((l) => /^waiting:/i.test(l)).map((l) => l.slice(8).trim().toLowerCase()).filter(Boolean);

function buildIndex(snap) {
  const byId = new Map(), children = new Map(), dependents = new Map(), related = new Map(), nsValues = new Map();
  const itemsById = new Map();
  for (const it of snap.items) { byId.set(it.id, it); push(itemsById, it.id, it); }
  for (const it of snap.items) {
    if (it.parent) push(children, it.parent, it.id);
    // "Holding up" reverses Plug's effective blockers, never raw links: a link to
    // a closed prerequisite is satisfied and holds nothing up.
    if (isOpen(it)) for (const b of new Set(it.blockedBy)) push(dependents, b, it.id);
    for (const l of it.links) if (l.kind !== 'blocks' && l.kind !== 'conditional-blocks') {
      push(related, it.id, { id: l.to, kind: l.kind, dir: 'out' }); push(related, l.to, { id: it.id, kind: l.kind, dir: 'in' });
    }
    for (const l of it.labels) {
      const i = l.indexOf(':');
      if (i > 0) { const ns = l.slice(0, i).toLowerCase(); if (!nsValues.has(ns)) nsValues.set(ns, new Map()); const m = nsValues.get(ns); m.set(l.slice(i + 1), (m.get(l.slice(i + 1)) || 0) + 1); }
    }
  }
  const perProject = new Map(), labelCounts = new Map();
  for (const it of snap.items) {
    perProject.set(it.project, (perProject.get(it.project) || 0) + 1);
    for (const l of it.labels) { const k = it.project + '\u0000' + l; labelCounts.set(k, (labelCounts.get(k) || 0) + 1); }
  }
  // A label on most of a project's issues says nothing about any one of them.
  const ambient = new Set();
  for (const [k, n] of labelCounts) { const total = perProject.get(k.split('\u0000')[0]) || 0; if (total >= 10 && n >= 0.6 * total) ambient.add(k); }
  assignProjectHues(snap.projects.map((p) => p.name));
  const downCache = new Map(), depthCache = new Map();
  const X = { byId, itemsById, children, dependents, related, nsValues, ambient };
  X.openDependents = (id) => (dependents.get(id) || []).map((d) => byId.get(d)).filter(Boolean);
  X.downstream = (id) => {
    if (downCache.has(id)) return downCache.get(id);
    const seen = new Set(); const stack = [id];
    while (stack.length && seen.size < 5000) { const cur = stack.pop(); for (const d of dependents.get(cur) || []) if (d !== id && !seen.has(d)) { seen.add(d); stack.push(d); } }
    const n = seen.size >= 5000 ? Infinity : seen.size;
    downCache.set(id, n); return n;
  };
  // Longest chain of effective blockers above an issue (cycle-safe, memoised).
  X.depth = (id, stack = new Set()) => {
    if (depthCache.has(id)) return depthCache.get(id);
    if (stack.has(id)) return 0;
    stack.add(id);
    let d = 0; for (const b of byId.get(id)?.blockedBy || []) d = Math.max(d, 1 + X.depth(b, stack));
    stack.delete(id);
    depthCache.set(id, d); return d;
  };
  X.kids = (id) => (children.get(id) || []).map((c) => byId.get(c)).filter(Boolean);
  return X;
}

function stats(members) {
  const s = { total: members.length, done: 0, canceled: 0, working: 0, blocked: 0, todo: 0, frozen: 0, closed14: 0 };
  const cutoff = Date.now() - 14 * DAY;
  for (const it of members) {
    const st = stateOf(it);
    s[st]++;
    if (st === 'done') { const c = ts(it.closedAt); if (c && c >= cutoff) s.closed14++; }
  }
  s.finished = s.done + s.canceled;
  const counted = s.total - s.canceled; // canceled work is neither progress nor remaining
  s.pct = counted ? Math.round((100 * s.done) / counted) : 0;
  s.remaining = s.total - s.finished;
  return s;
}

// ---------------------------------------------------------------- read state
let readEventIds, readEventFacts, readSince;
const pendingReadIntents = new Set();
function useReceipts(read) {
  S.read = read;
  readEventIds = new Set(Array.isArray(read.events) ? read.events : []);
  readEventFacts = new Map(Object.entries(read.eventFacts || {}));
  readSince = ts(read.since) ?? 0;
}
useReceipts(S.read);
const FEED_RECEIPT_WINDOW = 14 * DAY; // Matches the server's FEED_DAYS.
const rawFeedEvents = (view) => view?.rawEvents ?? view?.events ?? [];
const feedViews = (views = []) => views.filter((v) => v.layout === 'feed' && !v.configErrors?.length);
const pageFeeds = () => feedViews((S.scoped?.nodePageModels || []).flatMap((page) => page.views || []));
const recordFeeds = (id) => id ? feedViews(recordPageModel(recordNode(id))?.views) : [];
function publishedEvents() {
  const id = S.route.view === 'issue' ? S.route.id : S.peek;
  return [...feedViews(S.compiled?.viewModels), ...feedViews(S.scoped?.viewModels), ...pageFeeds(), ...recordFeeds(id)].flatMap(rawFeedEvents);
}
function isUnread(ev) {
  for (const { preview, requested, original } of pendingReadIntents) {
    const event = preview && samePublication(original, S.snap) &&
      !supersedes(observedPublication, original) && requested.get(ev.id);
    if (event && event.nodeId === ev.nodeId && sameReceiptPayload(event, ev) &&
        (!ev.scopeNodes || ev.scopeNodes.some(scope => event.scopeNodes?.includes(scope)))) return false;
  }
  return isUnreadConfirmed(ev);
}

function isUnreadConfirmed(ev) {
  const t = ts(ev.time);
  if (ev.id == null || t == null || t <= readSince) return false;
  const facts = readEventFacts.get(ev.id);
  if (ev.scopeNodes) {
    // A shared ID only acknowledges this payload in a scope where it was read.
    return !(facts?.nodeId === ev.nodeId && ev.scopeNodes.some(id => facts.scopes.includes(id)) &&
      matchesReceiptPayload(facts, ev));
  }
  if (readEventIds.has(ev.id) && (!facts?.fingerprint || matchesReceiptPayload(facts, ev))) return false;
  // Honor markers from older consoles. All new acknowledgments use event IDs,
  // never a scope name, a record's display ID, or a newer time cutoff.
  const source = ev.raw?.['pl:sourceEvent'] ?? ev.raw?.sourceEvent;
  const legacy = source?.id ?? modelIndex().byId.get(ev.nodeId)?.['pl:fields']?.id;
  return ![ev.nodeId, legacy].some((id) => id != null && own(S.read.ids, id) && t <= S.read.ids[id]);
}
const unreadCount = (view) => new Set(rawFeedEvents(view).filter(isUnread).map((event) => event.id)).size;
const unreadIds = () => new Set(publishedEvents().filter(isUnread).map((event) => event.nodeId));
function eventsForRecord(id) {
  return publishedEvents().filter((event) => event.nodeId === id);
}

const feedKey = (view) => view['@id'] || view.id;
const feedBundles = new WeakMap();
function feedRowEvents(view, id) {
  if (!view) return [];
  if (!feedBundles.has(view)) {
    const raw = rawFeedEvents(view);
    const offsets = new Map(raw.map((event, i) => [event.id, i]));
    const bundles = new Map();
    const headings = new Set((view.events || []).map((e) => e.id));
    for (const event of view.events || []) {
      const i = offsets.get(event.id);
      const group = [raw[i] || event];
      // The compiler's display row gives the leading ID and burst size. Find
      // those members in rawEvents; other kinds may have been filtered out.
      for (let j = i + 1; j < raw.length && group.length < (event.count ?? 1); j++) {
        const next = raw[j];
        if (headings.has(next.id)) break;
        if (next.kind === event.kind && next.nodeId === event.nodeId &&
            (!next.scopeNodes || next.scopeNode === event.scopeNode)) group.push(next);
      }
      bundles.set(event.id, group);
    }
    feedBundles.set(view, bundles);
  }
  return feedBundles.get(view).get(id) || [];
}
function activeFeeds(surface) {
  if (surface?.id === 'peek') return recordFeeds(S.peek);
  if (S.route.view === 'issue') return recordFeeds(S.route.id);
  return S.route.view === 'project' ? pageFeeds() : feedViews([compiledViewForRoute()].filter(Boolean));
}
function eventsAtRow(row, feeds = activeFeeds(row.closest('#view, #peek'))) {
  const [key, id] = JSON.parse(row.dataset.eventKey);
  return feedRowEvents(feeds.find((view) => feedKey(view) === key), id);
}
async function markRead(events) {
  const requested = new Map(events.filter(isUnread).map(event => [event.id, event]));
  const total = requested.size;
  if (!total) return { total, saved: 0 };
  const original = S.snap;
  const saved = await new Promise(resolve => {
    // Update the dot, badge and toolbar in the click task. A failed save restores them.
    const preview = !supersedes(observedPublication, original) &&
      !receiptAhead({ read: S.read }, original);
    const intent = { original, requested, resolve, preview };
    pendingReadIntents.add(intent);
    if (preview) updateUnreadUI();
    applyReadIntent(intent, true);
  });
  return { total, saved };
}

async function applyReadIntent(intent, catchUp = false) {
  if (intent.applying) return;
  intent.applying = true;
  let saved = null;
  try {
    saved = await saveReadIntent(intent);
    if (saved === null && intent.preview) {
      intent.preview = false;
      render();
    }
    if (saved === null && catchUp && scopeModeOf(intent.original) !== 'typed') {
      const snapshot = await getJSON('/api/snapshot').catch(() => null);
      if (provesLegacyReceipts(intent, snapshot?.body)) saved = await saveReadIntent(intent, snapshot.body);
    }
  } catch {
    // Storage failure must not report a receipt as durable.
    saved = 0;
  } finally {
    intent.applying = false;
  }
  if (saved === null) {
    if (catchUp) loadSnapshot();
    return;
  }
  pendingReadIntents.delete(intent);
  if (intent.preview && saved !== intent.requested.size) render();
  intent.resolve(saved);
}

function retryReadIntents() {
  for (const intent of pendingReadIntents) applyReadIntent(intent);
}

const legacySnapshotFeeds = new WeakMap();
function legacySnapshotEvents(snap) {
  if (!legacySnapshotFeeds.has(snap)) {
    const projects = new Map(snap.projects.map(({ name }) => [name, legacyScopeId(name)]));
    const members = new Set(snap.items.map(({ project, id }) => JSON.stringify([project, id])));
    const events = new Map();
    for (const source of snap.feed) {
      const { project, id, time, kind, from, to, added, removed, canceled } = source;
      if (typeof id !== 'string' || !id || !projects.has(project) ||
          !members.has(JSON.stringify([project, id])) || ts(time) == null) continue;
      const change = legacyChangeId(project, id, kind, time, source);
      // Like the server's legacy graph, use the first occurrence of each ID.
      if (!events.has(change)) events.set(change, {
        id: change, nodeId: legacyRecordId(id), scopeNode: projects.get(project), time, kind,
        from: from ?? null, to: to ?? null, added, removed, canceled: Boolean(canceled),
        raw: { 'pl:sourceEvent': source },
      });
    }
    legacySnapshotFeeds.set(snap, events);
  }
  return legacySnapshotFeeds.get(snap);
}

function provesLegacyReceipts({ original, requested }, snap) {
  if (!incarnationOf(original) || !sameContract(original, snap) || !Number.isSafeInteger(snap?.version) ||
      snap.version < original.version || snap.plug.status !== 'live' || !snap.plug.lastOkAt ||
      ![snap.projects, snap.items, snap.feed].every(Array.isArray)) return false;
  const events = legacySnapshotEvents(snap);
  return [...requested.values()].every(event => {
    const current = events.get(event.id);
    return current?.nodeId === event.nodeId && current.scopeNode === event.scopeNode &&
      current.kind === event.kind && sameReceiptPayload(event, current) &&
      // Fields such as datatype and timestamp are absent from transition IDs.
      ['time', 'nodeType', 'fieldType', 'toClass', 'observed', 'title', 'text'].every(key =>
        (current.raw['pl:sourceEvent'][key] ?? null) === (event.raw?.['pl:sourceEvent']?.[key] ?? null));
  });
}

async function saveReadIntent(intent, legacyProof = null) {
  const saved = await withSharedReceipts((shared, save) => {
    const snap = legacyProof ?? S.snap;
    if (!ready() || !S.domainGraph || (legacyProof && !sameContract(legacyProof, S.snap)) ||
        supersedes(observedPublication, snap) || receiptAhead(shared, snap)) return null;
    if (!save) return 0;
    return withReceiptDraft(shared.read?.ids ? shared.read : structuredClone(S.read), () => {
      const before = JSON.stringify(S.read);
      const typed = scopeModeOf(snap) === 'typed';
      const imported = typed ? mergeLateLegacyReceipts(shared) : mergeLegacyReceipts(snap, shared);
      let saved = intent.requested.size;
      if (legacyProof || samePublication(intent.original, snap)) {
        for (const event of intent.requested.values()) if (isUnreadConfirmed(event)) rememberReceipt(event);
      } else {
        saved = rememberCurrentReceipts(intent.requested, receiptProjection(intent.original), snap);
      }
      if (saved || imported) storeReceipts(shared, save, before, snap, typed && imported);
      return saved;
    });
  });
  if (saved) await syncSharedReceipts(false);
  return saved;
}
async function markAllRead() {
  const name = titleOf(S.scopeNode);
  const { total, saved } = await markRead(rawFeedEvents(compiledViewForRoute()));
  if (!total) return;
  if (!saved) toast('Could not mark these changes as read');
  else if (saved < total || unreadCount(compiledViewForRoute())) {
    toast('Marked ' + plural(saved, 'change') + ' as read');
  }
  else toast(name ? 'Marked ' + name + ' as read' : 'Marked everything as read');
}
function updateUnreadUI() {
  const unread = unreadIds();
  for (const surface of document.querySelectorAll('#view, #peek.open')) {
    const feeds = activeFeeds(surface);
    for (const row of surface.querySelectorAll('[data-nav]')) {
      const dot = $('.unread', row);
      if (dot && !(row.dataset.eventKey ? eventsAtRow(row, feeds).some(isUnread) : unread.has(row.dataset.nav))) dot.remove();
    }
  }
  const btn = $('#view [data-act="read-all"]');
  if (btn) {
    const n = unreadCount(compiledViewForRoute());
    // Same markup as the view's header action: the label span collapses to
    // the icon on phones, and the tooltip tracks the count.
    if (n) { btn.innerHTML = `${icon('check')}<span class="btn-label">Mark ${n} as read</span>`; btn.title = `Mark ${n} as read`; } else btn.remove();
  }
  renderSidebar();
}

// ---------------------------------------------------------------- freshness
const bootOf = publication => publication?.plug?.bootId;
const incarnationOf = publication => publication?.plug?.incarnation ?? null;
const revisionOf = publication => publication?.plug?.revision ?? null;
const scopeModeOf = publication => publication?.plug?.scopeMode ?? null;
const generationOf = publication => publication?.plug?.contractGeneration ?? null;
const validGeneration = publication => {
  const generation = generationOf(publication);
  return generation == null ? scopeModeOf(publication) !== 'typed' : Number.isSafeInteger(generation) && generation >= 0;
};
const sameContract = (a, b) => bootOf(a) === bootOf(b) && incarnationOf(a) === incarnationOf(b) &&
  scopeModeOf(a) === scopeModeOf(b) && generationOf(a) === generationOf(b);
const samePublication = (a, b) => !!(a && b && a.version === b.version &&
  sameContract(a, b) && revisionOf(a) === revisionOf(b));
const supersedes = (a, b) => !!a && (!b || bootOf(a) !== bootOf(b) || a.version > b.version ||
  (a.version === b.version && !samePublication(a, b)));
function notePublication(next) {
  if (!supersedes(next, S.snap) || !supersedes(next, M.pending)) return false;
  // A read of the old boot can finish after the stream announces a restart.
  if (M.pending && bootOf(M.pending) !== bootOf(S.snap) && bootOf(next) === bootOf(S.snap)) return false;
  M.pending = { version: next.version, plug: next.plug, health: null };
  return true;
}
function plugStatus() {
  const snapPlug = S.snap?.plug || {};
  return samePublication(S.status, S.snap) ? { ...snapPlug, ...S.status.plug } : snapPlug;
}

function legacyChangeId(name, id, kind, time, source) {
  const transition = ['closed', 'status', 'field', 'labels', 'link'].includes(kind);
  const when = (transition ? source.revision : null) ?? time;
  const details = {
    field: [source.field], link: [source.op, source.to, source.linkKind],
    comment: [source.who, source.text],
  };
  // Match graph.py's compact, ASCII JSON array, including DEL and surrogates.
  const key = JSON.stringify([name, id, kind, when, ...(details[kind] || [])]);
  const ascii = key.replace(/[\u007f-\uffff]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  return 'plug://legacy/change/' + legacyDigest(ascii);
}

function legacyFeedAttributions(event, aliases) {
  const source = event.raw?.['pl:sourceEvent'] ?? event.raw?.sourceEvent ?? {};
  const id = source.id ?? recordAlias(recordNode(event.nodeId));
  if (!id) return [];
  return event.scopeNodes.flatMap(scopeId => legacyNames(modelIndex().byId.get(scopeId)).flatMap(name => {
    const legacyScope = legacyScopeId(name);
    if (aliases[legacyScope] !== scopeId) return [];
    return [{ id: legacyChangeId(name, id, event.kind, event.time, source), legacyScope, scopeId }];
  }));
}

const receiptFingerprints = new WeakMap();
function receiptFingerprint(event) {
  if (receiptFingerprints.has(event.raw)) return receiptFingerprints.get(event.raw);
  // Change IDs already encode comment content and link operations. These
  // transitions need their payload as well, since a revision can be reused.
  let payload;
  switch (event.kind) {
    case 'status':
    case 'field': payload = [event.from, event.to]; break;
    case 'labels': payload = [[...(event.added ?? [])].sort(), [...(event.removed ?? [])].sort()]; break;
    case 'closed': payload = [event.canceled, event.raw?.['pl:sourceEvent']?.text ?? null]; break;
    default: return null;
  }
  const canonical = JSON.stringify(payload, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    : value);
  const fingerprint = legacyDigest(canonical);
  receiptFingerprints.set(event.raw, fingerprint);
  return fingerprint;
}

const matchesReceiptPayload = (facts, event) => (facts?.fingerprint ?? null) === receiptFingerprint(event);
const sameReceiptPayload = (a, b) => receiptFingerprint(a) === receiptFingerprint(b);

function rememberReceipt(event, scopeIds = event.scopeNodes ?? [event.scopeNode].filter(Boolean)) {
  readEventIds.add(event.id);
  if (!event.nodeId || !scopeIds.length) return;
  const previous = readEventFacts.get(event.id);
  const fingerprint = receiptFingerprint(event);
  const scopes = previous?.nodeId === event.nodeId && (previous.fingerprint ?? null) === fingerprint
    ? new Set([...previous.scopes, ...scopeIds]) : scopeIds;
  readEventFacts.set(event.id, { nodeId: event.nodeId, scopes: [...scopes], time: ts(event.time),
    ...(fingerprint ? { fingerprint } : {}) });
}

const receiptProjection = snap => ({
  mode: scopeModeOf(snap) ?? 'legacy', incarnation: incarnationOf(snap), generation: generationOf(snap),
});
const sameReceiptProjection = (a, b) => !!a && !!b &&
  a.mode === b.mode && a.incarnation === b.incarnation && a.generation === b.generation;
const receiptPublication = snap => ({ bootId: bootOf(snap), version: snap.version, generatedAt: ts(snap.generatedAt) });

const receiptUpdates = (() => {
  try { return new BroadcastChannel('plugc.read'); }
  catch { return null; }
})();
let receiptDatabase;
function openReceiptDatabase() {
  return new Promise(resolve => {
    try {
      const request = indexedDB.open('plugc.receipts', 1);
      let unavailable = false;
      const fallback = () => {
        clearTimeout(timer);
        unavailable = true;
        resolve(null);
      };
      const timer = setTimeout(fallback, 1000);
      request.onupgradeneeded = () => request.result.createObjectStore('receipts');
      request.onsuccess = () => {
        clearTimeout(timer);
        if (unavailable) request.result.close();
        else resolve(request.result);
      };
      request.onerror = request.onblocked = fallback;
    } catch {
      resolve(null);
    }
  });
}

async function withSharedReceipts(use, mode = 'readwrite', mirrorProjection = null) {
  const db = await (receiptDatabase ??= openReceiptDatabase());
  const legacy = () => ({ read: LS.get('read', null) });
  if (!db) return use(legacy(), null);
  // A readwrite transaction serializes the read, reconciliation and write
  // across tabs, including on HTTP origins without Web Locks.
  const { result, changed } = await new Promise((resolve, reject) => {
    const transaction = db.transaction('receipts', mode);
    const store = transaction.objectStore('receipts');
    const request = store.get('shared');
    let result, changed = false, error;
    transaction.oncomplete = () => resolve({ result, changed });
    transaction.onabort = () => reject(error ?? transaction.error);
    request.onsuccess = () => {
      const save = mode === 'readwrite' ? (state, readChanged) => {
        store.put(state, 'shared');
        changed = readChanged;
      } : null;
      try { result = use(request.result ?? legacy(), save); }
      catch (e) { error = e; transaction.abort(); }
    };
  });
  if (changed || mirrorProjection) {
    // Read back the latest commit. Older writers do not use this transaction,
    // so preserve receipts they wrote into the mirror in the meantime.
    await withSharedReceipts(shared => {
      const { read } = shared;
      if (read && (changed || sameReceiptProjection(mirrorProjection, read.projection))) mirrorReceipts(shared);
    }, 'readonly').catch(() => {});
  }
  if (changed) receiptUpdates?.postMessage(null);
  return result;
}

function withReceiptDraft(read, edit) {
  const displayed = S.read;
  useReceipts(read);
  try { return edit(); }
  finally { useReceipts(displayed); }
}

function receiptAhead(shared, snap) {
  const saved = shared.publication ?? shared.read?.publication;
  if (!saved) return false;
  const current = receiptPublication(snap);
  const generation = shared.projection?.generation ?? shared.read?.projection?.generation;
  if (saved.bootId === current.bootId) {
    return saved.version > current.version || (saved.version === current.version && generation > generationOf(snap));
  }
  return saved.generatedAt > current.generatedAt ||
    (saved.generatedAt === current.generatedAt && generation > generationOf(snap));
}

function storeReceipts(shared, save, before, snap, bridgeChanged = false) {
  S.read.events = [...readEventIds];
  S.read.eventFacts = Object.fromEntries(readEventFacts);
  const changed = JSON.stringify(S.read) !== before;
  if (changed) S.read.publication = receiptPublication(snap);
  const publication = receiptPublication(snap), projection = receiptProjection(snap);
  if (changed || bridgeChanged || !shared.publication || shared.publication.bootId !== publication.bootId ||
      shared.publication.version !== publication.version || !sameReceiptProjection(shared.projection, projection)) {
    // Advance the fence even when there are no receipts to reconcile.
    save({ ...shared, read: S.read, publication, projection }, changed);
  }
}

const legacyWrites = new Map();
const legacyEventIds = read => (Array.isArray(read?.events) ? read.events : [])
  .filter(id => typeof id === 'string' && /^plug:\/\/legacy\/change\/[0-9a-f]{24}$/.test(id));

function compatibleLegacyWrite(read, projection, acceptUnbound) {
  return read?.ids && projection?.mode === 'legacy' &&
    (read.projection ? sameReceiptProjection(read.projection, projection) : acceptUnbound);
}

function captureLegacyWrite(read, projection, known, acceptUnbound) {
  // A value arriving before the first pair or during typed mode can still
  // carry its original legacy projection (or lack one, as c021046 does).
  if (projection ? !compatibleLegacyWrite(read, projection, acceptUnbound)
    : !read?.ids || read.projection && read.projection.mode !== 'legacy') return false;
  const source = read.projection ?? projection;
  let captured = false;
  for (const id of legacyEventIds(read)) {
    if (known.has(id)) continue;
    const key = JSON.stringify([source?.incarnation, source?.generation, id, !read.projection]);
    const facts = read.eventFacts?.[id], previous = legacyWrites.get(key);
    if (!previous || facts && !previous.facts) {
      legacyWrites.set(key, { id, source, facts, seenAt: Date.now(), unbound: !read.projection });
      captured = true;
    }
  }
  return captured;
}

function* legacyWritesFor(projection, acceptUnbound) {
  const cutoff = Date.now() - FEED_RECEIPT_WINDOW;
  for (const [key, write] of legacyWrites) {
    if (write.seenAt < cutoff) legacyWrites.delete(key);
    else if ((!write.source || sameReceiptProjection(write.source, projection)) &&
        (!write.unbound || acceptUnbound)) yield [key, write];
  }
}

function matchesLegacyWrite(facts, proof) {
  if (!facts) return !proof.ambiguous;
  return facts.nodeId === proof.nodeId && Array.isArray(facts.scopes) &&
    proof.scopes.some(scope => facts.scopes.includes(scope)) &&
    (facts.fingerprint ?? null) === (proof.fingerprint ?? null);
}

function mergeLegacyReceipts(snap, shared) {
  const projection = receiptProjection(snap);
  if (projection.mode !== 'legacy' || !projection.incarnation ||
      !sameReceiptProjection(S.read.projection, projection)) return;
  const acceptUnbound = S.read.legacyUnbound !== false;
  captureLegacyWrite(LS.get('read', null), projection, readEventIds, acceptUnbound);
  const cutoff = Date.now() - FEED_RECEIPT_WINDOW;
  const bridge = shared.legacyWriterBridge;
  const prior = sameReceiptProjection(bridge?.source, projection) ? bridge.events : {};
  let imported = false;
  for (const [key, { id, facts }] of legacyWritesFor(projection, acceptUnbound)) {
    if (readEventIds.has(id)) {
      legacyWrites.delete(key);
      continue;
    }
    const event = legacySnapshotEvents(snap).get(id);
    if (!event || ts(event.time) < cutoff) continue;
    const proof = legacyReceiptFact(event), previous = prior[id];
    proof.ambiguous = previous?.ambiguous || previous && !matchesReceiptPayload(previous, event);
    if (!matchesLegacyWrite(facts, proof)) continue;
    rememberReceipt(event);
    imported = true;
  }
  return imported;
}

function mirrorReceipts({ read, legacyWriterBridge }) {
  const local = LS.get('read', null);
  const bridge = legacyWriterBridge?.aliases ? legacyWriterBridge : null;
  const source = bridge?.source ?? read.projection;
  const acceptUnbound = bridge ? bridge.acceptUnbound : read.legacyUnbound !== false;
  let mirror = read;
  if (compatibleLegacyWrite(local, source, acceptUnbound)) {
    const known = new Set(read.events);
    const unseen = legacyEventIds(local).filter(id => !known.has(id) && (!bridge || own(bridge.events, id)));
    if (bridge && unseen.some(id => !bridge.events[id].marked &&
        matchesLegacyWrite(local.eventFacts?.[id], bridge.events[id]))) {
      const captured = captureLegacyWrite(local, source, known, acceptUnbound);
      // Keep a racing write in the key until a transaction can qualify it.
      if (captured && S.snap && sameReceiptProjection(receiptProjection(S.snap), read.projection)) {
        queueMicrotask(() => syncSharedReceipts(true, true));
      }
      return;
    }
    if (!bridge && unseen.length) {
      // Keep unimported IDs visible to the next transaction, even if the
      // reader is behind the publication that contains those events.
      const eventFacts = { ...read.eventFacts };
      for (const id of unseen) if (local.eventFacts?.[id]) eventFacts[id] = local.eventFacts[id];
      mirror = { ...read, events: [...known, ...new Set(unseen)], eventFacts };
    }
  }
  if (JSON.stringify(local) !== JSON.stringify(mirror)) LS.set('read', mirror);
}

async function syncSharedReceipts(redraw = true, fromStorage = false) {
  if (!S.compiled || !ready()) return;
  const snap = S.snap, projection = receiptProjection(snap);
  try {
    const typed = projection.mode === 'typed';
    if (projection.incarnation && (!typed || legacyWrites.size || fromStorage)) {
      await withSharedReceipts((shared, save) => {
        if (!save || S.snap !== snap || supersedes(observedPublication, snap) || receiptAhead(shared, snap) ||
            !shared.read?.ids || !sameReceiptProjection(shared.read.projection, projection)) return;
        withReceiptDraft(shared.read, () => {
          const before = JSON.stringify(S.read);
          const imported = typed ? mergeLateLegacyReceipts(shared) : mergeLegacyReceipts(snap, shared);
          if (imported) storeReceipts(shared, save, before, snap, typed);
        });
      }, 'readwrite', !typed || fromStorage ? projection : null);
    }
    await withSharedReceipts(({ read }) => {
      if (!S.compiled || !ready() || !read?.ids || !sameReceiptProjection(read.projection, receiptProjection(S.snap)) ||
          JSON.stringify(read) === JSON.stringify(S.read)) return;
      useReceipts(read);
      if (redraw) render(); else updateUnreadUI();
    }, 'readonly');
  } catch {}
}
if (receiptUpdates) receiptUpdates.onmessage = () => syncSharedReceipts();
window.addEventListener('storage', event => {
  if (event.key !== 'plugc.read') return;
  const projection = S.snap ? receiptProjection(S.snap) : savedProjection;
  // A legacy tab replaces the whole blob from memory. Capture event values
  // as well as the live key so a second writer cannot hide the first write.
  for (const value of [event.oldValue, event.newValue]) {
    try {
      captureLegacyWrite(JSON.parse(value), projection?.mode === 'legacy' ? projection : null,
        readEventIds, S.read.legacyUnbound !== false);
    } catch {}
  }
  syncSharedReceipts(true, true);
});

function receiptMember(node, scope) {
  // Scoped facts come from the record's authorized query cohort.
  return scopeKey(modelIndex().byId.get(scope)) && own(node?.['pl:scopedFacts'] ?? {}, scope);
}

function receiptAliases() {
  const aliases = new Map();
  const { nodes, legacyAliases } = scopes();
  for (const node of nodes) for (const name of legacyNames(node)) {
    const old = legacyScopeId(name);
    if (legacyAliases.get(name)?.length === 1 && legacyAliases.get(old)?.length === 1) aliases.set(old, node['@id']);
  }
  return aliases;
}

function receiptEvents(graph) {
  // Use the authorized feed before applying any user-selected view filters.
  const feed = { '@id': 'ui:view/scope-cutover', 'ui:layout': 'ui:feed', 'ui:sourceType': 'pl:Change' };
  return buildViewModel(feed, graph).rawEvents || [];
}

function rememberCurrentReceipts(requested, prior, snap) {
  const current = receiptProjection(snap);
  if (!current.incarnation || prior.incarnation !== current.incarnation ||
      !sameReceiptProjection(S.read.projection, current)) return 0;
  const typed = current.mode === 'typed';
  const migrating = typed && prior.mode === 'legacy';
  if (!sameReceiptProjection(prior, current) && !(typed && (prior.mode === 'typed' || migrating))) return 0;
  const aliases = migrating ? Object.fromEntries(receiptAliases()) : null;
  const matched = new Set();

  for (const event of receiptEvents(S.domainGraph)) {
    if (!migrating && !requested.has(event.id)) continue;
    if (!typed && !legacySnapshotEvents(snap).has(event.id)) continue;
    const node = modelIndex().byId.get(event.nodeId);
    const raw = migrating ? recordAlias(node) : null;
    if (migrating && !raw) continue;
    const target = migrating ? legacyRecordId(raw) : event.nodeId;
    const attributions = migrating ? legacyFeedAttributions(event, aliases) :
      (event.scopeNodes ?? [event.scopeNode]).map(scopeId => ({ id: event.id, scopeId }));
    for (const { id, legacyScope, scopeId } of attributions) {
      if (typed && !receiptMember(node, scopeId)) continue;
      const old = requested.get(id);
      if (!old || old.nodeId !== target || old.kind !== event.kind ||
          !(old.scopeNodes ?? [old.scopeNode]).includes(legacyScope ?? scopeId) ||
          receiptFingerprint(old) !== receiptFingerprint(event)) continue;
      rememberReceipt(event, [scopeId].filter(Boolean));
      matched.add(id);
    }
  }
  return matched.size;
}

function retainLegacyReceipts(now, aliases) {
  // Older exact IDs are opaque hashes. They can only match through one of the
  // qualified mappings at cutover, and the bridge has a fixed lifetime.
  const events = Object.create(null), opaqueIds = [];
  for (const id of readEventIds) {
    if (typeof id !== 'string' || !id.startsWith('plug://legacy/change/')) continue;
    const facts = readEventFacts.get(id);
    if (facts) events[id] = facts;
    else opaqueIds.push(id);
  }
  const cutoffs = Object.create(null);
  for (const [id, time] of Object.entries(S.read.ids)) {
    const node = recordNode(id);
    const scopes = [...aliases].filter(([, scope]) => receiptMember(node, scope)).map(([old]) => old);
    if (scopes.length) cutoffs[id] = { nodeId: id, scopes, time };
  }
  return { until: now + FEED_RECEIPT_WINDOW, aliases: Object.fromEntries(aliases), events, cutoffs,
    ...(opaqueIds.length ? { opaque: { ids: opaqueIds } } : {}) };
}

function qualifyOpaqueLegacyReceipts(pending, mapped) {
  // Older pending state kept a rolling list, so the original cohort cannot
  // be recovered. Keep its conservative fence on any observed contraction.
  const oldIds = Object.keys(pending.events).filter(id => pending.events[id] === null);
  for (const id of oldIds) delete pending.events[id];
  if (oldIds.length && pending.opaqueMembers) {
    pending.opaque = { ids: oldIds, members: pending.opaqueMembers, coarse: true };
  }
  delete pending.opaqueMembers;
  const opaque = pending.opaque;
  if (!opaque) return;

  const byId = modelIndex().byId;
  const members = new Map([...mapped].map(([old, scope]) => [old, opaque.members
    ? (opaque.members[old] ?? []).filter(id => receiptMember(byId.get(id), scope))
    : []]));
  if (!opaque.members) {
    // Capture the first typed cohort. Later publications can only narrow it.
    const oldByScope = new Map();
    for (const [old, scope] of mapped) push(oldByScope, scope, old);
    for (const node of byId.values()) {
      for (const scope of Object.keys(node['pl:scopedFacts'] ?? {})) {
        for (const old of oldByScope.get(scope) ?? []) members.get(old).push(node['@id']);
      }
    }
    for (const ids of members.values()) ids.sort();
  }
  const contracted = opaque.coarse && Object.entries(opaque.members).some(([old, ids]) =>
    !members.has(old) || members.get(old).length < ids.length);
  if (contracted || ![...members.values()].some(ids => ids.length)) delete pending.opaque;
  else opaque.members = Object.fromEntries(members);
}

function qualifyLegacyReceipts(pending, cutoff, aliases) {
  const mapped = new Map(Object.entries(pending.aliases).filter(([old, scope]) => aliases.get(old) === scope));
  if (!mapped.size) return null;
  qualifyOpaqueLegacyReceipts(pending, mapped);
  pending.aliases = Object.fromEntries(mapped);
  for (const receipts of [pending.events, pending.cutoffs]) {
    for (const [id, facts] of Object.entries(receipts)) {
      if (!facts) continue;
      const node = recordNode(facts.nodeId);
      facts.scopes = facts.scopes.filter(old => mapped.has(old) && receiptMember(node, mapped.get(old)) &&
        (!facts.target || facts.target === node['@id']));
      if (!facts.scopes.length || facts.time < cutoff) delete receipts[id];
    }
  }
  return pending;
}

function qualifyTypedReceipts(events, cutoff) {
  const byId = new Map(events.map(event => [event.id, event]));
  for (const id of readEventIds) {
    const event = byId.get(id);
    // Older IDs can rebind only when the ID itself identifies the payload.
    if (!readEventFacts.has(id) && event && matchesReceiptPayload(null, event)) rememberReceipt(event);
    const facts = readEventFacts.get(id);
    if (facts && (!event || matchesReceiptPayload(facts, event))) {
      const node = modelIndex().byId.get(facts.nodeId);
      facts.scopes = facts.scopes.filter(scope => receiptMember(node, scope));
      if (facts.scopes.length && facts.time >= cutoff) continue;
    }
    readEventIds.delete(id);
    readEventFacts.delete(id);
  }
}

function applyLegacyReceipts(pending, events, cutoff) {
  const opaque = new Set(pending.opaque?.ids);
  const eligible = new Map(Object.entries(pending.opaque?.members ?? {}).map(([scope, ids]) => [scope, new Set(ids)]));
  for (const event of events) {
    const time = ts(event.time);
    if (time == null || time < cutoff) continue;
    const node = modelIndex().byId.get(event.nodeId);
    const raw = recordAlias(node);
    const markers = raw ? [pending.cutoffs[raw], pending.cutoffs[legacyRecordId(raw)]] : [];
    const matched = legacyFeedAttributions(event, pending.aliases).filter(({ id, legacyScope, scopeId }) => {
      if (!receiptMember(node, scopeId)) return false;
      const facts = pending.events[id];
      return (facts?.scopes.includes(legacyScope) && (!facts.target || facts.target === event.nodeId) &&
        matchesReceiptPayload(facts, event)) ||
        (opaque.has(id) && eligible.get(legacyScope)?.has(event.nodeId) && matchesReceiptPayload(null, event)) ||
        markers.some(marker => marker?.scopes?.includes(legacyScope) && time <= marker.time);
    });
    if (!matched.length) continue;
    rememberReceipt(event, matched.map(({ scopeId }) => scopeId));
    for (const { id } of matched) {
      delete pending.events[id];
      opaque.delete(id);
    }
  }
  if (!opaque.size) delete pending.opaque;
  else pending.opaque.ids = [...opaque];
}

function legacyReceiptFact(event) {
  const fingerprint = receiptFingerprint(event);
  return { nodeId: event.nodeId, scopes: [event.scopeNode], time: ts(event.time),
    ...(fingerprint ? { fingerprint } : {}) };
}

function refreshLegacyWriterBridge(shared, snap, projection, migrating, cutoff) {
  const bridge = shared.legacyWriterBridge;
  if (projection.mode === 'legacy') {
    if (snap.plug.status === 'live' && snap.plug.lastOkAt) {
      const prior = sameReceiptProjection(bridge?.source, projection) ? bridge.events : {};
      const events = Object.fromEntries([...legacySnapshotEvents(snap)].map(([id, event]) => {
        const facts = legacyReceiptFact(event), previous = prior[id];
        // Some hashes contain a revision but no payload. A known reuse cannot
        // be disambiguated by a c021046 write without its own fingerprint.
        if (previous?.ambiguous || previous && !matchesReceiptPayload(previous, event)) facts.ambiguous = true;
        return [id, facts];
      }));
      shared.legacyWriterBridge = { source: projection, acceptUnbound: S.read.legacyUnbound !== false,
        events, cutoffs: {} };
    } else if (bridge && !sameReceiptProjection(bridge.source, projection)) {
      delete shared.legacyWriterBridge;
    }
    return;
  }
  if (!bridge) return;
  if (bridge.source.incarnation !== projection.incarnation || !bridge.aliases && !migrating) {
    delete shared.legacyWriterBridge;
    return;
  }
  const aliases = receiptAliases();
  const first = !bridge.aliases;
  if (first) bridge.aliases = Object.fromEntries(aliases);
  if (!qualifyLegacyReceipts(bridge, cutoff, aliases)) {
    delete shared.legacyWriterBridge;
    return;
  }
  // Record canonical identities at cutover. Later publishes only narrow
  // this grant and cannot give a moved record or recreated alias back.
  if (first) for (const facts of Object.values(bridge.events)) facts.target = recordNode(facts.nodeId)['@id'];
}

function mergeLateLegacyReceipts(shared) {
  const bridge = shared.legacyWriterBridge;
  if (!bridge?.aliases) return false;
  captureLegacyWrite(LS.get('read', null), bridge.source, readEventIds, bridge.acceptUnbound);
  let changed = false;
  for (const [key, { id, facts }] of legacyWritesFor(bridge.source, bridge.acceptUnbound)) {
    const proof = bridge.events[id];
    if (!proof) legacyWrites.delete(key);
    else if (!proof.marked && matchesLegacyWrite(facts, proof)) {
      proof.marked = true;
      changed = true;
    }
  }
  const events = Object.fromEntries(Object.entries(bridge.events).filter(([, facts]) => facts.marked));
  if (!Object.keys(events).length) return changed;
  applyLegacyReceipts({ aliases: bridge.aliases, events, cutoffs: {} },
    receiptEvents(S.domainGraph), Date.now() - FEED_RECEIPT_WINDOW);
  for (const [id, facts] of Object.entries(bridge.events)) {
    if (!facts.marked || own(events, id)) continue;
    delete bridge.events[id];
    changed = true;
  }
  return changed;
}

function readOnlyReceipts(snap, read = S.read) {
  const projection = receiptProjection(snap), prior = read.projection ?? savedProjection;
  if (sameReceiptProjection(prior, projection) || (!prior && projection.mode === 'legacy')) {
    return { ...read, projection };
  }
  return { since: read.since, ids: {}, projection };
}

function preparePairReceipts(snap, graph, controller) {
  const projection = receiptProjection(snap);
  if (!projection.incarnation || !['legacy', 'typed'].includes(projection.mode) || !ready(snap)) return null;
  return withSharedReceipts((shared, save) => {
    if (retiredRequest(controller)) return null;
    if (!save) return readOnlyReceipts(snap, shared.read?.ids ? shared.read : S.read);
    const ahead = receiptAhead(shared, snap);
    const adopt = shared.read?.ids && (!ahead || sameReceiptProjection(shared.read.projection, projection));
    const previousGraph = S.domainGraph;
    S.domainGraph = graph;
    try {
      return withReceiptDraft(adopt ? shared.read : structuredClone(S.read), () => {
        reconcileReceipts(snap, graph, projection, shared, ahead ? null : save);
        return S.read;
      });
    } finally {
      S.domainGraph = previousGraph;
    }
  }).catch(() => readOnlyReceipts(snap));
}

function reconcileReceipts(snap, graph, projection, shared, save) {
  const before = JSON.stringify(S.read);
  const prior = S.read.projection ?? savedProjection;
  const { mode, incarnation } = projection;
  const sameLedger = prior?.incarnation === incarnation;
  const typed = mode === 'typed';
  // A typed restart changes the generation. The current cohort proves which
  // canonical receipts can carry over, even while their history is delayed.
  const continuing = sameLedger && prior.mode === mode && (typed || prior.generation === projection.generation);
  const migrating = sameLedger && prior.mode === 'legacy' && typed;
  if (save && migrating && ready(S.snap)) mergeLegacyReceipts(S.snap, shared);
  // After a known contract change, a blob with no projection cannot tell us
  // which ledger an older tab read. Tagged legacy writers can still merge.
  if (!typed && prior && !continuing) S.read.legacyUnbound = false;
  const now = Date.now(), cutoff = now - FEED_RECEIPT_WINDOW;
  const aliases = migrating || (continuing && S.read.pendingLegacy) ? receiptAliases() : null;
  const pending = migrating ? retainLegacyReceipts(now, aliases) : continuing ? S.read.pendingLegacy : null;
  const pendingLegacy = pending && now < pending.until ? qualifyLegacyReceipts(pending, cutoff, aliases) : null;
  if (!continuing && (prior || typed)) {
    readEventIds.clear();
    readEventFacts.clear();
    S.read.ids = {};
  }

  if (readEventIds.size || pendingLegacy) {
    const events = receiptEvents(graph);
    if (typed) qualifyTypedReceipts(events, cutoff);
    else for (const event of events) {
      if (readEventIds.has(event.id) && !readEventFacts.has(event.id)) rememberReceipt(event);
    }
    if (pendingLegacy) applyLegacyReceipts(pendingLegacy, events, cutoff);
  }
  if (pendingLegacy && (pendingLegacy.opaque || Object.keys(pendingLegacy.events).length || Object.keys(pendingLegacy.cutoffs).length)) {
    S.read.pendingLegacy = pendingLegacy;
  } else {
    delete S.read.pendingLegacy;
  }
  S.read.projection = projection;
  if (save) {
    const bridgeBefore = JSON.stringify(shared.legacyWriterBridge);
    refreshLegacyWriterBridge(shared, snap, projection, migrating, cutoff);
    if (typed) mergeLateLegacyReceipts(shared);
    else mergeLegacyReceipts(snap, shared);
    storeReceipts(shared, save, before, snap, bridgeBefore !== JSON.stringify(shared.legacyWriterBridge));
  }
}

function remapDisclosures(collapsed, resolveScope) {
  const retained = {};
  for (const [key, value] of Object.entries(collapsed)) {
    if (key.startsWith('s:')) { retained[key] = value; continue; }
    const group = /^(v:.+:|r:[01]\|)(plug:\/\/.+)$/.exec(key);
    const id = group && resolveScope(group[2]);
    if (id) retained[group[1] + id] = value;
  }
  return retained;
}

let savedProjection = LS.get('scopeProjection', null);
function reconcileSavedProjections(snap) {
  const mode = scopeModeOf(snap) ?? 'legacy', incarnation = incarnationOf(snap);
  if (!incarnation || !['legacy', 'typed'].includes(mode) || !ready()) return;
  const prior = savedProjection;
  const ledgerChanged = prior && prior.incarnation !== incarnation;
  const contractChanged = prior && (prior.mode !== mode || prior.generation !== generationOf(snap));
  const migrating = mode === 'typed' && (prior?.mode ?? 'legacy') === 'legacy' && !ledgerChanged;
  if (ledgerChanged || contractChanged || !prior && mode === 'typed') {
    // A cold typed handshake fences requests even when its authorized IDs are unchanged.
    const sameTypedLedger = mode === 'typed' && prior?.mode === 'typed' && !ledgerChanged;
    const { ids, legacyAliases } = scopes();
    const resolveScope = id => {
      if (ids.has(id) && (sameTypedLedger || migrating)) return id;
      const matches = migrating && legacyAliases.get(id);
      return matches?.length === 1 ? matches[0]['@id'] : null;
    };
    if (!sameTypedLedger) {
      savePrefs(saved => ({ ontologyScope: resolveScope(saved.ontologyScope) ?? '', ontologyShape: 0 }));
    }
    S.collapsed = remapDisclosures(S.collapsed, resolveScope);
    LS.set('collapsed', S.collapsed);
  }
  if (mode === 'typed' && S.prefs.ontologyScope && !scopes().ids.has(S.prefs.ontologyScope)) {
    savePrefs(() => ({ ontologyScope: '', ontologyShape: 0 }));
  }
  savedProjection = receiptProjection(snap);
  LS.set('scopeProjection', savedProjection);
}
function ready(snap = S.snap) { const p = snap?.plug; return !!(p && (p.status === 'live' || p.status === 'stale') && (p.lastOkAt || p.restored)); }
const snapshotDetailReady = () => ready() && S.route.view === 'issue' && !!snapshotRecordFor(S.route.id);

// ---------------------------------------------------------------- rendering helpers
function projChip(p) { return `<span class="chip proj proj-col" title="Project ${esc(p)}"><span class="dot" style="background:${projColor(p)}"></span>${esc(p)}</span>`; }
function personBadge(name) {
  const initials = name.split(/[\s._@-]+/).filter(Boolean).map((x) => x[0]).join('').slice(0, 2).toUpperCase();
  return `<span class="person" style="background:${personColor(name)}" title="${esc(cap(name))}">${esc(initials)}</span>`;
}
let navSeq = 0;
// Group keys become HTML attributes and storage keys: keep them printable so
// the key a click writes is the key the next render reads.
const safeKey = (k) => String(k).replace(/[\u0000-\u001f\u007f]/g, '|');
function groupHTML(key0, title, rows, { why = '', note = '', count = rows.length, startClosed = false, headExtra = '', limit = PAGE, renderRow, emptyText = '' } = {}) {
  const key = safeKey(key0);
  const closed = own(S.collapsed, key) ? S.collapsed[key] : startClosed;
  // A collapsed group's rows are only built when it is opened.
  const lazy = closed && rows.length > 0;
  let body = '';
  if (!lazy) {
    const all = S.expanded[key];
    const shown = all ? rows : rows.slice(0, limit);
    const more = rows.length - shown.length;
    body = (rows.length ? '' : `<div class="group-empty">${esc(emptyText || 'Nothing here.')}</div>`) + shown.map(renderRow).join('') +
      (more > 0 ? `<button class="more" data-expand="${esc(key)}">${icon('chevronDown')}Show ${more} more</button>` : '') +
      (all && rows.length > limit ? `<button class="more" data-expand="${esc(key)}">Show fewer</button>` : '');
  }
  const whyText = [why, note].filter(Boolean).join(' · ');
  return `<div class="group${closed ? ' closed' : ''}" data-group="${esc(key)}"${lazy ? ' data-lazy="1"' : ''}><div class="group-head" data-toggle="${esc(key)}" role="button" aria-expanded="${!closed}" tabindex="0">${icon('chevronDown', 'chev')}<span class="g-title">${title}</span><span class="g-count">${count}</span><span class="g-why">${whyText}</span>${headExtra}</div>${note ? `<div class="group-note">${note}</div>` : ''}<div class="group-body" role="list">${body}</div></div>`;
}

const emptyHTML = (ic, title, text) => `<div class="empty">${icon(ic)}<div class="e-title">${esc(title)}</div><div>${text}</div></div>`;

function scopeCrumb(label, base) {
  const n = S.scopeNode;
  if (!S.route.project) return `<span class="ttl">${label}</span>`;
  if (!n) return `<span class="ttl">${label}</span>`;
  const name = titleOf(n) || n['pl:name'] || localName(n['@id']);
  const clear = base ? `<a class="chip scope-clear" href="${esc(base)}" title="Show every ${esc(memberScopeWord())}">All ${esc(memberScopeWord())}s ${icon('close')}</a>` : '';
  return `<a href="${esc(scopeHref(n))}" class="muted crumb-link"><span class="proj-dot" style="background:${scopeColor(n)}"></span>${esc(name)}</a><span class="sep">›</span><span class="ttl">${label}</span>${clear}`;
}
const memberScopeWord = () => (S.scopeNode ? human(typeNames(S.scopeNode)[0] || 'project').toLowerCase() : 'project');
function topbar(crumbs, { count = '', right = '' } = {}) {
  const menu = S.snap ? `<button class="icon-btn menu-btn" data-act="nav" aria-label="Open navigation">${icon('menu')}</button>` : '';
  return `<header class="topbar">${menu}<div class="crumbs">${crumbs}</div>${count !== '' ? `<span class="count">${count}</span>` : ''}<span class="spacer"></span>${right}</header>`;
}

// The scope contract is its own failure: Plug answered, but the console can't
// address projects. Say so instead of reporting an outage.
function scopeProblem(p, showingBoard = false) {
  if (!p.error) return null;
  if (/^scope_mode_unknown:/.test(p.error) || (p.scopeMode === 'unknown' && /scope (selectors|contract|mode)/i.test(p.error))) {
    return ["Can't address projects", showingBoard
      ? `The console can't tell whether Plug addresses projects by name or by typed ID (${esc(p.error)}). It won't read projects until it can, and keeps retrying.`
      : `The console and Plug don't agree on how to address projects (${esc(p.error)}). It keeps retrying.`];
  }
  if (/^scope contract changed/.test(p.error)) return ['Reconnecting', p.lastSelectorRejection?.mode === 'typed'
    ? 'Plug stopped accepting typed project IDs. The console is reconnecting and will reload every project.'
    : 'Plug switched to typed project IDs. The console is reconnecting and will reload every project.'];
  if (/^scope_inventory_[a-z_]+:|scope inventory/i.test(p.error)) {
    const retry = showingBoard ? 'Showing the last complete list; retrying.' : 'It will keep retrying.';
    return ["Couldn't load projects", `Plug's project list didn't load completely (${esc(p.error)}). ${retry}`];
  }
  return null;
}
function refreshingTypedBoard(p) {
  return p.scopeMode === 'typed' && p.status === 'stale' && p.refreshing === true && p.error?.startsWith('refreshing:');
}
function plugWarning(p) {
  const scope = scopeProblem(p, true);
  if (scope) return scope[1];
  if (refreshingTypedBoard(p)) return 'Waiting for the complete board at the next revision.';
  if (p.status === 'down') return `Can't reach Plug (${esc(p.error || 'no response')}).`;
  if (p.status === 'stale') return p.restored ? 'The console restarted and is reconnecting to Plug.'
    : p.error ? `Plug isn't answering (${esc(p.error)}).` : "Plug isn't answering.";
  return '';
}
// The page names the asset build it was served from. When status reports a
// different build, this tab is running a console that has been replaced.
const LOADED_BUILD = (() => { const v = document.querySelector('meta[name="plug-console-build"]')?.content; return v && !v.startsWith('__') ? v : null; })();
function noteAssetBuild(build) {
  if (!LOADED_BUILD || typeof build !== 'string' || !build || build === LOADED_BUILD || S.updateReady) return false;
  S.updateReady = true;
  return true;
}
function updateBanner() {
  return S.updateReady ? `<div class="banner">${icon('changes')}<span>The console has been updated. Reload to use the new version.</span><button class="linkish" data-act="reload-console">Reload</button></div>` : '';
}
function migrationPinBanner() {
  const plug = plugStatus();
  if (plug.scopeMode !== 'typed') return '';
  const setting = '<code>PLUG_CONSOLE_SCOPE_MIGRATION_PIN</code>';
  const notice = plug.scopeMigrationPinNotice === 'missing'
    ? `Last-activity dates may be wrong: the console doesn't know which revision migrated the projects. Set ${setting} from the cutover receipt and restart the console.`
    : plug.scopeMigrationPinNotice === 'incarnation_mismatch'
      ? `The incarnation in ${setting} differs from the connected Plug ledger. Update it from that ledger’s verified cutover receipt and restart the console.`
      : '';
  return notice ? `<div class="banner" role="status">${icon('warning')}<span>${notice}</span></div>` : '';
}
function freshnessBanner() {
  return updateBanner() + dataBanner();
}
function dataBanner() {
  const banner = (text, retry = false, severe = false) => `<div class="banner${severe ? ' err' : ''}">${icon('warning')}<span>${text}</span>${retry ? '<button class="linkish" data-act="retry-model">Retry now</button>' : ''}</div>`;
  const p = plugStatus();
  const at = ts(p.lastOkAt) == null ? 'an unknown time' : esc(relLong(p.lastOkAt));
  const failed = modelFailure();
  if (failed) return snapshotDetailReady() ? banner(`Showing snapshot record data from ${at}. The full board couldn't load (${esc(failed)}).`, true) : '';
  if (!boardReady()) return '';
  const shown = `Showing revision ${esc(String(revisionOf(S.snap) ?? '—'))} from ${at}.`;
  const dataError = M.snapshotError || M.error;
  let text = '';
  if (S.connLost) text = `Lost connection to the console${dataError ? ` (${esc(dataError)})` : ''}. Showing data from ${at}; it will refresh when the connection returns.`;
  else if (dataError) text = `${shown} ${M.pending ? `Revision ${esc(String(revisionOf(M.pending) ?? 'unknown'))} didn't load` : "Couldn't refresh the board"} (${esc(dataError)}); retrying.`;
  else if (M.pending) {
    const nextStatus = M.pending.health?.plug || M.pending.plug;
    text = `${shown} Updating the board. ${plugWarning(nextStatus)}`.trimEnd();
  } else if (plugWarning(p)) text = `${plugWarning(p)} Showing data from ${at}.`;
  if (M.uiError) text += `${text ? ' ' : ''}Couldn't reload the UI configuration (${esc(M.uiError)}). Showing the last good configuration.`;
  if (text) return banner(text, !!(dataError || M.uiError), S.connLost || (!M.pending && p.status === 'down'));
  const errs = (S.snap?.projects || []).filter((x) => x.error);
  // Typed rows carry the node's display name; their key is an opaque ID.
  if (errs.length) return banner(`Couldn't read ${errs.map((e) => `<b>${esc(e.displayName || e.name)}</b>`).join(', ')} (${esc(errs[0].error)}). Other projects are current.`);
  return '';
}
// A compiled view that cannot be shown says why: the model failed to load, or
// the address names nothing this workspace has.
function loadErrorBody(heading, message) {
  return `<div class="scroller" id="scroller"><div class="empty" role="alert">${icon('warning')}<div class="e-title">${esc(heading)}</div><div>${esc(message)}</div><button class="btn" data-act="retry-model">Try again</button></div></div>`;
}
function modelErrorHTML(title) {
  return topbar(`<span class="ttl">${esc(title)}</span>`) + updateBanner() + loadErrorBody("Couldn't load the board", `${modelFailure()}. The console keeps retrying.`);
}
function notFoundHTML(title, text) {
  return topbar(`<span class="ttl">${esc(title)}</span>`) + freshnessBanner() + `<div class="scroller" id="scroller">${emptyHTML('search', 'Nothing at this address', text)}</div>`;
}
function notReadyHTML(title) {
  const bar = topbar(`<span class="ttl">${esc(title)}</span>`) + updateBanner();
  if (M.snapshotError) return bar + loadErrorBody("Can't reach the console", `The console server isn't responding (${M.snapshotError}). Retrying.`);
  const p = plugStatus();
  const msg = S.connLost ? ['Can\'t reach the console', 'The console server isn\'t responding. This page will reconnect on its own.']
    : p.status === 'down' ? scopeProblem(p) ?? ['Can\'t reach Plug', `The console is running but Plug at ${esc(p.url || '')} isn't answering (${esc(p.error || 'no response')}). It will keep retrying.`]
      : ['Connecting to Plug', 'Waiting for the first board from the ledger.'];
  return bar + `<div class="scroller" id="scroller">${emptyHTML(S.connLost || p.status === 'down' ? 'warning' : 'changes', msg[0], msg[1])}</div>`;
}

// ---------------------------------------------------------------- views
// Only the issue page is still a hand-built screen; every other route is a
// compiled view.
const VIEWS = {};

function ring(pct, size = 16) {
  const r = (size - 3) / 2, c = 2 * Math.PI * r;
  return `<svg class="ring" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" aria-hidden="true"><circle class="track" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="2"/><circle class="fill" cx="${size / 2}" cy="${size / 2}" r="${r}" fill="none" stroke-width="2" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - pct / 100)}"/></svg>`;
}
// The scope crumb for a record: its scope node's page, named by the node.
function recordScopeLink(it) {
  const node = recordNode(it.id);
  const typed = scopeModeOf(S.snap) === 'typed';
  const scope = modelIndex().byId.get(typed ? typedAccessScope(node, it) : recordScopeId(node));
  // Typed crumbs name the scope this record was read through. A record with
  // no readable access scope falls back to its published home, else says so.
  if (typed && !scope) {
    const home = modelIndex().byId.get(homeScopeId(node, modelIndex()));
    return home ? `<a href="${esc(scopeHref(home))}" class="muted crumb-link">${esc(scopeTitle(home, navTemplate(home)?.tpl))}</a>` : '<span class="muted">No project</span>';
  }
  return scope ? `<a href="${esc(scopeHref(scope))}" class="muted crumb-link">${esc(scopeTitle(scope, navTemplate(scope)?.tpl))}</a>` : `<span class="muted">${esc(it.project)}</span>`;
}
function lostMembershipMessage(scope) {
  return `This record no longer belongs to ${scopeTitle(scope, navTemplate(scope)?.tpl)}.`;
}
VIEWS.issue = () => {
  const record = recordNode(S.route.id);
  const allowed = !modelIndex().typed || (S.route.project == null
    ? isScopeNode(record) || !!recordAccessScope(record) : recordInScope(record, S.route.scopeId));
  const node = allowed ? record : null;
  const it = allowed ? snapshotRecordFor(S.route.id, node) : null;
  const banners = freshnessBanner() + configNotice({ configErrors: configurationNotices() });
  if (!it) {
    // Not a legacy issue: any graph node opens its declared node page.
    if (node) { const f = facts(node); return { html: topbar(`<span class="ttl">${esc(f.displayId)}</span>`) + banners + `<div class="scroller" id="scroller"><div class="peek-body full">${genericNodeBody(node)}</div></div>` }; }
    const scope = record && !allowed && S.route.scopeId && modelIndex().byId.get(S.route.scopeId);
    const message = scope ? lostMembershipMessage(scope) : `${S.route.id} is not in anything this console can read.`;
    return { html: topbar('<span class="ttl">Not found</span>') + freshnessBanner() + emptyHTML('search', 'Not found', esc(message)) };
  }
  return { html: topbar(`${recordScopeLink(it)}<span class="sep">›</span><span class="ttl">${esc(it.id)}</span>`) + banners + `<div class="scroller" id="scroller"><div class="peek-body full">${issueBody(it)}</div></div>`, after: () => loadDetail(it) };
};

// ---------------------------------------------------------------- issue detail
function miniRow(it, extra = '', cls = '', style = '') {
  return `<a class="mini-row ${cls}" href="#/i/${encodeURIComponent(it.id)}" data-open="${esc(it.id)}"${style}>${cls.includes('nested') ? '<span class="hops">↳</span>' : ''}${statusIcon(it)}<span class="rid">${esc(it.id)}</span><span class="t" title="${esc(it.title)}">${esc(it.title)}</span><span class="s">${extra || esc(human(it.status))}</span></a>`;
}

// The blocker chain as an indented tree. Each issue appears once; repeats say so.
function chainRows(rootId) {
  const { X } = S;
  const seen = new Set([rootId]); const out = []; const LIMIT = 150;
  const all = new Set(); const stack = [rootId];
  while (stack.length) { const cur = stack.pop(); for (const b of X.byId.get(cur)?.blockedBy || []) if (b !== rootId && !all.has(b)) { all.add(b); stack.push(b); } }
  const walk = (id, depth) => {
    for (const b of X.byId.get(id)?.blockedBy || []) {
      if (out.length >= LIMIT) return;
      const bi = X.byId.get(b);
      const pad = ` style="padding-left:${12 + Math.min(depth, 6) * 14}px"${depth > 6 ? ` data-depth="${depth + 1}"` : ''}`;
      if (!bi) {
        seen.add(b); // Its ID is shown even though the record is unavailable.
        out.push(`<div class="mini-row nested"${pad}><span class="hops">↳</span><span class="rid">${esc(b)}</span><span class="t">Not visible to this console</span></div>`);
        continue;
      }
      if (seen.has(b)) { out.push(miniRow(bi, 'shown above', 'nested repeat', pad)); continue; }
      seen.add(b);
      out.push(miniRow(bi, bi.blockedBy.length ? `<span class="t-blocked">waits on ${bi.blockedBy.length}</span>` : esc(human(bi.status)), 'nested', pad));
      walk(b, depth + 1);
    }
  };
  walk(rootId, 0);
  const missing = all.size - seen.size + 1;
  if (missing > 0) out.push(`<div class="mini-row nested"><span class="t muted">${plural(missing, 'more prerequisite')} not shown. Open a blocker to follow its chain.</span></div>`);
  return out.join('');
}

function leaseLine(lease) {
  if (!lease || !lease.holder) return '';
  const exp = ts(lease.expiresAt);
  if (exp && exp < Date.now()) return `Claim by <b>${esc(lease.holder)}</b> expired ${esc(relLong(lease.expiresAt))}`;
  return `Claimed by <b>${esc(lease.holder)}</b>${lease.expiresAt ? ` until ${esc(absTime(lease.expiresAt))}` : ''}`;
}

function issueCallouts(it) {
  const me = S.snap.me;
  const waits = waitingOn(it);
  let h = '';
  if (me && waits.includes(me) && isOpen(it)) {
    const lc = it.lastComment;
    h += `<div class="callout you">${icon('person')}<div><b>Waiting on you.</b> ${lc ? `Latest comment${lc.who ? ` from ${esc(lc.who)}` : ''}, ${esc(relLong(lc.time))}: “${esc(lc.text.replace(/\\n|\n/g, ' ').slice(0, 220))}${lc.text.length > 220 ? '…' : ''}”` : 'No comment explains the ask yet; see the description below.'}</div></div>`;
  } else if (waits.length && isOpen(it)) {
    h += `<div class="callout you">${icon('person')}<div><b>Waiting on ${esc(waits.map(cap).join(', '))}.</b></div></div>`;
  }
  if (isOpen(it) && markedBlocked(it) && !it.blockedBy.length && !it.blockedHidden) {
    h += `<div class="callout">${icon('warning')}<div><b>Marked blocked, but no blocker is linked.</b> Plug can't tell what this is waiting for. Link the blocking issue so it shows up under Blocked.</div></div>`;
  }
  return h;
}
// The read-only plug command comes from the adapter (argv), quoted here once.
// The legacy form is only offered for legacy records; anything else without an
// adapter command gets no button rather than a command Plug would reject.
function readCommand(it) {
  const node = recordNode(it.id);
  const mode = scopeModeOf(S.snap);
  const scope = mode === 'typed' ? typedAccessScope(node, it) : null;
  const argv = mode === 'typed' ? node?.['pl:scopedFacts']?.[scope]?.readCommand : fieldValue(node, 'pl:readCommand');
  if (Array.isArray(argv) && argv.length &&
      (mode !== 'typed' || (scope && argv[1] === '--scope' && argv[2] === scopeKey(modelIndex().byId.get(scope)) && !argv.includes('--project')))) {
    return argv.map((a) => shq(String(a))).join(' ');
  }
  if (mode && mode !== 'legacy') return null;
  if (!node || isLegacyRecord(node)) return `plug --project ${shq(it.project)} --json get ${shq(it.id)}`;
  return null;
}
function issueTools(it) {
  const cmd = readCommand(it);
  const scope = modelIndex().typed ? typedAccessScope(recordNode(it.id), it) : null;
  return `<div class="tools"><button class="btn" data-copy="${esc(it.id)}">${icon('copy')}Copy ID</button>${cmd ? `<button class="btn" data-copy="${esc(cmd)}" title="${esc(cmd)}">${icon('copy')}Copy plug command</button>` : ''}${S.route.view !== 'issue' ? `<a class="btn" href="${esc(issueHref(rawIssueId(it.id) || it.id, scope))}">${icon('expand')}Open full page</a>` : ''}</div>`;
}
// Full page, Peek and local feed accounting use the same declared node page.
let recordPageCache = { pages: new Map() };
function recordPageModel(node) {
  if (!S.domainGraph || !S.uiGraph || !S.compiled || !node) return null;
  const params = S.compiled.manifest.params;
  if (recordPageCache.graph !== S.domainGraph || recordPageCache.ui !== S.uiGraph || recordPageCache.params !== params) {
    recordPageCache = { graph: S.domainGraph, ui: S.uiGraph, params, pages: new Map() };
  }
  const { pages } = recordPageCache;
  const id = node['@id'];
  const selected = modelIndex().typed ? selectedRecordScope(node) : null;
  const accessScope = modelIndex().typed ? recordAccessScope(node, selected) : null;
  if (selected != null && !accessScope) return null;
  const key = JSON.stringify([id, accessScope]);
  if (pages.has(key)) return pages.get(key);
  let page = null;
  try {
    const pageId = pageIdFor(node, S.compiled);
    if (pageId) page = compileScoped(S.domainGraph, S.uiGraph, { pageId, currentNode: node, accessScope, params }).nodePages[pageId] || null;
  } catch { page = null; }
  pages.set(key, page);
  return page;
}
const overdueBadge = (value, open) => open && isOverdue(value) ? ' <span class="chip warn">Overdue</span>' : '';
const nodePageWarning = (page) => page.configErrors?.length
  ? `<div class="callout" role="alert">${icon('warning')}<div><b>This page's configuration has a problem.</b>${configErrorItems(page.configErrors)}</div></div>` : '';

function detailProps(page, ctx) {
  const lifecycle = deriveLifecycle(page.node, ctx.domain, ctx.index);
  const f = facts(page.node, { lifecycle });
  // A typed record can name a parent this console cannot read. Keep its row
  // and say so, as hidden blockers already do, rather than dropping it.
  const hiddenParent = page.node?.['pl:parentExists'] === true;
  const isParentField = (field) => String(field || '').replace(/^[a-z]+:/i, '').replace(/^fields\./, '') === 'parent';
  const unreadParent = (cell) => hiddenParent && isParentField(cell.field) && !hasValue(cell.raw);
  const fields = (page.fields || []).map((cell) => withWorkflowValue(cell, page.node, ctx))
    .filter((cell) => (hasValue(cell.raw) || unreadParent(cell)) && !isHeaderIdentity(cell, f)
      && widgetName(cell.widget) !== 'markdown' && !(widgetName(cell.widget) === 'title' && cell.field === page.titleField));
  if (!fields.length) return '';
  const dueFields = graphTermKeys(ctx.ui, 'pl', 'dueAt', 'fields.dueAt');
  return `<dl class="props">${fields.map((cell) => {
    const widget = widgetName(cell.widget);
    const due = widget === 'date' && dueFields.has(cell.field);
    const blocked = widget === 'status' && isWorkflowStatus(cell.field, ctx) && String(cell.raw) === String(f.status)
      && !lifecycle.terminal && lifecycle.blocked && !lifecycle.markedBlocked;
    if (unreadParent(cell)) return `<dt>${esc(cell.label || humanTerm(String(cell.field).split(/[.:]/).pop()))}</dt><dd><span class="muted">Not visible to this console</span></dd>`;
    return `<dt>${esc(cell.label || humanTerm(String(cell.field).split(/[.:]/).pop()))}</dt><dd>${due ? icon('calendar') : ''}${renderCell(cell, ctx, { f, place: 'detail' })}${due ? overdueBadge(cell.raw, !lifecycle.terminal) : ''}${blocked ? ' <span class="chip blocked">Blocked</span>' : ''}</dd>`;
  }).join('')}</dl>`;
}

function matchesSnapshotBlockers(targets, blockers) {
  if (targets.length !== blockers.length) return false;
  const unmatched = new Set(blockers);
  // An unavailable graph endpoint has no fields.id, but the legacy adapter
  // still encodes the snapshot ID in its canonical reference.
  return targets.every(({ id, node }) => {
    const short = node?.['pl:fields']?.id ?? shortLegacyId(id);
    return unmatched.delete(id) || (short != null && unmatched.delete(short));
  });
}

function detailRelations(page, ctx, it) {
  return (page.resolvedRelations || []).map((rel) => {
    const hidden = rel.hidden || 0;
    const targets = (rel.rows || []).map((r) => {
      const id = refId(r.id || r);
      const node = r.node === null ? null : r.node || ctx.index.byId.get(id);
      return { id, node, edge: r.edge, life: node ? deriveLifecycle(node, ctx.domain, ctx.index) : null };
    });
    if (!targets.length && !hidden) return '';
    const out = rel.direction === 'out' || rel.direction === 'outgoing';
    const effective = rel.relation === 'effective-blocker';
    const waiting = effective && out;
    const holding = effective && (rel.direction === 'in' || rel.direction === 'incoming');
    const children = rel.relation === 'parent-child' && out;
    const count = rel.count ?? (targets.length + hidden);
    let summary = fmtN(count), extra = '', overflow = '', displayed = targets;
    let glyph = icon(waiting ? 'arrowUp' : holding ? 'arrowDown' : 'link');
    if (children) {
      const done = targets.filter((t) => t.life?.lifecycle === 'done').length;
      const canceled = targets.filter((t) => t.life?.lifecycle === 'canceled').length;
      const blocked = targets.filter((t) => t.life?.blocked && !t.life.terminal).length;
      glyph = ring(count > canceled ? Math.round(100 * done / (count - canceled)) : 0, 14);
      summary = `${fmtN(done + canceled)}/${fmtN(count)}`;
      if (blocked) extra = `<span class="r c">${fmtN(blocked)} blocked</span>`;
      const key = `kids:${JSON.stringify([page.nodeId, rel.id])}`;
      const expanded = Boolean(S.expanded[key]);
      // Sort a copy; leave the compiler's relation membership untouched.
      const sorted = [...targets].sort((a, b) => {
        const left = facts(a.node), right = facts(b.node);
        return Number(Boolean(a.life?.terminal)) - Number(Boolean(b.life?.terminal)) ||
          prio(left) - prio(right) || compareRecordIds(left?.displayId ?? a.id, right?.displayId ?? b.id);
      });
      displayed = expanded ? sorted : sorted.slice(0, 8);
      if (sorted.length > 8) overflow = `<button class="mini-more" data-expand="${esc(key)}" aria-expanded="${expanded}">${expanded ? 'Show fewer' : `Show ${fmtN(sorted.length - displayed.length)} more`}</button>`;
    }
    // The compatibility chain only describes this panel when its direct links
    // match the declared set. It never substitutes unrelated snapshot rows.
    // Typed snapshots carry blockers the console read in admitted scopes at
    // the same pin, so the chain and downstream totals apply in both modes.
    const depth = waiting && it && matchesSnapshotBlockers(targets, it.blockedBy) ? S.X.depth(it.id) : 0;
    const chainOpen = depth > 1 && S.chainOpen.has(it.id);
    if (depth > 1) extra = `<button class="linkish r" data-chain="${esc(it.id)}">${chainOpen ? 'Show direct blockers only' : `Show the chain · ${depth} levels deep`}</button>`;
    const down = holding && it ? S.X.downstream(it.id) : 0;
    if (down > targets.length) summary += ` directly · ${fmtN(down)} downstream`;
    const body = chainOpen ? chainRows(it.id) : displayed.map((t) => {
      if (!t.node) return `<div class="mini-row"><span class="rid" title="${esc(t.id)}">${esc(localName(t.id) || t.id)}</span><span class="t">Not visible to this console</span></div>`;
      const blockers = (t.life.effectiveBlockers || []).length + t.life.blockedHidden;
      // A typed link edge carries a console URN as its relation; its plain
      // name is the link kind. Name only a relation that differs from the panel.
      const edgeRel = /^urn:plug-console:/.test(String(t.edge?.relation || '')) ? t.edge?.kind : t.edge?.relation;
      const kind = rel.relation === 'related' && edgeRel && edgeRel !== rel.relation ? esc(humanTerm(edgeRel)) : '';
      return nodeMiniRow(t.node, t.life, waiting && blockers ? `<span class="t-blocked">waits on ${fmtN(blockers)}</span>` : kind, ctx.scopeId);
    }).join('');
    const unseen = hidden ? `<div class="mini-row"><span class="t">+${fmtN(hidden)} more you can't see</span></div>` : '';
    return `<div class="psec"><div class="psec-h">${glyph}${esc(rel.title || humanTerm(rel.relation))}<span class="c">${summary}</span>${extra}</div><div class="mini">${body}${unseen}${overflow}</div></div>`;
  }).join('');
}

function detailMarkdown(page, ctx, clamp = false) {
  return (page.fields || []).filter((cell) => widgetName(cell.widget) === 'markdown' && hasValue(cell.raw)).map((cell) => {
    const key = `desc:${JSON.stringify([page.nodeId, cell.field])}`;
    const long = clamp && String(cell.raw).length > 900 && !S.expanded[key];
    return `<div class="psec"><div class="psec-h">${esc(cell.label || 'Description')}</div><div class="prose${long ? ' clamp' : ''}">${renderMarkdown(String(cell.raw), ctx.resolveRef)}</div>${long ? `<button class="linkish" data-expand="${esc(key)}">Show more</button>` : ''}</div>`;
  }).join('');
}

function modelIssueBody(it, page) {
  const ctx = renderCtx(modelIndex().typed ? detailScope(it) : null);
  const { tiles, panels } = nodePageChildren(page, ctx, { compact: true });
  return `<h2>${esc(page.titleValue || it.title)}</h2>${issueCallouts(it)}${nodePageWarning(page)}${tiles}${detailProps(page, ctx)}${detailRelations(page, ctx, it)}${panels}${detailMarkdown(page, ctx, true)}<div class="psec" id="detail-extra" data-for="${esc(detailKey(it))}">${detailExtra(it)}</div>${issueTools(it)}`;
}
const isLegacyRecord = (node) => String(node?.['@id'] || '').startsWith('plug://legacy/');
function issueBody(it) {
  const node = recordNode(it.id);
  const page = recordPageModel(node);
  if (page) return modelIssueBody(it, page);
  // A typed record without a scoped page opens its generic node page, which
  // names the record and shows its declared facts.
  if (scopeModeOf(S.snap) === 'typed') return genericNodeBody(node);
  return legacyIssueBody(it);
}
function legacyIssueBody(it) {
  const { X } = S;
  const parent = it.parent ? X.byId.get(it.parent) : null;
  const kids = X.kids(it.id);
  const deps = X.openDependents(it.id).sort((a, b) => prio(a) - prio(b));
  const down = X.downstream(it.id);
  const relLinks = X.related.get(it.id) || [];
  let h = `<h2>${esc(it.title)}</h2>${issueCallouts(it)}`;
  const lab = it.labels.length ? it.labels.map((l) => { const i = l.indexOf(':'); const ns = i > 0 ? l.slice(0, i) : l; return `<span class="chip"><span class="dot" style="background:${nsColor(ns)}"></span>${esc(l)}</span>`; }).join('') : '<span class="muted">None</span>';
  const props = [
    ['Status', `${statusIcon(it, false)}${esc(human(it.status))}${isBlocked(it) && !markedBlocked(it) ? ' <span class="chip blocked">Blocked</span>' : ''}`],
    ['Priority', `${priorityIcon(it.priority)}${esc(PRIORITY_NAMES[it.priority] || 'No priority')}`],
    ['Type', `${esc(human(it.type))}${it.kind && it.kind !== it.type ? ` <span class="chip kind" title="Type in the source system">${esc(cap(it.kind))}</span>` : ''}`],
    ['Project', recordScopeLink(it)],
    ...(parent ? [['Parent', `<a href="#/i/${encodeURIComponent(parent.id)}" data-open="${esc(parent.id)}" class="linkish strong">${esc(parent.title)}</a>`]] : it.parent ? [['Parent', esc(it.parent)]] : []),
    ['Labels', lab],
    ...(it.assignee ? [['Assignee', `${personBadge(it.assignee)}${esc(it.assignee)}`]] : []),
    ...(it.owner ? [['Owner', `<span class="muted">${esc(it.owner)}</span>`]] : []),
    ['Created', `<span title="${esc(absTime(it.createdAt))}">${esc(absDate(it.createdAt))}</span>`],
    ['Last activity', `<span title="${esc(absTime(it.lastActivity))}">${esc(relLong(it.lastActivity))}</span>${it.lastActivitySource === 'imported' ? ' <span class="muted">(source system)</span>' : ''}`],
    ...(it.startedAt ? [['Started', esc(absDate(it.startedAt))]] : []),
    ...(it.dueAt ? [['Due', `${icon('calendar')}${esc(calendarDate(it.dueAt))}${overdueBadge(it.dueAt, isOpen(it))}`]] : []),
    ...(it.closedAt ? [[it.cls === 'canceled' ? 'Canceled' : 'Closed', esc(absTime(it.closedAt))]] : []),
  ];
  h += `<dl class="props">${props.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;

  if (it.blockedBy.length || it.blockedHidden) {
    const depth = X.depth(it.id);
    const open = S.chainOpen.has(it.id);
    let rows = '';
    if (open) rows = chainRows(it.id);
    else for (const b of it.blockedBy) {
      const bi = X.byId.get(b);
      rows += bi ? miniRow(bi, bi.blockedBy.length ? `<span class="t-blocked">waits on ${bi.blockedBy.length}</span>` : '') : `<div class="mini-row"><span class="rid">${esc(b)}</span><span class="t">Not visible to this console</span></div>`;
    }
    if (it.blockedHidden) rows += `<div class="mini-row"><span class="t">+${plural(it.blockedHidden, 'blocker')} you can't see</span></div>`;
    const toggle = depth > 1 ? `<button class="linkish r" data-chain="${esc(it.id)}">${open ? 'Show direct blockers only' : `Show the chain · ${depth} levels deep`}</button>` : '';
    h += `<div class="psec"><div class="psec-h">${icon('arrowUp')}Waiting on<span class="c">${it.blockedBy.length + (it.blockedHidden || 0)}</span>${toggle}</div><div class="mini">${rows}</div></div>`;
  }
  if (deps.length) {
    const shown = S.expanded['dep:' + it.id] ? deps : deps.slice(0, 6);
    h += `<div class="psec"><div class="psec-h">${icon('arrowDown')}Holding up<span class="c">${deps.length}${down > deps.length ? ` directly · ${fmtN(down)} downstream` : ''}</span></div><div class="mini">${shown.map((d) => miniRow(d)).join('')}${deps.length > shown.length ? `<button class="mini-more" data-expand="dep:${esc(it.id)}">Show ${deps.length - shown.length} more</button>` : ''}</div></div>`;
  }
  if (kids.length) {
    const s = stats(kids);
    const sorted = [...kids].sort((a, b) => isTerminal(a) - isTerminal(b) || prio(a) - prio(b) || compareRecordIds(a.id, b.id));
    const shown = S.expanded['kids:' + it.id] ? sorted : sorted.slice(0, 8);
    h += `<div class="psec"><div class="psec-h">${ring(s.pct, 14)}Sub-issues<span class="c">${s.finished}/${s.total}</span><span class="r c">${s.blocked ? `${s.blocked} blocked` : ''}</span></div><div class="mini">${shown.map((k) => miniRow(k)).join('')}${kids.length > shown.length ? `<button class="mini-more" data-expand="kids:${esc(it.id)}">Show ${kids.length - shown.length} more</button>` : ''}</div></div>`;
  }
  if (relLinks.length) {
    h += `<div class="psec"><div class="psec-h">${icon('link')}Related<span class="c">${relLinks.length}</span></div><div class="mini">${relLinks.map((r) => { const o = X.byId.get(r.id); return o ? miniRow(o, esc(human(r.kind))) : `<div class="mini-row"><span class="rid">${esc(r.id)}</span><span class="t">Not visible</span><span class="s">${esc(human(r.kind))}</span></div>`; }).join('')}</div></div>`;
  }
  if (it.description) {
    const long = it.description.length > 900 && !S.expanded['desc:' + it.id];
    h += `<div class="psec"><div class="psec-h">Description</div><div class="prose${long ? ' clamp' : ''}">${renderMarkdown(it.description, (id) => S.X.byId.has(id))}</div>${long ? `<button class="linkish" data-expand="desc:${esc(it.id)}">Show more</button>` : ''}</div>`;
  }
  h += `<div class="psec" id="detail-extra" data-for="${esc(detailKey(it))}">${detailExtra(it)}</div>`;
  h += issueTools(it);
  return h;
}

function detailScope(it, node = recordNode(it.id)) {
  return scopeModeOf(S.snap) === 'typed' ? typedAccessScope(node, it) : recordScopeId(node);
}
const detailKey = (it) => JSON.stringify([incarnationOf(S.snap), generationOf(S.snap), detailScope(it) ?? it.project, it.id, it.revision]);

// Drafts belong to a record in an admitted project. A publication can
// replace either detail surface while the user is typing or posting.
const commentDrafts = new Map();
function commentComposer(it, detail) {
  if (!detail.canComment || detail.project !== it.project) return '';
  const key = JSON.stringify([bootOf(S.snap), incarnationOf(S.snap), generationOf(S.snap), it.project, it.id]);
  const draft = commentDrafts.get(key);
  if (draft?.posted) draft.posted = draft.posted.filter(post => detail.revision < post.revision);
  const posted = (draft?.posted || []).map(post => `<div class="act"><span class="a-ic">${icon('comment')}</span><div><div class="a-meta">Posted · syncing activity</div><div class="a-body prose">${renderMarkdown(post.body, id => S.X.byId.has(id))}</div></div></div>`).join('');
  return `${posted}<form class="comment-form" data-comment-key="${esc(key)}">
    <label for="comment-body">Add a comment</label>
    <textarea id="comment-body" name="body" rows="3" required ${draft?.sending ? 'readonly' : ''}>
${esc(draft?.text || '')}</textarea>
    <div class="comment-actions"><span role="status">${esc(draft?.message || '')}</span>
    <button class="btn" type="submit" ${draft?.sending || !draft?.text?.trim() ? 'disabled' : ''}>${draft?.sending ? 'Posting…' : 'Post comment'}</button></div></form>`;
}

document.addEventListener('input', event => {
  const form = event.target.closest('.comment-form');
  if (!form || event.target.name !== 'body') return;
  const key = form.dataset.commentKey;
  const draft = commentDrafts.get(key) || {};
  if (draft.sending) return;
  draft.text = event.target.value;
  draft.requestId = null;
  draft.message = '';
  if (draft.text || draft.posted?.length) commentDrafts.set(key, draft);
  else commentDrafts.delete(key);
  form.querySelector('[role=status]').textContent = '';
  form.querySelector('button').disabled = !draft.text.trim();
});

document.addEventListener('submit', async event => {
  const form = event.target;
  if (!form.matches('.comment-form')) return;
  event.preventDefault();
  const key = form.dataset.commentKey;
  const draft = commentDrafts.get(key);
  if (draft?.sending || !draft?.text?.trim()) return;
  const [bootId, incarnation, contractGeneration, project, id] = JSON.parse(key);
  draft.sending = true;
  draft.requestId ??= Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
  const body = draft.text;
  form.elements.body.readOnly = true;
  const button = form.querySelector('button');
  button.disabled = true;
  button.textContent = 'Posting…';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await fetch('/api/comments', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
      body: JSON.stringify({ bootId, incarnation, contractGeneration, project, id, body, requestId: draft.requestId }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Plug could not post the comment.');
    if (!Number.isSafeInteger(result.revision)) throw new Error('Plug did not confirm the comment.');
    (draft.posted ??= []).push({ revision: result.revision, body });
    draft.text = '';
    draft.requestId = null;
    draft.message = 'Comment posted.';
  } catch (error) {
    draft.message = `${error.message || 'Could not confirm the comment.'} Your draft is ready to retry.`;
  } finally {
    clearTimeout(timer);
    draft.sending = false;
    // Navigation and stream updates may have replaced the form.
    if (document.querySelector('.comment-form')?.dataset.commentKey === key) rerenderDetail();
  }
});

function detailExtra(it) {
  let d = S.details.get(detailKey(it));
  let updating = false;
  if (!d || d.loading) {
    // Keep showing the previous revision's activity while the new one loads.
    // Only reuse activity from the same ledger incarnation and record.
    const scope = detailScope(it) ?? it.project;
    const prev = [...S.details.values()].reverse().find(v => sameContract(v.publication, S.snap) &&
      v.scope === scope && v.id === it.id && !v.loading && !v.error);
    if (prev) { d = prev; updating = true; }
  }
  if (!d || d.loading) return `<div class="psec-h">Activity</div><div class="skeleton" style="width:70%"></div><div class="skeleton" style="width:45%"></div>`;
  if (d.error) return `<div class="psec-h">Activity</div><div class="muted-line">Couldn't load activity (${esc(d.error)}). <button class="linkish" data-act="retry-detail">Try again</button></div>`;
  let h = '';
  const imp = d.imported || {};
  const impKeys = Object.keys(imp).filter((k) => ['notes', 'design', 'acceptance_criteria'].includes(k));
  if (impKeys.length) {
    const open = S.expanded['imp:' + it.id];
    h += `<div class="psec"><div class="psec-h">Imported notes<span class="c">${impKeys.map(human).join(', ')}</span><button class="linkish r" data-expand="imp:${esc(it.id)}">${open ? 'Hide' : 'Show'}</button></div>${open ? impKeys.map((k) => `<div class="prose"><h4>${esc(human(k))}</h4>${renderMarkdown(imp[k], (id) => S.X.byId.has(id))}</div>`).join('') : ''}</div>`;
  }
  const acts = [{ time: it.createdAt, ic: 'plus', meta: 'Created' }];
  for (const c of d.comments || []) acts.push({ time: c.time, ic: 'comment', meta: c.who ? `<b>${esc(c.who)}</b>${c.imported ? ' <span class="muted">(imported)</span>' : ''}` : 'Comment', body: c.body });
  if (it.closedAt) acts.push({ time: it.closedAt, ic: it.cls === 'canceled' ? 'close' : 'check', meta: it.cls === 'canceled' ? 'Canceled' : 'Closed', body: it.closeReason || '' });
  acts.sort((a, b) => (ts(a.time) || 0) - (ts(b.time) || 0));
  const lease = leaseLine(d.lease);
  if (lease) acts.push({ time: null, ic: 'person', meta: `<span data-lease-exp="${esc(d.lease.expiresAt || '')}">${lease}</span>` });
  h += `<div class="psec-h">Activity<span class="c">${(d.comments || []).length ? plural(d.comments.length, 'comment') : 'No comments'}${updating ? ' · updating…' : ''}</span></div><div class="activity">${acts.map((a) => `<div class="act"><span class="a-ic">${icon(a.ic)}</span><div><div class="a-meta">${a.meta}${a.time ? ` · <span title="${esc(absTime(a.time))}">${esc(relLong(a.time))}</span>` : ''}</div>${a.body ? `<div class="a-body prose">${renderMarkdown(a.body, (id) => S.X.byId.has(id))}</div>` : ''}</div></div>`).join('')}</div>`;
  return h + commentComposer(it, d);
}

async function loadDetail(it, { force = false } = {}) {
  const publication = S.snap, incarnation = incarnationOf(publication), mode = scopeModeOf(publication);
  const node = recordNode(it.id), scope = detailScope(it, node);
  if (mode && mode !== 'legacy' && !(mode === 'typed' && scope)) return;
  const key = detailKey(it);
  if (S.pending.has(key)) return S.pending.get(key).promise;
  const have = S.details.get(key);
  if (!force && have && !have.loading && (!have.error || Date.now() - have.at < 10000)) return;
  const request = { controller: new AbortController() };
  S.pending.set(key, request);
  S.details.set(key, { loading: true });
  request.promise = (async () => {
    let result;
    try {
      // Graph records are read by their canonical home scope and record IDs.
      // Only legacy records may fall back to the project selector.
      if (node && !scope && !isLegacyRecord(node)) throw new Error('No unambiguous home scope for this record');
      const query = scope ? new URLSearchParams({ scope, id: node['@id'] })
        : new URLSearchParams({ project: it.project, id: it.id });
      if (it.cls === 'working') query.set('lease', '1');
      const { r, body: d } = await getJSON(`/api/issue?${query}`, { controller: request.controller, readError: true });
      if (!r.ok) throw new Error(d?.error || r.statusText || `HTTP ${r.status}`);
      if (d?.revision !== it.revision || (d?.incarnation ?? null) !== incarnation || d.id !== it.id ||
          (d.contractGeneration != null && d.contractGeneration !== generationOf(publication)) ||
          (d.scopeMode != null && d.scopeMode !== mode) ||
          (mode === 'typed' && (d.contractGeneration !== generationOf(publication) ||
            d.scopeNode !== scope || d.recordId !== node['@id'])) ||
          (mode === 'typed' && d.project != null && d.project !== scope && d.project !== scopeKey(modelIndex().byId.get(scope)))) {
        throw new Error('the issue changed while loading');
      }
      result = { ...d, id: it.id, publication, scope: scope ?? it.project };
    } catch (e) { result = { error: String(e.message || e), at: Date.now() }; }
    // A request from a retired boot cannot touch a replacement's cache or DOM.
    if (S.pending.get(key) !== request || !sameContract(publication, S.snap)) return;
    S.pending.delete(key);
    if (mode === 'typed' && detailScope(it) !== scope) { S.details.delete(key); return; }
    S.details.set(key, result);
    if (S.details.size > 300) for (const k of [...S.details.keys()].slice(0, 100)) if (!S.pending.has(k)) S.details.delete(k);
    const el = document.getElementById('detail-extra');
    if (el && el.dataset.for === key) {
      const active = document.activeElement;
      const caret = el.contains(active) && active.id === 'comment-body' ? [active.selectionStart, active.selectionEnd] : null;
      el.innerHTML = detailExtra(it);
      if (caret && el.querySelector('textarea')) {
        const field = el.querySelector('textarea');
        field.focus({ preventScroll: true });
        field.setSelectionRange(...caret);
      }
      scopeRecordLinks(el, scope);
    }
  })();
  return request.promise;
}
function resetDetailRequests(ledgerChanged) {
  for (const request of S.pending.values()) request.controller.abort();
  S.pending.clear();
  if (ledgerChanged) { S.details.clear(); commentDrafts.clear(); recordPageCache.pages.clear(); }
  else for (const [key, d] of S.details) if (d.loading || d.error) S.details.delete(key);
}

function nodeMiniRow(node, lifecycle, extra, scope) {
  const f = facts(node, { lifecycle });
  return `<a class="mini-row" href="${esc(issueHref(f.id, scope))}" data-open="${esc(f.id)}">${statusIcon(f)}<span class="rid">${esc(f.displayId)}</span><span class="t" title="${esc(f.title)}">${esc(f.title)}</span><span class="s">${extra || esc(human(f.status))}</span></a>`;
}
// Graph-only records use the same declared fields, panels and diagnostics as
// records that also have compatibility activity data.
function genericNodeBody(node) {
  const page = recordPageModel(node);
  const title = `<h2>${esc(page?.titleValue || facts(node).title)}</h2>`;
  if (!page) return title + '<div class="muted-line">No node page is declared for this type in the UI graph.</div>';
  const ctx = renderCtx(modelIndex().typed ? recordAccessScope(node) : null);
  const { tiles, panels } = nodePageChildren(page, ctx, { compact: true });
  return `${title}${nodePageWarning(page)}${tiles}${detailProps(page, ctx)}${detailRelations(page, ctx)}${panels}${detailMarkdown(page, ctx)}`;
}
function renderGenericPeek(el, node, scope) {
  const f = facts(node);
  el.dataset.id = node['@id'];
  el.innerHTML = `<div class="peek-top"><div class="crumbs"><span class="cur">${esc(f.displayId)}</span></div><button class="icon-btn" data-copy="${esc(f.displayId)}" title="Copy ID (c)" aria-label="Copy ID">${icon('copy')}</button><a class="icon-btn" href="${esc(issueHref(node['@id'], scope))}" title="Open full page (o)" aria-label="Open full page">${icon('expand')}</a><button class="icon-btn" data-act="close-peek" title="Close (Esc)" aria-label="Close">${icon('close')}</button></div><div class="peek-body">${genericNodeBody(node)}</div>`;
  el.classList.add('open');
}
function rememberPeekScroll(el) {
  const body = $('.peek-body', el);
  // The mounted ID is canonical for typed records and legacy for issue details.
  if (el.classList.contains('open') && body && el.dataset.id) scrollMemo.set(`peek:${el.dataset.id}`, body.scrollTop);
}
function renderPeek() {
  const el = $('#peek');
  rememberPeekScroll(el);
  const typed = modelIndex().typed;
  const unresolvedScope = typed && S.route.project != null && !S.route.scopeId;
  if (!S.peek || S.route.view === 'issue' || unresolvedScope) { el.classList.remove('open'); el.innerHTML = ''; delete el.dataset.id; return; }
  const node = recordNode(S.peek);
  const unresolvedPeek = S.peekScope == null && S.route.unresolvedLegacyPeek === S.peek;
  if (typed && S.peekScope == null && !unresolvedPeek) {
    // A canonical scoped board selects its scope even after a move.
    const boardScope = S.route.scopeId;
    const scope = boardScope ?? recordAccessScope(node);
    if (boardScope || recordInScope(node, scope)) {
      S.peekScope = scope;
      replaceRoute(routeHash(S.peek, scope));
    }
  } else if (typed && S.peekScope?.startsWith('plug://legacy/project/') && !scopes().ids.has(S.peekScope)) {
    const mapped = scopes().legacyAliases.get(S.peekScope);
    if (mapped?.length === 1 && legacyNames(mapped[0]).some(name => legacyScopeId(name) === S.peekScope)) {
      S.peekScope = mapped[0]['@id'];
      replaceRoute(routeHash(S.peek, S.peekScope));
    }
  }
  const accessScope = typed && !unresolvedPeek ? recordAccessScope(node) : null;
  if (typed && (S.peekScope != null || unresolvedPeek) && !accessScope) {
    const scope = scopes().ids.has(S.peekScope) ? modelIndex().byId.get(S.peekScope) : null;
    const message = scope ? lostMembershipMessage(scope) : "The selected project is unavailable.";
    el.classList.add('open');
    delete el.dataset.id;
    // Preserve the live region across publications with the same message.
    if ($('[data-peek-unavailable]', el)?.textContent === message) return;
    const hadFocus = el.contains(document.activeElement);
    el.innerHTML = `<div class="peek-top"><div class="crumbs"><span class="cur">Record unavailable</span></div><button class="icon-btn" data-act="close-peek" title="Close (Esc)" aria-label="Close">${icon('close')}</button></div><div class="peek-body"><div class="callout" role="alert">${icon('warning')}<div data-peek-unavailable>${esc(message)}</div></div></div>`;
    if (hadFocus) $('[data-act="close-peek"]', el).focus({ preventScroll: true });
    return;
  }
  const it = snapshotRecordFor(S.peek, node);
  if (!it && (!node || (typed && !accessScope && !isScopeNode(node)))) {
    el.classList.remove('open'); el.innerHTML = ''; delete el.dataset.id; return;
  }
  if (it) {
    const index = scopeIndex(S.domainGraph, modelIndex(), accessScope);
    const parent = typed ? recordNode(fieldValue(node, 'pl:parent', { index })) : S.X.byId.get(it.parent);
    el.dataset.id = it.id;
    const parentId = typed ? parent?.['@id'] : parent?.id;
    const parentTitle = typed ? facts(parent)?.title : parent?.title;
    el.innerHTML = `<div class="peek-top"><div class="crumbs">${recordScopeLink(it)}${parentId ? `<span class="sep">›</span><a class="crumb-parent" href="${esc(issueHref(parentId, accessScope))}" data-open="${esc(parentId)}" title="${esc(parentTitle)}">${esc(parentTitle)}</a>` : ''}<span class="sep">›</span><span class="cur">${esc(it.id)}</span></div><button class="icon-btn" data-copy="${esc(it.id)}" title="Copy ID (c)" aria-label="Copy ID">${icon('copy')}</button><a class="icon-btn" href="${esc(issueHref(rawIssueId(it.id) || it.id, accessScope))}" title="Open full page (o)" aria-label="Open full page">${icon('expand')}</a><button class="icon-btn" data-act="close-peek" title="Close (Esc)" aria-label="Close">${icon('close')}</button></div><div class="peek-body">${issueBody(it)}</div>`;
    el.classList.add('open');
    loadDetail(it);
  } else renderGenericPeek(el, node, accessScope);
  scopeRecordLinks(el, accessScope);
  const body = $('.peek-body', el);
  if (body) body.scrollTop = scrollMemo.get(`peek:${el.dataset.id}`) ?? 0;
}

// ---------------------------------------------------------------- sidebar
function renderSidebar() {
  const { snap } = S;
  if (!snap) return;
  const pl = plugStatus();
  const failed = modelFailure();
  const shownRev = revisionOf(snap) ?? '—';
  let dot = 'stale', statusText;
  if (S.connLost) { dot = 'down'; statusText = 'Console unreachable'; }
  else if (failed) { dot = 'down'; statusText = "Board didn't load · retrying"; }
  else if (pl.status === 'down') { dot = 'down'; statusText = scopeProblem(pl)?.[0] || "Can't reach Plug"; }
  else if (!boardReady()) statusText = ready() ? 'Loading board' : 'Connecting to Plug';
  else if (M.snapshotError || M.error) statusText = `Stale · showing rev ${shownRev}`;
  else if (M.pending || refreshingTypedBoard(pl)) statusText = `Updating · showing revision ${shownRev}`;
  else if (pl.status === 'stale') statusText = scopeProblem(pl)?.[0] || (pl.restored ? 'Reconnecting to Plug' : 'Plug not answering');
  else if (M.uiError) statusText = `Previous UI · rev ${shownRev}`;
  else if (pl.status === 'live') { dot = ''; statusText = `Live · rev ${shownRev}`; }
  else statusText = 'Connecting to Plug';
  const problem = failed || M.snapshotError || M.error || M.uiError || pl.error;
  const hist = pl.historyPending ? `<div class="foot-row"><span class="grow">Loading history · ${pl.historyPending} left</span></div>` : '';
  // Navigation is whatever the UI graph declares; until it is compiled the
  // sidebar says so instead of inventing a menu.
  const nav = graphNav() ?? `<nav class="nav"><div class="nav-item static">${failed ? "Couldn't load navigation" : 'Loading…'}</div></nav>`;
  $('#sidebar').innerHTML = `<div class="ws"><span class="ws-mark">P</span><span class="ws-name">Plug</span><span class="ws-sub" title="${esc(problem ? `${statusText}: ${problem}` : statusText)}"><span class="live-dot ${dot}"></span></span></div>` +
    `<button class="search-btn" data-act="palette">${icon('search')}<span>Search</span><kbd>⌘K</kbd></button>` + nav +
    `<div class="sidebar-foot">${hist}<div class="foot-row"><span class="live-dot ${dot}"></span><span class="grow" title="${esc(problem || '')}">${esc(statusText)}</span><button class="icon-btn" data-act="keys" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">${icon('keyboard')}</button><button class="icon-btn" data-act="theme" title="Theme: ${esc(S.theme)}" aria-label="Change theme">${icon(document.documentElement.dataset.theme === 'light' ? 'sun' : 'moon')}</button></div><div class="foot-row"><span class="grow" id="checked"></span></div></div>`;
  tickFreshness();
}

// The sidebar as the UI graph declares it: sections in order, static items
// with counts, and dynamic sections listing nodes of a declared type.
function graphNav() {
  const m = S.compiled?.manifest;
  if (!m || !ready()) return null;
  const r = S.route;
  const current = navForRoute();
  const counts = new Map((m.counts || []).map((c) => [c.id, c]));
  const countFor = (n) => {
    const target = refId(n.count);
    const count = counts.get(target);
    const view = viewByRef(S.compiled.views, count?.view || n.viewRef) || S.compiled.views[n.key];
    const label = count?.label;
    if ((target && !count) || count?.configErrors.length || view?.configErrors.length) return { text: '!', label };
    // A reference page (the ontology) describes the schema; it has no work to count.
    if (!target && String(view?.layout || '').replace(/^ui:/, '') === 'ontology') return { text: '', label };
    if ((count?.kind ?? view?.countKind) === 'unread') {
      if (!Array.isArray(view?.rawEvents)) return { text: '', label };
      const unread = unreadCount(view);
      return { text: unread || '', hot: unread > 0, label };
    }
    const value = count ? count.value : view?.countValue ?? view?.count;
    return { text: value ?? '', hot: n.route === 'inbox' && value > 0, label };
  };
  const c = scopes();
  const { sections, items } = navigation();
  let html = '', first = true;
  for (const sec of sections.length ? sections : [{ items }]) {
    if (sec.dynamic) {
      if (typeKey(compiledViewForRoute()?.layout) === 'ontology' &&
          !isRecordTemplate(dynamicTemplate(sec.items)?.hrefTemplate)) continue;
      const entries = [...sec.entries].sort((a, b) => a.title.localeCompare(b.title));
      const rows = entries.map((entry) => {
        const { node, title, route } = entry;
        const href = `#/${route}`;
        const on = S.scopeNode?.['@id'] === node['@id'] && navTemplate(node) === entry;
        let sub = '';
        if (on) {
          sub = `<a class="nav-item nav-sub${r.view === 'project' ? ' on' : ''}" href="${esc(href)}"><span class="label">Overview</span></a>`;
          const collection = scopeCollectionLink(node);
          if (collection) sub += `<a class="nav-item nav-sub${current?.id === collection.id ? ' on' : ''}" href="${esc(collection.href)}"><span class="label">${esc(collection.label)}</span></a>`;
          const label = r.view === 'milestone' ? S.rollupDetail?.rollup?.title : (current?.title || compiledViewForRoute()?.title);
          if (r.view !== 'project' && label && (!collection || current?.id !== collection.id)) sub += `<a class="nav-item nav-sub on" href="${esc(hashWithPeek(location.hash, null))}"><span class="label">${esc(label)}</span></a>`;
        }
        const err = node['pl:error'];
        return `<a class="nav-item${on ? ' proj-on' : ''}" href="${esc(href)}" title="${esc(err || title)}"><span class="proj-dot" style="background:${scopeColor(node)}"></span><span class="label">${esc(title)}</span><span class="count">${err ? '!' : c.open.get(node['@id']) || 0}</span></a>${sub}`;
      }).join('');
      html += `<div class="nav-section"><span>${esc(sec.title || 'Nodes')}</span><span class="count tnum" title="${esc(discoveryNote())}">${entries.length}</span></div><div class="sidebar-scroll"><nav class="nav">${rows || '<div class="nav-item static">None found yet</div>'}</nav></div>`;
      continue;
    }
    const links = sec.items.filter((n) => n.route).map((n) => {
      const cnt = countFor(n);
      const on = !r.project && current?.id === n.id;
      const title = cnt.label ? ` title="${esc(cnt.label)}"` : '';
      const description = cnt.label && cnt.text !== '' ? ` aria-description="${esc(`${cnt.label}: ${cnt.text}`)}"` : '';
      return `<a class="nav-item${on ? ' on' : ''}" href="${esc(navHref(n))}"${on ? ' aria-current="page"' : ''}${description}>${icon(n.icon)}<span class="label">${esc(n.title || n.key)}</span><span class="count${cnt.hot ? ' hot' : ''}"${title}>${esc(String(cnt.text))}</span></a>`;
    }).join('');
    html += `${first ? '' : `<div class="nav-section nav-section-static"><span>${esc(sec.title || '')}</span></div>`}<nav class="nav">${links}</nav>`;
    first = false;
  }
  return html;
}
function discoveryNote() {
  const d = S.snap?.discovery || {};
  if (scopeModeOf(S.snap) === 'typed') {
    // Plug lists its projects; an empty one is listed, not missing.
    const rows = S.snap?.projects || [];
    const empty = rows.filter((x) => !x.error && !x.count).length;
    return `Projects come from Plug's own project list: ${plural(rows.length, 'project')}${empty ? `, ${fmtN(empty)} with nothing in ${empty === 1 ? 'it' : 'them'} yet` : ''}${d.lastSweepAt ? `; listed ${relLong(d.lastSweepAt)}` : ''}. The list refreshes every ${Math.round((d.intervalSeconds || 600) / 60)} minutes.`;
  }
  return `Projects are found by probing names from ${(d.sources || []).join(', ') || 'the server default'} every ${Math.round((d.intervalSeconds || 600) / 60)} minutes${d.lastSweepAt ? `; last scan ${relLong(d.lastSweepAt)}` : ''}. A new project can take a few minutes to appear.`;
}

function tickFreshness() {
  const el = document.getElementById('checked');
  if (!el || !S.snap) return;
  const pl = plugStatus();
  el.textContent = S.connLost ? `Last heard ${relLong(new Date(S.lastBeat).toISOString())}`
    : !boardReady() ? (pl.lastCheckAt ? `Plug checked ${relLong(pl.lastCheckAt)}` : 'No board loaded yet')
      : pl.status === 'live' && !M.pending && !M.error && !M.snapshotError ? `Checked ${relLong(pl.lastCheckAt)}`
        : `Last good read ${relLong(pl.lastOkAt)}`;
  el.title = `Plug ${pl.url || ''}${pl.serverVersion ? ` · server ${pl.serverVersion}` : ''} · ${discoveryNote()}`;
}
setInterval(() => {
  if (!S.connLost && S.lastBeat && Date.now() - S.lastBeat > HEARTBEAT_LOST_MS) { S.connLost = true; render(); return; }
  tickFreshness();
  for (const el of document.querySelectorAll('[data-lease-exp]')) {
    const t = ts(el.dataset.leaseExp);
    if (t && t < Date.now() && !el.dataset.expired) { el.dataset.expired = '1'; rerenderDetail(); break; }
  }
}, 5000);

// ---------------------------------------------------------------- routing & render
function hashParts(hash = location.hash) {
  const raw = hash.slice(1);
  const i = raw.indexOf('?');
  return i < 0 ? [raw, ''] : [raw.slice(0, i), raw.slice(i)];
}
function hashWithQuery(path, params) {
  const query = params.toString();
  return `#${path || '/'}${query ? `?${query}` : ''}`;
}
function replaceRoute(href, state = history.state) {
  history.replaceState(state, '', href);
  lastHref = location.href;
}
// Exact ui:href declarations take precedence over compatibility aliases.
function declaredRoute(path) {
  const nav = navigation().declared.get(path);
  return nav ? { view: 'v', viewId: nav.viewRef, navId: nav.id } : null;
}
function legacyViewRoute(parts) {
  return parts.length === 1 && own(MODEL_VIEW_IDS, parts[0]) ? { view: parts[0] } : null;
}
// Retain the typing of compatibility query keys even on graphs without
// parameter declarations. The compiler, not this table, resolves defaults.
const URL_PREFS = { changesKind: 'all', groupBy: 'status', showDone: false, showFrozen: false, msScope: 'active' };
// A feed can omit its parameter declaration; its built-in kind picker still
// defines these choices. Don't send an unsupported filter to the compiler.
const DEFAULT_CHANGE_KINDS = ['all', 'created', 'closed', 'comment', 'status'];
function routePreferences(query) {
  const prefs = new Map();
  const declarations = S.compiled?.manifest.parameters || [];
  for (const [key, value] of query) {
    const name = key === 'kind' && !declarations.some((p) => p.name === key) ? 'changesKind' : key;
    if (['peek', 'peekScope', 'rollupView', 'layoutFor', '__proto__', 'constructor', 'prototype'].includes(name)) continue;
    const spec = declarations.find((p) => p.name === name);
    const options = spec?.options?.length ? spec.options : DEFAULT_CHANGE_KINDS;
    if (name === 'changesKind' && !options.includes(value)) continue;
    const legacy = own(URL_PREFS, name);
    const preset = !spec && !legacy && S.uiGraph
      ? graphIndex(S.uiGraph).nodes.map((v) => fieldValue(v, 'ui:opensPrefs')).find((values) => values && own(values, name))
      : null;
    if (!spec && !preset && !legacy) continue;
    const datatype = typeKey(spec?.datatype);
    const sample = spec?.default ?? preset?.[name] ?? S.prefs[name] ?? URL_PREFS[name];
    let typed = value;
    if (datatype === 'boolean' || (!datatype && typeof sample === 'boolean')) {
      if (!['true', 'false'].includes(value)) continue;
      typed = value === 'true';
    } else if (['number', 'integer', 'int', 'float', 'decimal', 'double'].includes(datatype) || (!datatype && typeof sample === 'number')) {
      typed = Number(value);
      if (!value || !Number.isFinite(typed)) continue;
    }
    prefs.set(name, { key, value: typed });
  }
  return Object.fromEntries(prefs);
}
// An empty or duplicated scope parameter is an explicit invalid selection.
function scopeParam(params, key) {
  const values = params.getAll(key);
  return values.length > 1 ? '' : values[0] ?? null;
}
function parseRoute(hash = location.hash) {
  // The hash query holds URLSearchParams: `peek` is the record's opaque ID;
  // `peekScope` pins its access scope independently of the board's scope.
  // `layoutFor` ties an exact layout link to its nav item's saved choice;
  // other keys can name view preferences (e.g. `?changesKind=closed` or
  // `?kind=closed`). Closing Peek leaves the other parameters intact.
  const [path, query] = hashParts(hash);
  const params = new URLSearchParams(query);
  S.peek = params.get('peek');
  S.peekScope = S.peek ? scopeParam(params, 'peekScope') : null;
  const parts = routeParts(path, { bookmark: true });
  // Keep valid escapes readable even when another segment is malformed.
  const shown = parts || path.split('/').filter(Boolean).map((part) => {
    try { return decodeURIComponent(part); } catch { return part; }
  });
  const unknown = { view: 'unknown', path: shown.join('/') };
  const address = parts ? pathKey(parts) : path;
  let route;
  if (parts) {
    const { dynamicPaths, scopeAliasPaths } = navigation();
    const dynamic = dynamicPaths.get(address);
    const fixed = fixedRoute(parts);
    route = declaredRoute(address) || (fixed?.view === 'issue' && dynamic ? { ...fixed, id: dynamic.node['@id'] } : fixed)
      || (dynamic && { view: 'project', project: dynamic.node['@id'], scopePath: address });
    // A path the legacy template could generate wins over implicit view
    // routes. An exact /p/<id> scope keeps its canonical routes.
    const legacy = legacyViewRoute(parts);
    const aliases = scopeAliasPaths.get(address);
    const alias = aliases?.length === 1 ? aliases[0] : null;
    if (!route && alias && (alias.generated || !legacy) && !(parts[0] === 'p' && scopes().ids.has(parts[1]))) {
      route = { view: 'project', project: alias.token, scopePath: alias.entry.route };
    }
    // Older detail bookmarks did not encode slashes within record IDs.
    if (!route && parts[0] === 'i' && parts.length > 2) route = { view: 'issue', id: parts.slice(1).join('/') };
    let scoped;
    if (!route && parts[0] === 'p' && parts.length >= 2) {
      const rest = parts.slice(2);
      const scopeTail = pathKey(rest);
      const view = rest.length ? declaredRoute(scopeTail) || legacyViewRoute(rest) : { view: 'project' };
      if (view) route = { ...view, project: parts[1], scopeTail };
      else scoped = { ...unknown, project: parts[1], scopeTail };
    }
    route ||= legacy || scoped || (!parts.length ? { view: 'inbox' } : unknown);
  }
  if (route?.view === 'issue' && modelIndex().typed && params.has('scope')) {
    route.project = scopeParam(params, 'scope');
    params.delete('scope');
  }
  if (route?.view === 'milestone' && params.has('rollupView')) route.rollupView = params.get('rollupView');
  if (route?.view === 'v' && params.has('layoutFor')) {
    const nav = navById(params.get('layoutFor'));
    const key = viewKeyOf(route.viewId);
    if (nav?.alternates.length && (key === nav.key || nav.alternates.includes(key))) route.layoutFor = nav.id;
  }
  return { ...(route || unknown), address, prefs: routePreferences(params) };
}
function rememberLayout(route) {
  if (!route.layoutFor || (route.project && !route.scopeId)) return;
  const key = viewKeyOf(route.viewId);
  savePrefs((saved) => ({ alt: { ...saved.alt, [route.layoutFor]: key } }));
}
function normalizeRoute(route) {
  if (route.project != null) {
    // A scoped view bookmark can name an empty or unlisted scope by exact ID,
    // whether the view is addressed by a declared alias or by its view key.
    const exact = route.view === 'project' && modelIndex().byId.get(route.project);
    const allowExact = !!declaredViewId(route) || (exact && pageIdFor(exact, S.compiled));
    route.scopeId = resolveScope(route.project, allowExact)?.['@id'] || null;
  }
  if (route.id) route.id = rawIssueId(route.id) || route.id;
  if (S.peek) S.peek = rawIssueId(S.peek);
  // A readable peekScope token names its scope; internal state keeps the @id.
  const legacyPeekScope = S.peekScope?.startsWith('plug://legacy/project/');
  if (S.peekScope && modelIndex().typed && !legacyPeekScope && !scopes().ids.has(S.peekScope)) {
    const scope = resolveScope(S.peekScope);
    if (scope) S.peekScope = scope['@id'];
  }
  return route;
}
function resolvePublishedRoute() {
  const prior = S.route;
  let next = normalizeRoute(parseRoute());
  const typed = modelIndex().typed;
  const bookmark = history.state?.plugScopeBookmark;
  if (!typed && bookmark?.path === hashParts()[0]) {
    S.route = restoreScopeBookmark(next) || next;
    return;
  }
  let scopeId = next.scopeId;
  if (prior.scopeId && prior.address === next.address &&
      (next.project != null || next.view === 'unknown') &&
      (next.view !== 'issue' || prior.project === next.project)) {
    // A new graph may rename or reassign an alias. Keep the selected immutable
    // identity, following a legacy ID only when the staged inventory maps it.
    const mapped = typed && scopes().legacyAliases.get(prior.scopeId);
    scopeId = mapped?.length === 1 ? mapped[0]['@id'] : prior.scopeId;
  }
  if (scopeId && (scopeId !== next.scopeId || (typed && needsScopeRewrite(next, scopeId)))) {
    next = replaceScopeRoute(next, scopeId, typed ? prior.scopeId : null);
  }
  readableRecordPath(next);
  S.route = next;
}
// A typed record page opened by its full URI keeps its query and shows the
// record's own ID in the address.
function readableRecordPath(route) {
  if (!modelIndex().typed || route.view !== 'issue' || !route.id || !recordNode(route.id)) return;
  const [path, query] = hashParts();
  const readablePath = `/i/${encodeURIComponent(recordAddress(route.id))}`;
  if (path !== readablePath) replaceRoute(`#${readablePath}${query}`);
}
function needsScopeRewrite(route, scopeId) {
  const want = route.view === 'milestone' ? milestoneScopeToken(scopeId) : scopeAddress(scopeId);
  return route.project !== want || (route.scopePath && route.scopePath !== route.address);
}
function replaceScopeRoute(route, scopeId, priorScope = null) {
  const scope = encodeURIComponent(scopeAddress(scopeId));
  const [oldPath, query] = hashParts();
  if (route.view === 'issue') {
    const params = new URLSearchParams(query);
    params.set('scope', scopeAddress(scopeId));
    replaceRoute(hashWithQuery(oldPath, params));
    return normalizeRoute(parseRoute());
  }
  const tail = route.scopeTail ? `/${route.scopeTail}` : '';
  const custom = navigation().dynamicPaths.get(route.scopePath);
  const path = route.view === 'milestone' ? `/m/${encodeURIComponent(milestoneScopeToken(scopeId))}/${encodeURIComponent(route.key)}`
    : custom?.node['@id'] === scopeId ? `/${custom.route}` : `/p/${scope}${tail}`;
  let href = `#${path}${query}`;
  let state = history.state;
  if (modelIndex().typed && path !== oldPath) {
    const c = scopes();
    const aliases = legacyNames(c.index.byId.get(scopeId)).map(legacyScopeTokens);
    const legacyIds = new Set(aliases.filter(tokens => tokens.includes(route.project)).map(tokens => tokens[2]));
    const legacy = aliases.some(tokens => tokens[2] === priorScope) ? priorScope
      : legacyIds.size === 1 ? legacyIds.values().next().value : null;
    const incarnation = incarnationOf(S.snap);
    if (legacy && c.legacyAliases.get(legacy)?.length === 1) {
      if (S.peek && S.peekScope == null) {
        const record = recordNode(S.peek);
        if (!recordInScope(record, scopeId)) {
          // Pre-cutover Search and board links share the same ID-only form.
          // Prefer unique current membership when the board cannot admit it.
          const members = new Set(scopeMemberships(record, c.index).map(edge => edge.target).filter(id => c.ids.has(id)));
          if (members.size !== 1) return { ...route, scopeId, unresolvedLegacyPeek: S.peek };
          href = hashWithPeek(href, S.peek, members.values().next().value);
        }
      }
      if (incarnation) state = { ...state, plugScopeBookmark: { incarnation, legacy, path, oldPath } };
    }
  }
  replaceRoute(href, state);
  return normalizeRoute(parseRoute());
}
function restoreScopeBookmark(route) {
  // Keep the pre-cutover address on its own history entry. A rollback may
  // reuse it only if the same ledger actually publishes that legacy scope.
  const saved = history.state?.plugScopeBookmark;
  const [path, query] = hashParts();
  if (!saved || path !== saved.path || saved.incarnation !== incarnationOf(S.snap) || !scopes().ids.has(saved.legacy)) return null;
  const href = `#${saved.oldPath}${query}`;
  const original = normalizeRoute(parseRoute(href));
  if (original.scopeId !== saved.legacy) return replaceScopeRoute(route, saved.legacy);
  replaceRoute(href);
  return original;
}
function hashWithPeek(hash, peek, scope = null) {
  const [path, query] = hashParts(hash);
  const params = new URLSearchParams(query);
  params.delete('peek');
  params.delete('peekScope');
  const next = new URLSearchParams();
  // Typed Peek addresses use the record's own ID and the scope's local ID.
  if (peek) next.set('peek', recordAddress(peek));
  if (peek && scope != null) next.set('peekScope', scopeAddress(scope));
  return hashWithQuery(path, new URLSearchParams([...next, ...params]));
}
function routeHash(peek, scope) {
  // Peek changes the address without rebuilding the underlying list. Keep the
  // already-rendered layout links in sync so native link navigation is exact.
  for (const link of document.querySelectorAll('#view a[data-layout-link]')) {
    link.setAttribute('href', hashWithPeek(link.getAttribute('href'), peek, scope));
  }
  return hashWithPeek(location.hash, peek, scope);
}

// IDs drive navigation; only unambiguous display aliases map to graph nodes.
let recordAliasCache;
function recordAlias(node) {
  const value = node?.['pl:recordId'] ?? fieldValue(node, 'pl:fields.id') ?? node?.['pl:id'];
  return value == null || value === '' ? null : String(value);
}
function recordAliases() {
  const index = modelIndex();
  if (recordAliasCache?.index === index) return recordAliasCache.aliases;
  const aliases = new Map();
  for (const node of index.byId.values()) {
    const alias = recordAlias(node);
    if (!alias) continue;
    const tokens = index.typed && !scopeKey(node) ? new Set([alias, legacyRecordId(alias)]) : [alias];
    for (const token of tokens) aliases.set(token, aliases.has(token) ? null : node);
  }
  recordAliasCache = { index, aliases };
  return aliases;
}
function recordNode(id) {
  return modelIndex().byId.get(id) || recordAliases().get(id) || null;
}
function recordSlugToken(node, slugs) {
  const slug = String(fieldValue(node, 'pl:slug') ?? '');
  if (slugs.get(slug)?.length === 1) {
    const owner = modelIndex().byId.get(slug) ?? recordAliases().get(slug);
    if (owner === undefined || owner === node) return slug;
  }
  return node['@id'];
}
function rawIssueId(ref) {
  if (!ref) return ref;
  const node = recordNode(ref);
  return node ? node['@id'] : recordAliases().has(ref) ? null : ref;
}
function recordInScope(node, id) {
  return admittedRecordScopes(node, modelIndex()).has(id);
}
const recordViewScope = () => S.route.scopeId ?? (S.route.view === 'milestone' ? S.rollupDetail?.scopeNode : null);
function selectedRecordScope(node) {
  const id = node?.['@id'];
  if (!id) return null;
  if (S.route.view === 'issue') return id === S.route.id && S.route.project != null ? S.route.scopeId ?? '' : null;
  return id === S.peek ? S.peekScope : null;
}
function snapshotRecordFor(ref, node = recordNode(ref), selected = selectedRecordScope(node)) {
  const raw = node ? recordAlias(node) : ref;
  if (!raw || (node ? recordNode(raw) !== node : recordAliases().has(raw))) return null;
  if (scopeModeOf(S.snap) === 'typed') {
    if (!node) return null;
    const candidates = (S.X?.itemsById.get(raw) || []).map(item => ({ item, scope: typedAccessScope(node, item) })).filter(row => row.scope);
    const preferred = selected ?? recordViewScope();
    if (recordInScope(node, preferred)) return candidates.find(row => row.scope === preferred)?.item ?? null;
    if (selected != null) return null;
    const home = recordScopeId(node);
    return candidates.find(row => row.scope === home)?.item ?? candidates[0]?.item ?? null;
  }
  const item = S.X?.byId.get(raw);
  if (!item || S.snap?.items.some((it) => it.id === raw && it !== item)) return null;
  const scope = node && modelIndex().byId.get(recordScopeId(node));
  const keys = scope && [scope['@id'], fieldValue(scope, 'pl:name'), fieldValue(scope, 'pl:slug')].filter(Boolean);
  return keys?.length > 1 && item.project && !keys.includes(item.project) ? null : item;
}
function recordAccessScope(node, selected = selectedRecordScope(node), preferred = recordViewScope()) {
  if (!node) return null;
  const current = selected ?? preferred;
  if (recordInScope(node, current)) return current;
  if (selected != null) return null;
  const item = snapshotRecordFor(node['@id'], node, null);
  const admitted = admittedRecordScopes(node, modelIndex());
  return (item && typedAccessScope(node, item)) || admitted.values().next().value || null;
}
// The token an address uses for a typed record: its own ID when that alias
// names only this record, otherwise its @id.
function recordAddress(id) {
  if (!modelIndex().typed) return id;
  const node = recordNode(id);
  const alias = recordAlias(node);
  return alias && recordNode(alias) === node ? alias : node?.['@id'] ?? id;
}
function issueHref(id, preferred = recordViewScope()) {
  const typed = modelIndex().typed;
  const node = typed ? recordNode(id) : null;
  const path = `#/i/${encodeURIComponent(typed ? recordAddress(id) : id)}`;
  if (!typed) return path;
  const scope = recordAccessScope(node, null, preferred);
  return scope ? `${path}?${new URLSearchParams({ scope: scopeAddress(scope) })}` : path;
}
function scopeRecordLinks(surface, scope) {
  // Reference widgets and Markdown also produce native record links.
  if (!modelIndex().typed) return;
  for (const link of surface.querySelectorAll('a[data-open][href^="#/i/"]')) {
    if (scopeParam(new URLSearchParams(hashParts(link.getAttribute('href'))[1]), 'scope') != null) continue;
    link.setAttribute('href', issueHref(link.dataset.open, scope));
  }
}

function typedAccessScope(node, item) {
  if (!node) return null;
  const members = admittedRecordScopes(node, modelIndex());
  const home = recordScopeId(node);
  // Snapshot blocker and detail facts belong to the scope that was queried.
  const key = item.scopeKey ?? item.project;
  if (key) {
    const c = scopes(), matches = c.byKey.get(key);
    const id = c.ids.has(key) ? key : matches?.length === 1 ? matches[0]['@id'] : null;
    return members.has(id) ? id : null;
  }
  return members.has(home) ? home : members.size === 1 ? members.values().next().value : null;
}

// Rows and Peek use graph IDs. DOM lookups also recognize a unique legacy ID
// for the remaining snapshot surfaces.
function navIdsFor(id) {
  if (!id) return [];
  const node = recordNode(id);
  const alias = recordAlias(node);
  return [...new Set([id, node?.['@id'], alias && recordNode(alias) === node ? alias : null].filter(Boolean))];
}
function displayIdOf(id) {
  const node = recordNode(id);
  return node ? recordAlias(node) || facts(node).displayId : id;
}
function rememberInteraction(patch) {
  history.replaceState({ ...history.state, plugInteraction: { ...history.state?.plugInteraction, ...patch } }, '');
}
function setPeek(id, { push: pushHistory = false, opener = null, scope = null } = {}) {
  const previous = S.peek;
  const previousOpener = history.state?.plugInteraction?.opener;
  const active = document.activeElement;
  const returnFocus = previous && !id && (active === document.body || $('#peek').contains(active));
  const scroller = $('#scroller');
  const anchor = focusForKey(id ? opener : previousOpener);
  const width = scroller?.clientWidth;
  const offset = scroller?.contains(anchor) && inView(anchor) ? anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top : null;
  rememberViewScroll();
  // Legacy Peek URLs can acquire a scope hint when an old tab reloads.
  // Only typed records have distinct visits for the same id across scopes.
  const pushEntry = pushHistory && (id !== previous || (modelIndex().typed && scope !== S.peekScope));
  const visit = pushEntry ? nextViewVisit() : currentViewVisit();
  const entry = { visit, query: S.q, cursor: S.selKey, opener: opener || (id === previous ? previousOpener : null) };
  const state = { ...history.state, plugInteraction: entry };
  if (pushEntry) history.pushState(state, '', routeHash(id, scope));
  else history.replaceState(state, '', routeHash(id, scope));
  renderedVisit = visit;
  S.peek = id;
  S.peekScope = scope;
  lastHref = location.href;
  renderPeek();
  if (offset != null && scroller.clientWidth !== width) {
    // Keep a visible opener anchored as the dock changes width. Dismissal
    // keeps the mounted scroller and its lanes, not an earlier visit's offsets.
    scroller.scrollTop += anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
  }
  const ids = navIdsFor(id);
  for (const el of document.querySelectorAll('#view [data-nav][data-open]')) el.classList.toggle('sel', ids.includes(el.dataset.nav));
  if (returnFocus) restoreRouteFocus(previousOpener, previous);
}

// ---------------------------------------------------------------- compiled view bridge
// The JSON-LD compiler owns filtering, ordering, grouping and rollups. This
// adapter only maps its data-only rows onto the existing row/group semantics
// so the presentation can be replaced independently of the domain logic.
const MODEL_VIEW_IDS = Object.freeze({
  inbox: 'needs-you', changes: 'changes', active: 'in-progress',
  blocked: 'blocked-bottleneck', milestones: 'milestones', ready: 'ready',
  issues: 'all-issues',
});
function compiledViewForRoute() {
  const id = routeViewId();
  if (!id) return null;
  if (S.route.project) return S.scopeNode ? S.scoped?.viewModels[0] || null : null;
  return viewByRef(S.compiled?.views, id);
}
// ---------------------------------------------------------------- presentation context
// Everything the render layer needs from the app shell, in one plain object.
// The render modules never touch S directly.
// undefined (not null) so the first call builds an empty index even before a graph arrives.
let renderIndexFor, renderIndex = null;
function modelIndex() {
  if (renderIndexFor !== S.domainGraph) { renderIndex = graphIndex(S.domainGraph || {}); renderIndexFor = S.domainGraph; }
  return renderIndex;
}
function referencedViewRoute(parts) {
  if (!parts?.length) return null;
  const fixed = fixedRoute(parts);
  return declaredRoute(pathKey(parts)) || legacyViewRoute(parts) || (fixed?.view === 'v' && !fixed.project ? fixed : null);
}
// Clearing a scope keeps the actual layout. A scoped-only panel instead
// follows its declared Open destination, then falls back to a workspace view.
function clearScopeHref() {
  if (!S.scopeNode || !S.compiled) return null;
  const { views, viewModels, manifest } = S.compiled;
  const active = compiledViewForRoute();
  const opens = refId(active?.opens);
  const opening = opens && referencedViewRoute(routeParts(opens));
  const activeNav = navForRoute();
  const openingNav = opening && navForRoute(opening);
  const workspaceView = (ref) => viewByRef(views, ref);
  const target = workspaceView(active?.['@id']) || workspaceView(opening && routeViewId(opening)) ||
    workspaceView(opens) || workspaceView(openingNav?.viewRef) || workspaceView(activeNav?.viewRef) ||
    workspaceView(manifest.workspace?.defaultView) || viewModels.find((v) => !v.configErrors.length) || viewModels[0];
  if (!target) return null;
  // A readable alias is suitable only if it resolves to this layout now.
  const nav = [activeNav, openingNav, ...navTable()].find((item) => {
    const route = item && referencedViewRoute(routeParts(item.route));
    return route && workspaceView(routeViewId(route)) === target;
  });
  // URL overrides belong to this visit, not the saved defaults. Carry them
  // across the scope boundary without taking along Peek or route metadata.
  const params = new URLSearchParams(Object.values(S.route.prefs || {}).map(({ key, value }) => [key, String(value)]));
  return hashWithQuery(`/${nav?.route || viewPath(target.id)}`, params);
}
// A child can be scoped-only and absent from compileWorkspace(). Its own
// compiled ID is still a valid destination when no explicit route is given.
function scopedViewHref(view, page) {
  const scope = page?.node;
  if (!isScopeNode(scope) || !view.id) return null;
  const opens = refId(view.opens);
  const parts = opens && routeParts(opens);
  const destination = referencedViewRoute(parts);
  const id = destination ? viewKeyOf(declaredViewId(destination)) : opens ? viewKeyOf(opens) : view.id;
  const readable = destination ? pathKey(parts) : opens ? viewRoutePath(id) : viewPath(id);
  // A tile follows the reader's saved layout (the sidebar alias) when every
  // alternate shows the same records (Blocked by bottleneck or by issue). If
  // an alternate filters records, the tile names its exact view, so its count
  // and its destination agree.
  const nav = navigation().declared.get(readable);
  // Compare which records each layout shows, not how many: two filters that
  // each match one different record are different views.
  const membersOf = (key) => { const v = S.compiled?.views?.[key]; if (!v) return null; const ids = new Set(); const add = (rows) => { for (const r of rows || []) if (r?.id) ids.add(r.id); }; add(v.rows); for (const g of v.groups || []) add(g.rows); for (const s of v.sections || []) add(s.rows); return ids; };
  const sameSet = (a, b) => !!a && !!b && a.size === b.size && [...a].every((id) => b.has(id));
  const primary = nav ? membersOf(nav.key) : null;
  const sameRecords = !nav?.alternates.length || nav.alternates.every((key) => sameSet(membersOf(key), primary));
  const route = sameRecords ? readable : viewPath(id);
  const query = new URLSearchParams(Object.entries(view.opensPrefs || {}).map(([key, value]) => [key, String(value)]));
  return `${scopedRouteHref(scope, route, id)}${query.size ? `?${query}` : ''}`;
}
const supportsFilter = (view) => (view?.groupOptions || []).length > 0 && ['list', 'grouped', 'board'].includes(String(view?.layout || 'list').replace(/^ui:/, '').toLowerCase());
function configurationNotices() {
  if (!S.configErrors.length) return S.configErrors;
  const pages = new Set((S.compiled?.manifest.nodePages || []).map((page) => viewKeyOf(page.id)));
  const pl = graphTerms(S.domainGraph, 'pl');
  const hasTypes = (doc) => [].concat(pl(doc, 'nodeTypes') ?? pl(doc, 'types') ?? []).length > 0;
  let hasSchema;
  return S.configErrors.filter((e) => {
    if (!e.view || e.code === 'invalid_relation_panel') return true;
    if (!pages.has(e.view)) return false;
    // A sparse legacy graph can lack all evidence for an optional field. Keep
    // those warnings local; a published schema makes page errors actionable.
    return e.code !== 'unknown_field' || (hasSchema ??= hasTypes(S.domainGraph?.ontology) ||
      [...modelIndex().byType].some(([type, nodes]) => typeKey(type) === 'nodetype' || (typeKey(type) === 'ontology' && nodes.some(hasTypes))));
  });
}
function renderCtx(accessScope = null) {
  const workspaceIndex = modelIndex();
  const index = accessScope ? scopeIndex(S.domainGraph, workspaceIndex, accessScope) : workspaceIndex;
  let unread;
  return {
    index, domain: S.domainGraph, ui: S.uiGraph, me: S.compiled?.manifest?.params?.me ?? S.me, prefs: S.compiled?.manifest?.params, peek: recordNode(S.peek)?.['@id'], flash: new Set([...S.flash].map((id) => recordNode(id)?.['@id']).filter(Boolean)),
    scoped: !!accessScope || !!S.scopeNode, scopeId: accessScope ?? S.scopeNode?.['@id'] ?? null,
    isScope: isScopeNode, scopeHref, issueHref, memberNoun,
    isExpanded: (k) => !!S.expanded[k],
    query: (view) => (supportsFilter(view) ? S.q.trim().toLowerCase() : ''),
    configErrors: configurationNotices(),
    nextKey: () => navSeq++,
    projColor: (id) => scopeColor(index.byId.get(id), id),
    resolveRef: (raw) => !!recordNode(raw),
    byDisplayId: recordNode,
    unread: (nodeId) => (unread ??= unreadIds()).has(nodeId),
    unreadCount,
    eventUnread: (e, view) => feedRowEvents(view, e.id).some(isUnread),
    eventKey: (e, view) => JSON.stringify([feedKey(view), e.id]),
    topbar, banner: freshnessBanner, empty: emptyHTML,
    group: (key, title, rows, opts) => groupHTML(key, title, rows, { limit: PAGE, ...opts }),
    crumb: (label) => scopeCrumb(label, clearScopeHref()),
    controls: viewControls,
    viewHref: scopedViewHref,
    rollupHref,
    pageActions: (page) => {
      const collection = isScopeNode(page?.node) && scopeCollectionLink(page.node);
      return collection ? `<a class="btn overview-action" href="${esc(collection.href)}">${esc(collection.label)}</a>` : '';
    },
    rollupSelected: (r) => S.route.view === 'milestone' && S.rollupDetail?.rollup && rollupKeyOf(S.rollupDetail.rollup) === rollupKeyOf(r),
  };
}
// The model owns visibility and resolves parameters; it currently returns the
// tallies but not their preference bindings. Read just that display metadata
// from the matching UI declaration (not the predicates or excluded rows).
function visibilityControls(view) {
  if (!view.hidden || !S.uiGraph) return '';
  const uiTerm = graphTerms(S.uiGraph, 'ui');
  const declaration = graphIndex(S.uiGraph).byId.get(view['@id']);
  const labels = new Map();
  for (const rule of uiTerm(declaration, 'hideFilters') || []) {
    const name = uiTerm(rule, 'name');
    const pref = uiTerm(rule, 'unlessParameter');
    if (typeof pref !== 'string' || !pref || !own(view.hidden, name)) continue;
    if (!labels.has(pref)) labels.set(pref, new Set());
    labels.get(pref).add(uiTerm(rule, 'label') || humanTerm(name));
  }
  return [...labels].map(([pref, names]) => {
    const pressed = Boolean(view.params?.[pref]);
    return `<button class="btn${pressed ? '' : ' ghost'}" data-toggle-pref="${esc(pref)}" aria-pressed="${pressed}">${pressed ? icon('check') : ''}${esc([...names].join(' and '))}</button>`;
  }).join('');
}

function layoutNav(viewId, activeNav = navForRoute()) {
  if (!viewId) return null;
  return activeNav?.alternates.length ? activeNav : navTable().find((n) => n.alternates.includes(viewId));
}
// Sub-bar controls: alternate views, quick filtering, grouping and visibility.
function viewControls(view) {
  let h = '';
  const nav = layoutNav(view.id);
  if (nav) {
    const current = view.id;
    h += `<div class="seg">${[...new Set([nav.key, ...nav.alternates])].map((key) => {
      const model = S.compiled?.views?.[key];
      const label = model?.switchLabel || model?.title || key;
      const route = key === nav.key ? nav.route : viewRoutePath(key);
      const token = S.route.unresolvedLegacyPeek ? S.route.project : undefined;
      const href = S.scopeNode ? scopedRouteHref(S.scopeNode, route, key, token) : `#/${route}`;
      return `<a data-layout-link${key === current ? ' class="on" aria-current="page"' : ''} href="${esc(layoutHref(nav, href, hashParts()[1]))}">${esc(label)}</a>`;
    }).join('')}</div>`;
  }
  if (supportsFilter(view)) h += `<input class="filter-input" id="filter" placeholder="Filter by title, ID or label" value="${esc(S.q)}" aria-label="Filter this view" autocomplete="off">`;
  const opts = view.groupOptions || [];
  if (opts.length > 1) {
    const param = view.groupParameter || 'groupBy';
    const by = view.groupValue ?? view.params?.[param] ?? opts[0].value;
    h += `<label class="note" for="groupby">Group</label><select class="select" id="groupby" data-pref-select="${esc(param)}">${opts.map((o) => `<option value="${esc(o.value)}"${o.value === by ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  }
  return h + visibilityControls(view);
}

// Keep established letters, but take their destinations from the compiled nav.
function goShortcuts() {
  const routes = { n: 'inbox', i: 'inbox', c: 'changes', p: 'active', b: 'blocked', m: 'milestones', a: 'issues' };
  const nav = navTable().filter((n) => n.route && n.key && own(S.compiled?.views || {}, n.key));
  return Object.entries(routes).flatMap(([letter, route]) => {
    const item = nav.find((n) => n.route === route) || nav.find((n) => n.key === MODEL_VIEW_IDS[route]);
    return item ? [[letter, { ...item, href: navHref(item) }]] : [];
  });
}
let editionExplorer;
function editionPage() {
  const plug = plugStatus();
  const view = compiledViewForRoute();
  if (plug.serverVersion !== '0.1.0+edition-G.profile-G' || !plug.incarnation ||
      typeKey(view?.layout) !== 'ontology' || view.configErrors?.length) return null;
  const query = new URLSearchParams(hashParts(location.hash)[1]);
  const scoped = scopeKey(S.scopeNode);
  const slash = scoped?.indexOf('/') ?? -1;
  const scope = query.has('scopeType') || query.has('scopeId')
    ? { type: query.get('scopeType') || '', id: query.get('scopeId') || '' }
    : slash >= 0 ? { type: scoped.slice(0, slash), id: scoped.slice(slash + 1) } : null;
  const identity = JSON.stringify([plug.bootId, plug.incarnation, plug.contractGeneration]);
  if (editionExplorer?.identity !== identity) {
    editionExplorer?.dispose();
    editionExplorer = createCatalogExplorer(getJSON, plug, next => {
      const dest = clearScopeHref()?.split('?')[0] || viewHashPath();
      location.hash = dest + (next ? '?' + new URLSearchParams({ scopeType: next.type, scopeId: next.id }) : '');
    });
    editionExplorer.identity = identity;
  }
  return { html: topbar(`<span class="ttl">${esc(view.title || 'Ontology')}</span>`) + updateBanner() +
      '<div class="scroller" id="scroller"><div data-schema-host></div></div>',
    mount() {
      document.querySelector('[data-schema-host]').replaceWith(editionExplorer.element);
      editionExplorer.show(scope, plug.revision);
    } };
}
function renderCompiledView(view) {
  if (!view) return null;
  return renderView(view, renderCtx());
}
function renderProjectPage() {
  const page = [...(S.scoped?.nodePageModels || []), ...Object.values(S.scoped?.nodePages || {})].find((p) => p && p.node);
  if (!page) return null;
  return renderNodePage(page, renderCtx());
}
// The page for the current route, or null while the model is not compiled.
function compiledPage(titles) {
  if (!ready() || !modelReady()) return null;
  const r = S.route;
  if (r.view === 'milestone') return renderRollupDetail(S.rollupDetail, renderCtx());
  // Route text is data: it is escaped before it reaches markup.
  if (r.view === 'unknown') return { html: notFoundHTML('Not found', `No view is declared at /${esc(r.path)}.`) };
  if (r.project && !S.scopeNode) return { html: notFoundHTML('Not found', `The scope “${esc(r.project)}” is unavailable or ambiguous. Open a scope from the sidebar.`) };
  if (r.view === 'project') return renderProjectPage() || { html: notFoundHTML(titles.project, 'No page is declared for this kind of node in the UI graph.') };
  const view = compiledViewForRoute();
  if (view) return renderCompiledView(view);
  return { html: notFoundHTML('Not found', 'This view is not declared in the UI graph.') };
}

const viewHashPath = () => location.hash.split('?')[0];
let renderedPath = null, renderedScrollView = null, renderedVisit = null, visitSequence = 0;
const nextViewVisit = () => `${performance.timeOrigin}:${++visitSequence}`;
function currentViewVisit() {
  const visit = history.state?.plugInteraction?.visit;
  if (visit != null) return visit;
  const key = nextViewVisit();
  rememberInteraction({ visit: key });
  return key;
}
const scrollMemo = new Map();
// Layout switches share a nav item and scope. Each visit still keeps its
// docked Peek geometry and independent board lane offsets.
const scrollKey = (view, scroller, visit = null) => JSON.stringify(['view', view, scroller.dataset.boardKey ?? null, !!$('#peek.open'), visit]);
function rememberViewScroll() {
  const scroller = $('#scroller');
  if (!scroller || renderedScrollView == null) return;
  const lanes = new Map([...scroller.querySelectorAll('[data-lane-key]')].map((lane) => [lane.dataset.laneKey, lane.scrollTop]));
  const offsets = { top: scroller.scrollTop, left: scroller.scrollLeft, lanes };
  scrollMemo.set(scrollKey(renderedScrollView, scroller), offsets);
  scrollMemo.set(scrollKey(renderedScrollView, scroller, renderedVisit), offsets);
}
function restoreViewScroll() {
  const scroller = $('#scroller');
  const saved = scroller && (scrollMemo.get(scrollKey(renderedScrollView, scroller, renderedVisit)) ?? scrollMemo.get(scrollKey(renderedScrollView, scroller)));
  if (!saved) return false;
  scroller.scrollTop = saved.top;
  scroller.scrollLeft = saved.left;
  for (const lane of scroller.querySelectorAll('[data-lane-key]')) lane.scrollTop = saved.lanes.get(lane.dataset.laneKey) ?? 0;
  return true;
}
function render({ preserveFocus = true } = {}) {
  if (!S.snap) return;
  navSeq = 0;
  const view = VIEWS[S.route.view] || VIEWS.inbox;
  const path = viewHashPath();
  rememberViewScroll();
  const active = document.activeElement;
  const activeKey = preserveFocus && path === renderedPath ? focusKey(active) : null;
  const caret = activeKey && (active.id === 'filter' || active.id === 'comment-body') ? [active.selectionStart, active.selectionEnd, active.selectionDirection] : null;
  const nav = navForRoute();
  const titles = { project: S.scopeNode ? titleOf(S.scopeNode) : S.route.project, milestone: S.rollupDetail?.rollup?.title || 'Milestone', issue: S.route.id ? displayIdOf(S.route.id) : 'Issue', v: nav?.title, unknown: 'Not found' };
  const title = titles[S.route.view] || nav?.title || 'Plug';
  // A compatibility record can render from its snapshot alone. An unresolved
  // record or compiled view needs the model before it can report a miss.
  const schemaPage = editionPage();
  if (!schemaPage && editionExplorer) { editionExplorer.dispose(); editionExplorer = null; }
  const out = schemaPage || (modelFailure() && !snapshotDetailReady() ? { html: modelErrorHTML(title) }
    : !ready() ? { html: notReadyHTML(title) }
      : S.route.view === 'issue' ? view()
        : compiledPage(titles) || { html: topbar(`<span class="ttl">${esc(title)}</span>`) + freshnessBanner() + `<div class="scroller" id="scroller"><div class="loading-rows">${'<div class="skeleton"></div>'.repeat(6)}</div></div>` });
  const surface = $('#view');
  surface.innerHTML = out.html;
  schemaPage?.mount();
  const pinNotice = migrationPinBanner();
  if (pinNotice) surface.querySelector(':scope > .topbar')?.insertAdjacentHTML('afterend', pinNotice);
  if (modelIndex().typed) {
    const scope = S.route.view === 'issue' ? recordAccessScope(recordNode(S.route.id)) : recordViewScope();
    scopeRecordLinks(surface, scope);
  }
  renderedPath = path;
  const layout = layoutNav(compiledViewForRoute()?.id, nav);
  renderedScrollView = layout ? [layout.id, S.route.scopeId] : path;
  renderedVisit = currentViewVisit();
  restoreSelection();
  renderSidebar();
  if (ready()) renderPeek();
  else { rememberPeekScroll($('#peek')); $('#peek').classList.remove('open'); }
  // Apply saved offsets after Peek has taken its width, before restoring focus.
  restoreViewScroll();
  const restored = activeKey && editionExplorer?.element.contains(active) ? active : focusForKey(activeKey);
  if (canFocus(restored)) {
    restored.focus({ preventScroll: true });
    if (caret) restored.setSelectionRange(...caret);
  }
  out.after?.();
  document.title = `${title} · Plug`;
  S.flash.clear();
}

let lastHref = '';
function restoreInteraction() {
  const entry = history.state?.plugInteraction;
  S.q = entry?.query ?? '';
  S.selKey = entry?.cursor ?? null;
  return entry;
}
function onLocation({ selectLayout = false } = {}) {
  if (location.href === lastHref && !selectLayout) return;
  lastHref = location.href;
  let r = normalizeRoute(parseRoute());
  if (modelIndex().typed && r.scopeId && needsScopeRewrite(r, r.scopeId)) r = replaceScopeRoute(r, r.scopeId);
  else if (!modelIndex().typed && S.domainGraph) r = restoreScopeBookmark(r) || r;
  readableRecordPath(r);
  const changed = JSON.stringify(r) !== JSON.stringify(S.route);
  S.route = r;
  if (selectLayout) rememberLayout(r);
  const entry = restoreInteraction();
  if (changed) { document.body.classList.remove('nav-open'); syncScrim(); }
  if (changed || selectLayout) compileModel();
  render({ preserveFocus: false });
  if (S.peek || S.selKey) restoreRouteFocus(entry?.opener, S.peek);
}
window.addEventListener('hashchange', onLocation);
window.addEventListener('popstate', onLocation);

// ---------------------------------------------------------------- data loading
// One loop reads the snapshot and then the graph of the same publication.
// Only a matched pair advances the ETag. A lone startup snapshot can still
// supply compatibility record details, not a compiled board.
let fetching = null, refetch = false, snapshotController, observedPublication;

function observePublication(next, currentRequest) {
  const prev = observedPublication;
  const boot = bootOf(next), sameBoot = boot === bootOf(prev);
  if (retiredBoots.has(boot)) return false;
  if (sameBoot && prev) {
    const generation = generationOf(next) ?? -1, previousGeneration = generationOf(prev) ?? -1;
    if (generation < previousGeneration || (generation === previousGeneration && next.version < prev.version)) return false;
    if (generation === previousGeneration && next.version === prev.version &&
        ['legacy', 'typed'].includes(scopeModeOf(prev)) && scopeModeOf(next) !== scopeModeOf(prev)) return false;
  }
  observedPublication = next;
  if (!prev || sameContract(prev, next)) return true;
  if (!sameBoot) retiredBoots.add(bootOf(prev));
  const hasGeneration = generationOf(prev) != null || generationOf(next) != null;
  if (!hasGeneration && !scopeModeOf(prev) && !scopeModeOf(next)) return true;
  if (snapshotController !== currentRequest) snapshotController?.abort(CONTRACT_CHANGED);
  uiController?.abort(CONTRACT_CHANGED);
  uiCandidate = null;
  loadUi();
  resetDetailRequests(true);
  clearTimeout(M.timer);
  Object.assign(M, { pending: null, timer: null, snapshotError: null, error: null, retry: 0 });
  Object.assign(S, { snap: null, X: null, status: null, etag: null, domainGraph: null, compiled: null, model: null,
    scoped: null, scopeNode: null, rollupDetail: null, configErrors: [], me: null, expanded: {}, selKey: null });
  S.chainOpen.clear(); S.prevRevs.clear(); S.flash.clear();
  scrollMemo.clear();
  renderedScrollView = null;
  closePalette({ restore: false });
  closeSheet({ restore: false });
  pal.items = [];
  $('#pal-list').replaceChildren();
  $('#peek').replaceChildren();
  $('#peek').classList.remove('open');
  delete $('#peek').dataset.id;
  $('#sidebar').replaceChildren();
  $('#view').innerHTML = notReadyHTML('Plug');
  return true;
}

function commitPair(snap, etag, graph) {
  const boot = bootOf(snap), previousBoot = bootOf(S.snap);
  const bootChanged = !!S.snap && boot !== previousBoot;
  const ledgerChanged = !!S.snap && incarnationOf(snap) !== incarnationOf(S.snap);
  if (ledgerChanged || bootChanged) resetDetailRequests(ledgerChanged);
  if (ledgerChanged) S.flash.clear();
  else for (const it of snap.items) { const prev = S.prevRevs.get(it.id); if (prev != null && prev !== it.revision) S.flash.add(it.id); }
  S.prevRevs = new Map(snap.items.map((it) => [it.id, it.revision]));
  // The matching stream observation can be newer than the snapshot's health.
  if (!samePublication(S.status, snap)) S.status = samePublication(M.pending, snap) ? M.pending.health : null;
  S.snap = snap; S.X = buildIndex(snap); S.domainGraph = graph;
  if (graph && scopeModeOf(snap) === 'typed') {
    // A new inventory or same-contract authorization refresh can revoke a
    // cohort while an already fetched record revision is unchanged.
    const permitted = key => {
      const [, , scope, raw] = JSON.parse(key);
      const node = recordNode(raw);
      return (S.X.itemsById.get(raw) || []).some(item => typedAccessScope(node, item) === scope);
    };
    for (const [key, request] of S.pending) if (!permitted(key)) {
      request.controller.abort();
      S.pending.delete(key);
    }
    for (const key of S.details.keys()) if (!permitted(key)) S.details.delete(key);
  }
  if (graph) {
    S.etag = etag;
    M.error = null; M.retry = 0;
    reconcileSavedProjections(snap);
    if (bootChanged) {
      retiredBoots.add(previousBoot);
      retiredBoots.delete(boot);
    }
    if (retiredBoots.has(bootOf(M.pending)) || !supersedes(M.pending, snap)) M.pending = null;
    if (M.pending) scheduleRetry();
  }
  publishModel();
}
function graphPlug(graph) {
  const source = graph['pl:source'], freshness = graph['pl:freshness'];
  return {
    bootId: freshness?.bootId ?? source?.bootId,
    incarnation: graph['pl:incarnation'], revision: graph['pl:revision'],
    scopeMode: source?.scopeMode ?? graph['pl:scopeMode'] ?? freshness?.scopeMode,
    contractGeneration: source?.contractGeneration ?? graph['pl:contractGeneration'] ?? freshness?.contractGeneration,
  };
}
function graphMismatch(snap, graph) {
  // Boot and version were required on the snapshot. Incarnation and revision
  // can be unknown during startup, but must agree when either half knows them.
  const plug = graphPlug(graph);
  const pairs = [
    ['boot', plug.bootId, bootOf(snap)], ['version', graph['pl:version'], snap.version],
    ['incarnation', plug.incarnation, incarnationOf(snap)], ['revision', plug.revision, revisionOf(snap)],
  ];
  if (plug.scopeMode != null || scopeModeOf(snap) === 'typed') pairs.push(['scope mode', plug.scopeMode, scopeModeOf(snap)]);
  if (plug.contractGeneration != null || scopeModeOf(snap) === 'typed') pairs.push(['generation', plug.contractGeneration, generationOf(snap)]);
  const off = pairs.filter(([, g, v]) => (g ?? null) !== v);
  return off.length ? `the graph doesn't match the snapshot (${off.map(([k, g, v]) => `${k} ${g ?? 'unknown'} vs ${v ?? 'unknown'}`).join(', ')})` : null;
}
function loadSnapshot() {
  if (fetching) { refetch = true; return fetching; }
  fetching = (async () => {
    let chase = 0;
    do {
      refetch = false;
      clearTimeout(M.timer); M.timer = null;
      const pendingAtRead = M.pending;
      const controller = snapshotController = new AbortController();
      let res;
      try {
        res = await getJSON('/api/snapshot', { controller, headers: S.etag ? { 'If-None-Match': S.etag } : {} });
        if (retiredRequest(controller)) continue;
        const snap = res.body;
        if (res.status !== 304 && (!bootOf(snap) || !Number.isSafeInteger(snap.version) || !validGeneration(snap) ||
            ![snap.items, snap.projects, snap.feed].every(Array.isArray))) {
          throw new Error('/api/snapshot did not return a publication');
        }
      } catch (e) {
        if (retiredRequest(controller)) continue;
        M.snapshotError = String(e?.message || e);
        S.connLost = true;
        scheduleRetry();
        if (S.snap) render(); else $('#view').innerHTML = notReadyHTML('Plug');
        continue;
      }
      const snap = res.body;
      if (res.status !== 304 && !observePublication(snap, controller)) { scheduleRetry(); continue; }
      const buildChanged = res.status !== 304 && noteAssetBuild(snap.plug?.assetBuild);
      const recovered = S.connLost || !!M.snapshotError;
      S.lastBeat = Date.now(); S.connLost = false; M.snapshotError = null;
      const etag = res.r.headers.get('ETag');
      // Typed presence can expire while the board still has the same version.
      const unchanged = res.status === 304 || (S.domainGraph && samePublication(snap, S.snap)
        && (scopeModeOf(snap) !== 'typed' || etag === S.etag));
      if (unchanged || (S.snap && bootOf(snap) === bootOf(S.snap) && snap.version < S.snap.version)) {
        // An unchanged snapshot disconfirms a hint seen before this request, not
        // a newer hint received while it was in flight. Keep matching stream health.
        const clearPending = unchanged && S.domainGraph && M.pending === pendingAtRead && (M.pending || M.error);
        if (clearPending) { M.pending = null; M.error = null; }
        if (M.pending || M.error || !S.domainGraph || pendingReadIntents.size) scheduleRetry(); else M.retry = 0;
        if (unchanged && S.domainGraph) retryReadIntents();
        if ((buildChanged || recovered || clearPending) && S.snap) render();
        continue;
      }
      const advanced = notePublication(snap);
      if (S.snap && (advanced || recovered || buildChanged)) render();
      let graph = null, error = null;
      try {
        const graphResponse = await getJSON('/api/graph', { controller });
        graph = artifactGraph(graphResponse.body);
        if (retiredRequest(controller)) continue;
        if (!Array.isArray(graph?.['@graph'])) throw new Error('/api/graph did not return a domain graph');
        error = graphMismatch(snap, graph);
        const pair = res.r.headers.get('Plug-Snapshot-ETag');
        if (!error && graphResponse.r.headers.get('Plug-Snapshot-ETag') !== pair) {
          error = 'the snapshot and graph changed between reads';
        }
        const graphStatus = { plug: graphPlug(graph), version: graph['pl:version'] };
        if (error && bootOf(graphStatus) === bootOf(snap) && Number.isSafeInteger(graphStatus.version) && validGeneration(graphStatus) &&
            generationOf(graphStatus) != null && generationOf(graphStatus) > (generationOf(snap) ?? -1)) {
          observePublication(graphStatus, controller);
          refetch = true;
          continue;
        }
        // The board or its presence can change between reads. Fetch both again.
        if (error && chase++ < 3) { refetch = true; continue; }
      } catch (e) {
        if (retiredRequest(controller)) continue;
        error = String(e?.message || e);
      }
      if (error) {
        M.error = error;
        scheduleRetry();
        if (S.domainGraph) render();
        else if (scopeModeOf(snap) !== 'typed') commitPair(snap, null, null);
        else $('#view').innerHTML = modelErrorHTML('Plug');
        continue;
      }
      const read = await preparePairReceipts(snap, graph, controller);
      if (retiredRequest(controller)) continue;
      if (read) useReceipts(read);
      commitPair(snap, etag, graph);
      syncSharedReceipts();
      retryReadIntents();
    } while (refetch);
  })().finally(() => { fetching = null; snapshotController = null; });
  return fetching;
}

let pollTimer = null;
function connect() {
  // Tabs that loaded assets from before this build can't react to status
  // fields they don't know; they pick this up only after one manual reload.
  const es = new EventSource('/api/stream');
  es.addEventListener('snapshot', () => loadSnapshot());
  // UI graph edits are pushed as either `ui` or `config` events by supported
  // backends. Unknown event names are harmless on EventSource.
  const reloadModel = () => { loadUi(); };
  es.addEventListener('ui', reloadModel);
  es.addEventListener('config', reloadModel);
  es.addEventListener('ui-graph', reloadModel);
  es.addEventListener('ui-error', reloadModel);
  es.addEventListener('status', (e) => {
    let d; try { d = JSON.parse(e.data); } catch { return; }
    if (noteAssetBuild(d?.plug?.assetBuild)) {
      if (S.snap) render();
      else if (M.error) $('#view').innerHTML = modelErrorHTML('Plug');
    }
    const boot = bootOf(d);
    if (!boot || !Number.isSafeInteger(d.version) || !validGeneration(d)) return;
    // A draining stream can still send frames after GET has switched boots.
    // Recheck the snapshot, but don't use a retired boot's health or version.
    if (!observePublication(d)) return;
    const before = plugStatus(), banner = freshnessBanner(), wasLost = S.connLost;
    S.lastBeat = Date.now(); S.connLost = false;
    const advanced = notePublication(d);
    if (samePublication(d, S.snap)) S.status = d;
    if (samePublication(d, M.pending)) M.pending.health = d;
    // A recovery heartbeat can also announce a new pair. Check it before
    // returning to normal status, and leave quiet retries to their own timers.
    if (advanced || ((!S.snap || M.pending || M.snapshotError || M.error) && (wasLost || M.timer === null))) loadSnapshot();
    const current = plugStatus();
    const problemChanged = !ready() && before.error !== current.error;
    if (S.snap && (wasLost || advanced || before.status !== current.status || problemChanged ||
        before.scopeMigrationPinNotice !== current.scopeMigrationPinNotice || banner !== freshnessBanner())) render();
    else if (S.snap && before.historyPending !== current.historyPending) renderSidebar();
    else tickFreshness();
  });
  es.onerror = () => { if (!pollTimer) pollTimer = setInterval(loadSnapshot, 15000); };
  es.onopen = () => { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } loadSnapshot(); };
}

// ---------------------------------------------------------------- keyboard selection
function navEls() { return [...document.querySelectorAll('#view [data-nav]')].filter((el) => el.offsetParent !== null); }
const navGroup = (el) => {
  const group = el.closest('[data-group], [data-lane-key]');
  return group?.dataset.group ?? group?.dataset.laneKey ?? null;
};
const navPeers = (rows, id, group) => rows.filter((el) => !el.dataset.eventKey && el.dataset.nav === id && navGroup(el) === group);
function rowKey(el) {
  if (el.dataset.eventKey) return ['event', el.dataset.eventKey];
  const id = el.dataset.nav, group = navGroup(el);
  return ['row', id, group, navPeers(navEls(), id, group).indexOf(el)];
}
function rowForKey(key) {
  if (!key) return null;
  const rows = navEls();
  if (key[0] === 'event') return rows.find((el) => el.dataset.eventKey === key[1]);
  const exact = navPeers(rows, key[1], key[2])[key[3]];
  if (exact) return exact;
  // A layout change can move the record to another group. Recover only a
  // unique canonical match, never another event or an ambiguous occurrence.
  const matches = rows.filter((el) => !el.dataset.eventKey && el.dataset.nav === key[1]);
  return matches.length === 1 ? matches[0] : null;
}
function inView(el, { fully = false } = {}) {
  const rect = el.getBoundingClientRect();
  const visible = (left, top, right, bottom) => fully
    ? rect.left >= left - .5 && rect.top >= top - .5 && rect.right <= right + .5 && rect.bottom <= bottom + .5
    : rect.right > left && rect.bottom > top && rect.left < right && rect.top < bottom;
  if (!rect.width || !rect.height || !visible(0, 0, innerWidth, innerHeight)) return false;
  return [el.closest('#scroller'), el.closest('[data-lane-key]')].filter(Boolean).every((scroller) => {
    const clip = scroller.getBoundingClientRect();
    const left = clip.left + scroller.clientLeft, top = clip.top + scroller.clientTop;
    return visible(left, top, left + scroller.clientWidth, top + scroller.clientHeight);
  });
}
function findNavRow(id, { inViewport = false } = {}) {
  const rows = navEls();
  for (const ref of navIdsFor(id)) {
    const match = rows.find((el) => el.dataset.open === ref && (!inViewport || inView(el)));
    if (match) return match;
  }
  return null;
}
function selectEl(el, { follow = true, reveal = true } = {}) {
  document.querySelectorAll('#view [data-nav].kbd').forEach((x) => x.classList.remove('kbd'));
  S.selKey = el ? rowKey(el) : null;
  rememberInteraction({ cursor: S.selKey });
  if (!el) return;
  el.classList.add('kbd');
  el.focus({ preventScroll: true });
  if (reveal) el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (follow && el.dataset.open && (S.peek || window.innerWidth > 1240)) openIssue(el.dataset.open, { opener: el, preview: true });
}
function selectedEl() { return rowForKey(S.selKey); }
function restoreSelection() {
  const el = selectedEl();
  if (!el) return;
  el.classList.add('kbd');
  if (S.selKey[0] !== 'row') return;
  const key = rowKey(el);
  if (key[2] === S.selKey[2] && key[3] === S.selKey[3]) return;
  S.selKey = key;
  rememberInteraction({ cursor: key });
}
function activate(el) {
  if (!el) return;
  if (el.matches('a[href]')) { location.hash = el.getAttribute('href'); return; }
  openIssue(el.dataset.open, { opener: el });
}

// Capture controls by their stable identity rather than by DOM position; a
// refresh may replace the row or control while a dialog or Peek is open.
const canFocus = (el) => !!(el?.isConnected && el.getClientRects().length && !el.closest('[inert]'));
const byAttribute = (root, attr, value) => {
  if (!root || !attr) return null;
  if (root.getAttribute(attr) === value) return root;
  return [...root.querySelectorAll(`[${attr}]`)].find((el) => el.getAttribute(attr) === value);
};
function focusKey(el) {
  const region = el?.closest('#view, #peek, #sidebar');
  if (!region) return null;
  const row = el.closest('#view [data-nav]');
  const attr = el === row ? null : ['id', 'data-toggle', 'data-expand', 'data-act', 'data-open', 'href'].find((a) => el.hasAttribute(a));
  const group = attr === 'data-expand' ? el.closest('[data-group]')?.dataset.group : null;
  return { region: region.id, row: row ? rowKey(row) : null, attr: attr || null, value: attr ? el.getAttribute(attr) : null, group: group ?? null };
}
function focusForKey(key) {
  if (!key) return null;
  const region = document.getElementById(key.region);
  const row = rowForKey(key.row);
  return byAttribute(key.row ? row : region, key.attr, key.value) || row || (key.group ? byAttribute(region, 'data-toggle', key.group) : null);
}
function restoreRouteFocus(opener, id) {
  const exact = focusForKey(opener) || (!opener ? selectedEl() : null);
  const isEvent = (opener?.row ?? S.selKey)?.[0] === 'event';
  // Recover the exact event or none, never another event for the same record.
  const el = canFocus(exact) && (isEvent || inView(exact)) ? exact : isEvent ? null : findNavRow(id, { inViewport: true });
  if (!canFocus(el)) return;
  const row = el.closest('#view [data-nav]');
  if (row) {
    $('#view [data-nav].kbd')?.classList.remove('kbd');
    S.selKey = rowKey(row);
    row.classList.add('kbd');
    rememberInteraction({ cursor: S.selKey });
  }
  el.focus({ preventScroll: true });
}
function redrawDisclosure(control, draw, { expanding = false, keepControl = false } = {}) {
  const key = focusKey(control);
  const lastRow = control.previousElementSibling;
  const lastKey = lastRow?.matches('[data-nav]') ? rowKey(lastRow) : null;
  draw();
  const anchor = rowForKey(lastKey);
  const next = anchor?.nextElementSibling;
  const firstNew = next?.matches('[data-nav]') ? next : null;
  // A keyboard activation keeps the toggle operable for the next keystroke.
  // Pointer expansion continues reading at the first revealed row instead.
  const toggle = focusForKey(key);
  const replacement = (keepControl && toggle) || (expanding && firstNew) || toggle || firstNew || anchor;
  if (!canFocus(replacement)) return;
  replacement.focus({ preventScroll: true });
  // Keyboard focus stays on the toggle for the next keystroke, but the page
  // keeps its reading position at the newly revealed rows.
  if (keepControl && replacement === toggle) return;
  const fully = replacement.matches('.card');
  if (!inView(replacement, { fully })) replacement.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// ---------------------------------------------------------------- palette
const pal = { open: false, items: [], idx: 0, opener: null };
const sheetOpen = () => $('#sheet').classList.contains('open');
function syncScrim() {
  const navOpen = document.body.classList.contains('nav-open');
  const modal = pal.open || sheetOpen();
  $('#scrim').classList.toggle('open', modal || navOpen);
  $('.app').inert = modal;
  $('#sidebar').inert = narrow.matches && (modal || !navOpen);
}
const narrow = matchMedia('(max-width: 820px)');
narrow.addEventListener('change', () => syncScrim());
function modalOpener() {
  const el = document.activeElement;
  return { el, key: focusKey(el), path: viewHashPath(), navOpen: document.body.classList.contains('nav-open') };
}
function restoreModalFocus(opener) {
  const samePage = opener?.path === viewHashPath();
  if (samePage && opener.navOpen && narrow.matches) document.body.classList.add('nav-open');
  syncScrim();
  const el = samePage ? (canFocus(opener.el) ? opener.el : focusForKey(opener.key)) : null;
  const fallback = $('#sidebar').inert ? $('#view [data-act="nav"]') : $('#sidebar [data-act="palette"]');
  (canFocus(el) ? el : fallback)?.focus({ preventScroll: true });
}
function openPalette() {
  if (pal.open) return;
  pal.opener = sheetOpen() ? sheetOpener : modalOpener();
  if (sheetOpen()) closeSheet({ restore: false });
  document.body.classList.remove('nav-open');
  pal.open = true; $('#palette').classList.add('open'); syncScrim();
  const inp = $('#pal-input'); inp.value = ''; inp.focus(); palSearch('');
}
function closePalette({ restore = true } = {}) {
  if (!pal.open) return;
  pal.open = false; $('#palette').classList.remove('open'); syncScrim();
  const opener = pal.opener; pal.opener = null;
  if (restore) restoreModalFocus(opener);
}
function palSearch(q) {
  q = q.trim().toLowerCase();
  const views = navTable().map((n) => [n.title || n.key, navHref(n), n.icon]);
  const index = S.domainGraph ? modelIndex() : null;
  const dyn = navigation().sections.filter((sec) => sec.dynamic);
  for (const sec of dyn) {
    const prefix = sec.title ? `${String(sec.title).replace(/s$/, '')}: ` : '';
    for (const entry of sec.entries) views.push([`${prefix}${entry.title}`, `#/${entry.route}`, entry.tpl?.icon || 'project']);
  }
  const v = views.filter(([l]) => !q || l.toLowerCase().includes(q)).map(([l, href, ic]) => ({ type: 'view', label: l, href, ic }));
  let issues = [];
  if (ready()) {
    // Searchable nodes: every work item in the domain graph (not scopes, edges or events).
    const scopeTypes = new Set(dyn.flatMap((sec) => (sec.sourceTypes || []).map((t) => String(t).toLowerCase())));
    const nodes = index ? index.nodes.filter((n) => { const types = [].concat(n['@type'] || []).map((t) => String(t).split(/[#:/]/).pop().toLowerCase()); return !types.some((t) => scopeTypes.has(t) || ['edge', 'change', 'workspace', 'ontology', 'nodetype', 'status', 'field', 'milestone'].includes(t)) && (n['pl:fields'] || titleOf(n)); }) : [];
    const items = nodes.length ? nodes.map((n) => { const f = facts(n); return { id: f.displayId, nodeId: n['@id'], title: f.title, open: f.cls !== 'done' && f.cls !== 'canceled', when: f.lastActivity, node: n, f }; })
      : (S.snap?.items || []).map((it) => ({ id: it.id, nodeId: it.id, title: it.title, open: isOpen(it), when: it.lastActivity, it }));
    const scored = [];
    for (const x of items) {
      const id = String(x.id).toLowerCase(), t = String(x.title).toLowerCase();
      let sc = 0;
      if (!q) sc = x.open ? 1 + (ts(x.when) || 0) / 1e13 : 0;
      else if (id === q) sc = 100; else if (id.startsWith(q)) sc = 60; else if (id.includes(q)) sc = 40;
      else if (t.startsWith(q)) sc = 35; else if (t.includes(' ' + q)) sc = 30; else if (t.includes(q)) sc = 20;
      else if (q.split(/\s+/).every((w) => t.includes(w))) sc = 12;
      if (sc > 0) { if (x.open) sc += 5; scored.push([sc, x]); }
    }
    issues = scored.sort((a, b) => b[0] - a[0]).slice(0, 40).map(([, x]) => ({ type: 'issue', x }));
  }
  pal.items = q ? [...issues, ...v] : [...v, ...issues.slice(0, 12)];
  pal.idx = 0;
  drawPalette(q);
}
function drawPalette(q) {
  const types = new Set(pal.items.filter((item) => item.type !== 'view').map(({ x }) => humanTerm(localName([].concat(x.node?.['@type'] || x.it?.type || [])[0]))));
  const type = types.size === 1 ? types.values().next().value : '';
  const recordHeading = type ? `${type} records` : 'Records';
  let html = '', i = 0, lastType = null;
  for (const x of pal.items) {
    if (x.type !== lastType) { html += `<div class="pal-sec">${x.type === 'view' ? 'Go to' : q ? esc(recordHeading) : 'Recently active'}</div>`; lastType = x.type; }
    html += x.type === 'view'
      ? `<div class="pal-item${i === pal.idx ? ' on' : ''}" data-pal="${i}" role="option" aria-selected="${i === pal.idx}">${icon(x.ic)}<span class="t">${esc(x.label)}</span></div>`
      : `<div class="pal-item${i === pal.idx ? ' on' : ''}" data-pal="${i}" role="option" aria-selected="${i === pal.idx}">${statusIcon(x.x.f || x.x.it)}<span class="rid">${esc(x.x.id)}</span><span class="t">${esc(x.x.title)}</span>${x.x.it ? projChip(x.x.it.project) : x.x.f?.scope ? scopeChip(x.x.f.scope, renderCtx(), { col: false }) : ''}</div>`;
    i++;
  }
  $('#pal-list').innerHTML = html || '<div class="empty" style="padding:28px">No matches</div>';
  $('#pal-list .pal-item.on')?.scrollIntoView({ block: 'nearest' });
}
function palChoose(i) {
  const x = pal.items[i]; if (!x) return;
  if (x.type === 'view') {
    closePalette({ restore: false });
    location.hash = x.href;
    return;
  }
  const row = findNavRow(x.x.nodeId, { inViewport: true });
  closePalette({ restore: false });
  // Reuse a visible row without moving the reading position. A matching
  // feed row is a focus target, not the event the user opened.
  openIssue(x.x.nodeId, { opener: row, eventRow: null, revealOpener: false });
  if (!row) $('#peek.open [data-act="close-peek"]')?.focus({ preventScroll: true });
}
$('#pal-input').addEventListener('input', (e) => palSearch(e.target.value));
$('#pal-list').addEventListener('click', (e) => { const el = e.target.closest('[data-pal]'); if (el) palChoose(+el.dataset.pal); });

function openIssue(id, { opener = null, preview = false, eventRow = opener, revealOpener = true } = {}) {
  if (!preview) {
    if (opener?.matches('#view [data-nav]')) selectEl(opener, { follow: false, reveal: revealOpener });
    if (eventRow?.dataset.unavailable) {
      markRead(eventsAtRow(eventRow));
      toast(eventRow.dataset.unavailable);
      return;
    }
    document.body.classList.remove('nav-open'); syncScrim();
  }
  const target = rawIssueId(id);
  if (!target) return;
  const typed = modelIndex().typed;
  const href = typed ? eventRow?.getAttribute?.('href') : null;
  const scopeToken = href?.startsWith('#/i/') ? scopeParam(new URLSearchParams(hashParts(href)[1]), 'scope') : null;
  // Peek navigation replaces the source panel; capture its exact event first.
  const feedRow = eventRow?.closest?.('[data-event-key]');
  const rowEvents = !preview && feedRow ? eventsAtRow(feedRow) : null;
  if (S.route.view === 'issue') {
    if (!preview) {
      if (rowEvents) markRead(rowEvents);
      const scope = typed ? recordAccessScope(recordNode(S.route.id)) : null;
      location.hash = scopeToken != null ? href : issueHref(target, scope);
    }
    return;
  }
  const linkScope = scopeToken == null ? null : resolveScope(scopeToken)?.['@id'] ?? '';
  const node = recordNode(target);
  const scope = typed ? linkScope ?? recordAccessScope(node, null) : recordScopeId(node);
  setPeek(target, { push: !preview, opener: focusKey(opener), scope });
  if (!preview) markRead(rowEvents ?? eventsForRecord(target));
  // When Peek overlays the view (narrow screens), an inline link that opened
  // it is now hidden underneath; move focus into Peek. List rows keep their
  // selection so j/k continue from them.
  const peek = $('#peek.open');
  if (!preview && peek && opener && !opener.matches?.('#view [data-nav]') && getComputedStyle(peek).position === 'absolute' && !peek.contains(document.activeElement)) {
    $('[data-act="close-peek"]', peek)?.focus({ preventScroll: true });
  }
}

// ---------------------------------------------------------------- sheet & toast
function openKeys() {
  const k = (keys, label) => `<span>${esc(label)}</span><span>${keys.map((x) => `<kbd>${x}</kbd>`).join('')}</span>`;
  // Keep the old, unadvertised g i alias.
  const destinations = goShortcuts().filter(([letter]) => letter !== 'i');
  openSheet(`<h3 id="sheet-title">Keyboard shortcuts</h3><div class="keys">${[
    k(['⌘', 'K'], 'Search records and views'), k(['/'], 'Search'), k(['j'], 'Next row'), k(['k'], 'Previous row'),
    k(['↵'], 'Open the selected record'), k(['o'], 'Open as a full page'), k(['esc'], 'Close the panel'), k(['c'], 'Copy the record ID'),
    ...destinations.map(([letter, item]) => k(['g', letter], item.title || viewByRef(S.compiled?.views, item.viewRef)?.title || item.key)),
    k(['?'], 'Show this list'),
  ].join('')}</div><p class="sheet-note">${esc(discoveryNote())} This console only reads from Plug.</p><div class="sheet-actions"><button class="btn" data-act="close-sheet">Close</button></div>`);
}
let sheetOpener = null;
function openSheet(html) {
  if (!sheetOpen()) sheetOpener = pal.open ? pal.opener : modalOpener();
  if (pal.open) closePalette({ restore: false });
  $('#sheet').innerHTML = html;
  $('#sheet').classList.add('open'); syncScrim();
  $('#sheet [data-act="close-sheet"]').focus();
}
function closeSheet({ restore = true } = {}) {
  if (!sheetOpen()) return;
  $('#sheet').classList.remove('open'); syncScrim();
  const opener = sheetOpener; sheetOpener = null;
  if (restore) restoreModalFocus(opener);
}
let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 1600); }
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast(`Copied ${text.length > 40 ? 'command' : text}`); }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Copied'); } catch { toast("Couldn't copy"); }
    ta.remove();
  }
}

// ---------------------------------------------------------------- events
function rerenderDetail() { if (S.route.view === 'issue') render(); else renderPeek(); }
// Typing in a list's filter re-renders only the rows and counts, so the input
// keeps focus, caret and undo history.
function refreshList() {
  navSeq = 0;
  const out = compiledPage({});
  if (!out) return render();
  const tpl = document.createElement('template'); tpl.innerHTML = out.html;
  for (const sel of ['#scroller', '#list-count', '#list-hidden']) {
    const a = document.querySelector(`#view ${sel}`), b = tpl.content.querySelector(sel);
    if (a && b) a.innerHTML = b.innerHTML;
  }
  scopeRecordLinks($('#view'), recordViewScope());
  restoreSelection();
}
function openConfigErrors() {
  const errs = configurationNotices();
  openSheet(`<h3 id="sheet-title">UI configuration problems</h3><p class="sheet-note">Views that are still valid keep working. Fix <code>ui/default.jsonld</code>; the console updates as soon as the file is saved.</p>${errs.length ? configErrorItems(errs) : '<p class="sheet-note">No problems right now.</p>'}<div class="sheet-actions"><button class="btn" data-act="close-sheet">Close</button></div>`);
}
function setPref(name, value) {
  savePrefs(() => ({ [name]: value }));
  // If the current address overrides this preference, reflect the explicit
  // choice there too. Leave every unrelated override alone.
  const pref = own(S.route.prefs || {}, name) && S.route.prefs[name];
  if (pref && pref.value !== value) {
    const [path, query] = hashParts();
    const params = new URLSearchParams(query);
    params.delete(pref.key);
    params.append(pref.key, String(value));
    S.route.prefs[name] = { ...pref, value };
    replaceRoute(hashWithQuery(path, params));
  }
  compileModel();
  render();
}

document.addEventListener('click', (e) => {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
  const t = e.target;
  const copyEl = t.closest('[data-copy]'); if (copyEl) { e.preventDefault(); copy(copyEl.dataset.copy); return; }
  const act = t.closest('[data-act]');
  if (act) {
    e.preventDefault();
    const a = act.dataset.act;
    if (a === 'palette') openPalette();
    else if (a === 'close-peek') setPeek(null);
    else if (a === 'read-all') markAllRead();
    else if (a === 'keys') openKeys();
    else if (a === 'close-sheet') closeSheet();
    else if (a === 'nav') { document.body.classList.add('nav-open'); syncScrim(); }
    else if (a === 'retry-detail') { const it = snapshotRecordFor(S.route.view === 'issue' ? S.route.id : S.peek); if (it) loadDetail(it, { force: true }).then(rerenderDetail); }
    else if (a === 'show-config-errors') openConfigErrors();
    else if (a === 'reload-console') location.reload();
    else if (a === 'retry-model') { M.retry = 0; if (!S.uiGraph || M.uiError) loadUi(); loadSnapshot(); }
    else if (a === 'theme') { S.theme = { system: 'dark', dark: 'light', light: 'system' }[S.theme] || 'system'; LS.set('theme', S.theme); applyTheme(); render(); toast(`Theme: ${S.theme}`); }
    return;
  }
  const chain = t.closest('[data-chain]'); if (chain) { const id = chain.dataset.chain; if (S.chainOpen.has(id)) S.chainOpen.delete(id); else S.chainOpen.add(id); rerenderDetail(); return; }
  const exp = t.closest('[data-expand]');
  if (exp) {
    const k = exp.dataset.expand;
    const expanding = S.expanded[k] = !S.expanded[k];
    redrawDisclosure(exp, /^(dep|kids|desc|imp):/.test(k) ? rerenderDetail : render, { expanding, keepControl: e.detail === 0 });
    return;
  }
  const layout = t.closest('a[data-layout-link]');
  if (layout && !e.altKey) {
    // This is a display choice within the current visit, not a new visit.
    // Modified clicks still follow the exact link without saving a preference.
    e.preventDefault();
    history.replaceState(history.state, '', layout.getAttribute('href'));
    onLocation({ selectLayout: true });
    return;
  }
  const edge = t.closest('[data-schema-edge]');
  if (edge) { inspectRelationship(edge); return; }
  const schemaType = t.closest('.onto [data-schema-type]');
  if (schemaType) { setPref('ontologyType', schemaType.dataset.schemaType); return; }
  const pref = t.closest('[data-pref]'); if (pref) { setPref(pref.dataset.pref, pref.dataset.val); return; }
  const tp = t.closest('[data-toggle-pref]'); if (tp) { setPref(tp.dataset.togglePref, tp.getAttribute('aria-pressed') !== 'true'); return; }
  const open = t.closest('[data-open], [data-unavailable]');
  if (open) { e.preventDefault(); openIssue(open.dataset.open, { opener: open }); return; }
  // A link inside a group heading (a project name) navigates; it does not collapse the group.
  if (t.closest('.group-head a[href]:not([href="#"])')) return;
  const tog = t.closest('[data-toggle]');
  if (tog) {
    const k = tog.dataset.toggle; const g = tog.closest('.group'); const closed = !g.classList.contains('closed');
    S.collapsed[k] = closed; LS.set('collapsed', S.collapsed);
    if (!closed && g.dataset.lazy) { redrawDisclosure(tog, render); return; }
    g.classList.toggle('closed', closed); tog.setAttribute('aria-expanded', String(!closed));
    if (closed && !selectedEl()) selectEl(null);
    return;
  }
  if (t.id === 'scrim') {
    if (pal.open) closePalette();
    else if (sheetOpen()) closeSheet();
    else { document.body.classList.remove('nav-open'); syncScrim(); }
  }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'filter') { S.q = e.target.value; rememberInteraction({ query: S.q }); refreshList(); }
});
document.addEventListener('change', (e) => { const sel = e.target.closest('[data-pref-select]'); if (sel) setPref(sel.dataset.prefSelect, sel.value); });

const INTERACTIVE = 'a[href], button, input, select, textarea, [role="button"], summary';
let gPending = 0;
document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return;
  if (pal.open) {
    if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
    else if (e.key === 'Tab') { e.preventDefault(); $('#pal-input').focus(); }
    else if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) { e.preventDefault(); pal.idx = Math.max(0, Math.min(pal.items.length - 1, pal.idx + 1)); drawPalette($('#pal-input').value); }
    else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) { e.preventDefault(); pal.idx = Math.max(0, pal.idx - 1); drawPalette($('#pal-input').value); }
    else if (e.key === 'Enter') { e.preventDefault(); palChoose(pal.idx); }
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
  if (sheetOpen()) {
    if (e.key === 'Escape') { e.preventDefault(); closeSheet(); }
    else if (e.key === 'Tab') { e.preventDefault(); $('#sheet [data-act="close-sheet"]').focus(); }
    else if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); openPalette(); }
    return;
  }
  const ae = document.activeElement;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(ae?.tagName) || ae?.isContentEditable;
  if (e.key === 'Escape') {
    if (typing) { ae.blur(); return; }
    if (document.body.classList.contains('nav-open')) { document.body.classList.remove('nav-open'); syncScrim(); return; }
    if (S.peek) { setPeek(null); return; }
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (gPending) {
    const fresh = Date.now() - gPending < 1200; gPending = 0;
    const dest = goShortcuts().find(([letter]) => letter === e.key)?.[1].href;
    if (fresh && dest) { e.preventDefault(); location.hash = dest; return; }
  }
  if (e.key === 'g') { gPending = Date.now(); return; }
  if (e.key === '/') { e.preventDefault(); openPalette(); return; }
  if (e.key === '?') { e.preventDefault(); openKeys(); return; }
  const onRow = ae?.matches?.('#view [data-nav]');
  const onControl = ae && ae !== document.body && !onRow && ae.matches?.(INTERACTIVE);
  if (['j', 'k', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
    if (onControl && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return;
    const els = navEls(); if (!els.length) return;
    e.preventDefault();
    const cur = onRow ? ae : selectedEl();
    let i = cur ? els.indexOf(cur) : -1;
    if (i < 0 && S.peek) { const ids = navIdsFor(S.peek); i = els.findIndex((x) => ids.includes(x.dataset.nav)); }
    i = (e.key === 'j' || e.key === 'ArrowDown') ? Math.min(els.length - 1, i + 1) : Math.max(0, i - 1);
    selectEl(els[i]);
    return;
  }
  if (e.key === ' ' && !e.shiftKey && ae?.matches('a[data-layout-link]')) {
    e.preventDefault();
    if (!e.repeat) ae.click();
    return;
  }
  if (e.key === 'Enter' || e.key === ' ') {
    if (onControl) return; // buttons, links and group headers act natively
    if (e.key === ' ' && !onRow) return; // Space scrolls unless a row has focus
    const el = onRow ? ae : selectedEl();
    if (!el) return;
    e.preventDefault(); activate(el); return;
  }
  if (e.key === 'o') {
    const el = onRow ? ae : selectedEl();
    const target = rawIssueId(S.peek || el?.dataset.open);
    const scope = S.peek ? recordAccessScope(recordNode(target)) : S.route.scopeId;
    const blockedPeek = modelIndex().typed && S.peek &&
      (S.peekScope == null ? S.route.unresolvedLegacyPeek === S.peek : !scope);
    if (target && !blockedPeek) {
      location.hash = issueHref(target, scope);
    }
    return;
  }
  // Copy the ID people use (ops-5fk), never the internal graph URI.
  if (e.key === 'c') { const id = S.peek || (S.route.view === 'issue' ? S.route.id : null) || selectedEl()?.dataset.nav; if (id && !id.startsWith('m:')) copy(displayIdOf(id)); }
});
// Group headers are focusable buttons: Enter/Space toggles them.
document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && document.activeElement?.matches?.('.group-head')) { e.preventDefault(); document.activeElement.click(); }
}, true);

// ---------------------------------------------------------------- boot
lastHref = location.href;
S.route = parseRoute();
restoreInteraction();
syncScrim();
$('#view').innerHTML = `<header class="topbar"><div class="crumbs"><span class="ttl">Plug</span></div></header><div style="padding:18px"><div class="skeleton" style="width:40%"></div><div class="skeleton" style="width:65%"></div><div class="skeleton" style="width:52%"></div></div>`;
loadUi();
loadSnapshot();
connect();
