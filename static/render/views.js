// Layout renderers for compiled view models. Each takes a view model and the
// render context supplied by app.js and returns { html, after? }. The compiler
// decides what is in a view; these functions decide how it reads.
import { statusIcon, priorityIcon, icon, PRIORITY_NAMES } from '../icons.js';
import { admittedRecordScopes, deriveLifecycle, graphIndex, scopeMemberships } from '../model/compiler.js';
import {
  esc, rel, relLong, absTime, absDate, isOverdue, plural, human, cap, localName, fmtN, ts, DAY,
  LIFECYCLE_LABEL, LIFECYCLE_CLASS, graphTerms, shortLegacyId, refId,
} from './kit.js';
import { facts, rowHTML, rowTitle, cardCells, scopeChip, renderCell, widgetName, hasValue, identityText, titleOf, isWorkflowStatus } from './widgets.js';
import { relationshipMap } from './ontology.js';
import { isNodeRefField } from './references.js';
const layoutOf = (view) => String(view?.layout || 'list').replace(/^ui:/, '').toLowerCase();

// ---------------------------------------------------------------- entry
export function renderView(view, ctx) {
  const layout = layoutOf(view);
  const title = view.title || human(view.id);
  const header = (opts = {}) => ctx.topbar(ctx.crumb(esc(title)), opts) + ctx.banner() + configNotice(ctx);
  if ((view.configErrors || []).length) return { html: header() + configErrorPanel(view.configErrors, title) };
  if (layout === 'feed') return renderFeed(view, ctx, header);
  if (layout === 'ontology') return renderOntology(view, ctx, header);
  if (layout === 'board') {
    const q = ctx.query?.(view) || '';
    const board = q ? filterBoard(view, ctx, q) : view;
    const boardHeader = (opts) => header({ ...opts, count: countTarget(board.countValue ?? board.count ?? distinctRows(rowsOf(board))) });
    // Keep the board's scroll shell: typing swaps #scroller's contents only.
    if (q && !board.groups.length) return { html: boardHeader() + subbar(board, ctx) + `<div class="board-wrap" id="scroller" data-board-key="${esc(boardKeyOf(board, ctx))}">${noMatches(ctx)}</div>` };
    return renderBoard(board, ctx, boardHeader);
  }
  if (layout === 'rollup') return renderRollups(view, ctx, header);
  if (layout === 'bottleneck') return renderBottleneck(view, ctx, header);
  if ((view.sections || []).length) return renderSections(view, ctx, header);
  return renderList(view, ctx, header);
}

function subbar(view, ctx, extra = '') {
  const controls = ctx.controls?.(view) || '';
  const note = view.description ? `<span class="note">${esc(view.description)}</span>` : '';
  const layout = layoutOf(view);
  const canFilter = layout === 'board' || (['list', 'grouped'].includes(layout) && !view.sections?.length);
  const exclusions = canFilter && view.hidden ? hiddenSummary(view) : '';
  return controls || note || extra || exclusions ? `<div class="subbar">${controls}${extra}${exclusions}${note}</div>` : '';
}
const scroller = (body) => `<div class="scroller" id="scroller">${body}</div>`;

// ---------------------------------------------------------------- configuration errors
// A view whose declaration is invalid never renders as an empty success: it
// says what is wrong, where, and that the page fixes itself on save.
export function configErrorPanel(errors, title = 'This view') {
  return scroller(configErrorList(errors, title));
}
export const configErrorItems = (errors) => `<ul class="ce-list">${errors.map((e) => `<li><code class="err-code">${esc(e.code || 'config')}</code><div><div class="err-msg">${esc(e.message || String(e))}</div>${e.view || e.path ? `<div class="err-where">${esc([e.view, e.path].filter(Boolean).join(' · '))}</div>` : ''}</div></li>`).join('')}</ul>`;
export function configErrorList(errors, title = 'This view') {
  return (`<div class="config-error" role="alert"><div class="ce-head">${icon('warning')}<div><div class="ce-title">${esc(title)} can't be shown</div><div class="ce-sub">The UI graph declares something the ontology or data doesn't have. Fix <code>ui/default.jsonld</code>; this page updates as soon as the file is saved.</div></div></div>${configErrorItems(errors)}</div>`);
}
export function configNotice(ctx) {
  const n = (ctx.configErrors || []).length;
  if (!n) return '';
  return `<div class="banner cfg">${icon('warning')}<span>The UI configuration has ${plural(n, 'problem')}. Views that are still valid keep working. <button class="linkish" data-act="show-config-errors">Show</button></span></div>`;
}

// ---------------------------------------------------------------- lists, groups, sections
function rowsOf(model) { return (model?.rows || []).filter(Boolean); }
const distinctRows = (rows) => new Set(rows.map((r) => r.id)).size;
const countTarget = (count) => `<span id="list-count">${esc(fmtN(count))}</span>`;
function hiddenSummary(view) {
  const hidden = Object.entries(view.hidden || {}).filter(([, n]) => n > 0).map(([k, n]) => `${fmtN(n)} ${human(k).toLowerCase()}`).join(' and ');
  return `<span class="note" id="list-hidden">${hidden ? `Hiding ${esc(hidden)}` : ''}</span>`;
}

// Quick filter works on the same records and display fields in either layout.
export function matchesQuery(row, ctx, q) {
  if (!q) return true;
  const node = row.node && row.node['@id'] ? row.node : ctx.index.byId.get(row.id);
  const f = facts(node, row); if (!f) return false;
  const matches = (v) => String(v ?? '').toLowerCase().includes(q);
  const cells = row.cells || [];
  return [f.displayId, rowTitle(cells, f.title), ...f.labels].some(matches) || cells.some((c) => {
    const w = widgetName(c.widget);
    return w === 'identity' ? matches(identityText(c, f)) : w === 'labels' && [].concat(c.raw).some(matches);
  });
}
const noMatches = (ctx) => ctx.empty('search', 'No matches', 'Nothing in this view matches the filter.');
function filterBoard(view, ctx, q) {
  const groups = (view.groups || []).flatMap((g) => {
    const rows = rowsOf(g).filter((r) => matchesQuery(r, ctx, q));
    return rows.length ? [{ ...g, rows, count: rows.length }] : [];
  });
  const count = distinctRows(groups.flatMap(rowsOf));
  return { ...view, groups, count, countValue: count };
}
const FLAT_PAGE = 100;
function renderList(view, ctx, header) {
  const q = ctx.query?.(view) || '';
  const keep = (r) => matchesQuery(r, ctx, q);
  const groups = (view.groups || []).filter((g) => g && (g.key || g.label));
  const rows = rowsOf(view).filter(keep);
  let body;
  if (groups.length > 1 || (groups.length === 1 && groups[0].label)) {
    body = groups.map((g) => {
      const members = rowsOf(g).filter(keep);
      if (q && !members.length) return '';
      return ctx.group(`v:${view.id}:${g.key}`, groupTitle(g, ctx, view), members, {
        count: q ? members.length : g.count ?? members.length, why: g.description ? esc(g.description) : '', limit: 50,
        renderRow: (r) => rowHTML(r, ctx, { reason: g.reason || view.reason }), emptyText: 'Nothing here.',
      });
    }).join('');
  } else {
    const key = `flat:${view.id}`;
    const all = ctx.isExpanded?.(key) || rows.length <= FLAT_PAGE + 20;
    const visible = all ? rows : rows.slice(0, FLAT_PAGE);
    const more = rows.length - visible.length;
    body = rows.length ? `<div class="flat" role="list">${visible.map((r) => rowHTML(r, ctx, { reason: view.reason })).join('')}${more > 0 ? `<button class="more" data-expand="${esc(key)}">${icon('chevronDown')}Show ${fmtN(more)} more</button>` : ''}</div>` : '';
  }
  if (!rows.length) body = q ? noMatches(ctx) : ctx.empty('check', view.emptyTitle || 'Nothing here', esc(view.emptyText || 'No records in the displayed data match this view.'));
  const count = q ? distinctRows(rows) : view.countValue ?? view.count ?? rows.length;
  return { html: header({ count: countTarget(count) }) + subbar(view, ctx) + scroller(body) };
}

const asArray = (value) => [].concat(value ?? []);
function groupField(view, doc) {
  const { byId } = graphIndex(doc);
  const ui = graphTerms(doc, 'ui');
  const declaration = byId.get(view['@id']);
  let spec = ui(declaration, 'groupBy');
  if (view.groupParameter) {
    const parameter = byId.get(refId(ui(spec, 'parameter') ?? spec));
    const options = asArray(ui(declaration, 'groupOptions') ?? ui(parameter, 'options'));
    const selected = options.find((option) => (ui(option, 'value') ?? refId(option)) === view.groupValue);
    spec = ui(selected, 'groupBy') || view.groupValue;
  }
  const field = typeof spec === 'string' ? spec : ui(spec, 'field') || ui(spec, 'by') || ui(spec, 'path') || ui(spec, 'property') || ui(spec, 'derived');
  return typeof field === 'string' && field.startsWith('$') ? view.params?.[field.slice(1)] : field;
}

// A field group's key only identifies a node when its members' grouping
// field is a reference, not a coincidentally identical enum or text value.
function legacyGroupTarget(group, view, ctx) {
  const { index, ui, domain } = ctx;
  if (!ui || group.key === '@missing') return null;
  const field = groupField(view, ui);
  if (!field) return null;
  const members = group.nodes || rowsOf(group).map((row) => row.node || index.byId.get(row.id));
  if (!members.length || !members.every((node) => isNodeRefField(node, field, ctx))) return null;
  const exact = index.byId.get(group.key);
  if (exact) return exact;
  const pl = graphTerms(domain, 'pl');
  const aliases = index.nodes.filter((node) => (pl(pl(node, 'fields'), 'id') ?? pl(node, 'id') ?? shortLegacyId(node['@id'])) === group.key);
  return aliases.length === 1 ? aliases[0] : null;
}

// A group title. A scope (project, team, …) reads as its colour and name and
// links to its page; another node shows its glyph and title; a lifecycle group
// shows the matching status glyph; anything else is plain text.
function groupTitle(g, ctx, view = {}) {
  const kind = g.kind !== undefined ? g.kind : view.groupKind;
  const node = g.node ? ctx.index.byId.get(refId(g.node)) || (g.node['@id'] ? g.node : null)
    : kind === 'relation' ? ctx.index.byId.get(g.key) : kind === 'field' ? legacyGroupTarget(g, view, ctx) : null;
  if (node && ctx.isScope?.(node)) {
    const f = facts(node);
    return `<span class="proj-dot" style="background:${ctx.projColor(f.id)}"></span><a href="${esc(ctx.scopeHref(node))}" class="g-link g-scope">${esc(f.title)}</a>`;
  }
  if (node) { const f = facts(node); return `${statusIcon(f)}<span class="rid">${esc(f.displayId)}</span> <a href="#/i/${encodeURIComponent(f.id)}" data-open="${esc(f.id)}" class="g-link">${esc(f.title)}</a>`; }
  const life = String(g.key || '').toLowerCase();
  // The label names the state, so the glyph beside it is decorative.
  if (kind === 'lifecycle' && Object.hasOwn(LIFECYCLE_LABEL, life)) return `${statusIcon({ cls: LIFECYCLE_CLASS[life], status: life }, false)}${esc(g.label && g.label !== g.key ? g.label : LIFECYCLE_LABEL[life])}`;
  return esc(g.label || human(g.key) || 'Other');
}

function renderSections(view, ctx, header) {
  const sections = view.sections || [];
  const body = sections.map((s, i) => ctx.group(`s:${s.id || i}`, esc(s.title || human(s.id)), rowsOf(s), {
    count: s.count ?? rowsOf(s).length,
    why: s.description ? esc(s.description) : '',
    // Exclusions are facts about the list, not decoration: they stay visible
    // (and wrap) even where the description is dropped for space.
    note: [s.excludedNote, s.hiddenCounts?.deferred > 0 ? `${s.hiddenCounts.deferred} deferred not shown` : null].filter(Boolean).map(esc).join(' · '),
    startClosed: s.collapsed ?? false,
    limit: s.limit ?? 8,
    renderRow: (r) => rowHTML(r, ctx, { reason: s.reason || view.reason }),
    emptyText: s.emptyText || 'Nothing here.',
  })).join('');
  // The UI graph may declare which section counts the header summarises
  // (including zeros); otherwise summarise up to three non-empty sections.
  const picked = Array.isArray(view.headerSections) ? view.headerSections : sections.filter((s) => (s.count ?? rowsOf(s).length) > 0).slice(0, 3);
  const summary = picked.map((s) => `${fmtN(s.count ?? rowsOf(s).length)} ${String(s.title || '').toLowerCase()}`).join(' · ');
  // When the declared count is one section's count, the summary already says
  // it; only show a header count that adds information.
  const headerCount = view.countSection ? '' : view.countValue ?? '';
  const panel = collectionPanel(view.collectionPanel, ctx);
  return { html: header({ count: headerCount, right: summary ? `<span class="count summary">${esc(summary)}</span>` : '' }) + subbar(view, ctx, panel.note) + scroller(panel.html + body) };
}

// An optional collection shown above a view's sections (for example the agent
// sessions reporting presence). Rows are informational, not navigable; an
// incomplete read says so even when some rows arrived.
function collectionPanel(panel, ctx) {
  if (!panel) return { html: '', note: '' };
  const rows = panel.rows || [];
  let note = '';
  if (panel.complete === false) note = `<span class="note">${esc(panel.unknownText || 'Some sources could not be checked just now.')}</span>`;
  else if (!rows.length) note = `<span class="note">${esc(panel.emptyText || 'Nothing to show.')}</span>`;
  if (!rows.length) return { html: '', note };
  const body = rows.map((r) => {
    const detail = (r.detail || []).map((id) => { const n = ctx.index.byId.get(id) || ctx.byDisplayId?.(id); return n ? facts(n).displayId : localName(id); }).join(', ');
    return `<div class="row static-row">${icon('dot', 'st-done')}<span class="title">${esc(r.title || 'Session')}</span><span class="why${detail ? '' : ' empty'}">${detail ? `<span>${esc(detail)}</span>` : ''}</span><span class="tail">${ctx.scoped ? '' : scopeChip(refId(r.scopeNode), ctx, { col: false })}</span></div>`;
  }).join('');
  const html = `<div class="group"><div class="group-head static">${icon('person')}<span class="g-title">${esc(panel.title || 'Live sessions')}</span><span class="g-count">${rows.length}</span></div><div class="group-body">${body}</div></div>`;
  return { html, note };
}

// ---------------------------------------------------------------- bottleneck
function renderBottleneck(view, ctx, header) {
  const groups = (view.groups || []).filter((g) => rowsOf(g).length);
  const body = groups.map((g, i) => {
    const blocker = g.node ? (g.node['@id'] ? g.node : ctx.index.byId.get(refId(g.node))) : ctx.index.byId.get(g.key);
    const rows = rowsOf(g);
    let title, extra = '';
    if (blocker) {
      const f = facts(blocker);
      title = `${statusIcon(f)}<span class="rid">${esc(f.displayId)}</span> <a href="#/i/${encodeURIComponent(f.id)}" data-open="${esc(f.id)}" class="g-link">${esc(f.title)}</a>`;
      const direct = g.direct ?? rows.length;
      const down = g.downstream;
      extra += `<span class="g-impact" title="Directly holding up ${direct}${down != null ? `; ${fmtN(down)} downstream in total` : ''}">${fmtN(direct)}${down != null && down > direct ? ` · ${fmtN(down)} downstream` : ''}</span>`;
      if (g.blockerBlocked) extra += '<span class="chip blocked">Itself blocked</span>';
      if (!ctx.scoped) extra += scopeChip(f.scope, ctx, { col: false });
      const groupBlocker = view.bottleneck?.relation === 'effective-blocker' && view.bottleneck.direction === 'in' ? f.id : undefined;
      return ctx.group(`b:${g.key}`, title, rows, { why: esc(human(f.status)), count: '', startClosed: i >= 6, headExtra: extra, limit: 6,
        renderRow: (r) => rowHTML(r, ctx, { reason: groupBlocker == null ? 'parent' : 'also-waiting', groupBlocker }),
      });
    }
    title = esc(g.label && !/^plug:/.test(g.label) ? g.label : 'Marked blocked, no blocker linked');
    return ctx.group(`b:${g.key || 'marked'}`, title, rows, { why: esc(g.description || 'Link the real blocker in Plug so it shows up here'), limit: 50, renderRow: (r) => rowHTML(r, ctx, { reason: 'marked-blocked' }) });
  }).join('');
  return { html: header({ count: view.countValue ?? view.count ?? '' }) + subbar(view, ctx) + scroller(body || ctx.empty('blocked', view.emptyTitle || 'Nothing is blocked', esc(view.emptyText || 'No matching records are waiting on other work.'))) };
}

// ---------------------------------------------------------------- board
const LANE_PAGE = 200;
const boardKeyOf = (view, ctx) => JSON.stringify([view['@id'] || view.id, ctx.scopeId, view.groupParameter, view.groupValue, view.groupKind]);
function renderBoard(view, ctx, header) {
  const groups = view.groups || [];
  const total = groups.reduce((n, g) => n + rowsOf(g).length, 0);
  // An empty board explains itself, as a list does, and keeps its controls.
  if (!total) return { html: header({ count: view.count ?? 0 }) + subbar(view, ctx) + scroller(ctx.empty('check', view.emptyTitle || 'Nothing here', esc(view.emptyText || 'Nothing matches this view.'))) };
  const boardKey = boardKeyOf(view, ctx);
  const cols = groups.map((g) => {
    const rows = rowsOf(g);
    const key = `lane:${boardKey}:${JSON.stringify(g.key)}`;
    const shown = ctx.isExpanded?.(key) ? rows : rows.slice(0, LANE_PAGE);
    const more = rows.length - shown.length;
    const blockedLane = (g.kind ?? view.groupKind) === 'lifecycle' && g.key === 'blocked';
    const cards = shown.map((r) => cardHTML(r, ctx, { blockedLane })).join('');
    return `<section class="board-col" aria-label="${esc(g.label || g.key)}"><header class="board-head">${groupTitle(g, ctx, view)}<span class="g-count">${fmtN(g.count ?? rows.length)}</span></header><div class="board-cards" role="list" data-lane-key="${esc(JSON.stringify(g.key))}">${cards || '<div class="board-empty">Nothing here</div>'}${more > 0 ? `<button class="more lane-more" data-expand="${esc(key)}">${icon('chevronDown')}Show ${fmtN(more)} more</button>` : ''}</div></section>`;
  }).join('');
  return { html: header({ count: view.count ?? '' }) + subbar(view, ctx) + `<div class="board-wrap" id="scroller" data-board-key="${esc(boardKey)}"><div class="board">${cols}</div></div>` };
}
function cardHTML(row, ctx, { blockedLane }) {
  const node = row.node && row.node['@id'] ? row.node : ctx.index.byId.get(row.id);
  if (!node) return '';
  const f = facts(node, row);
  const title = rowTitle(row.cells || [], f.title);
  const sel = ctx.peek === f.id ? ' sel' : '';
  let top, meta, excerpts = '';
  // Show effective blockage with declared workflow metadata (or the default
  // card), not on a custom card that doesn't ask for it. A Blocked lane
  // already conveys it, but a Deferred record can still have blockers.
  const showBlockage = !row.cells?.length || row.cells.some((c) => {
    const widget = widgetName(c.widget);
    return widget === 'blockers' || (widget === 'status' && isWorkflowStatus(c.field, ctx));
  });
  const blockedChip = showBlockage && !blockedLane && row.lifecycle?.blocked ? '<span class="chip blocked">Blocked</span>' : '';
  if (row.cells?.length) {
    const c = cardCells(row, ctx, f);
    top = c.rid + c.glyph;
    meta = blockedChip + c.meta;
    excerpts = c.excerpts.join('');
  } else {
    top = `<span class="rid">${esc(f.displayId)}</span>${statusIcon(f)}`;
    meta = `${f.priority != null ? priorityIcon(f.priority) : ''}${blockedChip}${f.scope !== ctx.scopeId ? scopeChip(f.scope, ctx, { col: false }) : ''}${f.lastActivity ? `<span class="age" title="${esc(absTime(f.lastActivity))}">${rel(f.lastActivity)}</span>` : ''}`;
  }
  return `<article class="card${sel}" data-open="${esc(f.id)}" data-nav="${esc(f.id)}" data-k="${ctx.nextKey()}" tabindex="-1" role="listitem">${top ? `<div class="card-top">${top}</div>` : ''}<div class="card-title">${esc(title)}</div>${excerpts}${meta ? `<div class="card-meta">${meta}</div>` : ''}</article>`;
}

// ---------------------------------------------------------------- rollups (milestones and epics)
function rollupStats(r, ctx) {
  // Lifecycle counts come from the model, either nested under `counts` or as
  // top-level numbers (where `canceled` is a member count, not header state).
  const c = r.counts || (Number.isFinite(r.done) ? r : null);
  if (c) {
    // closed14 is a top-level rollup fact even when lifecycle counts are nested.
    const out = { done: c.done || 0, canceled: c.canceled || 0, working: c.working || 0, blocked: c.blocked || 0, todo: c.todo || 0, frozen: c.frozen || c.deferred || 0, closed14: c.closed14 ?? r.closed14 ?? 0 };
    return { ...out, total: r.total, finished: out.done + out.canceled };
  }
  const s = { done: 0, canceled: 0, working: 0, blocked: 0, todo: 0, frozen: 0, closed14: 0 };
  const cutoff = Date.now() - 14 * DAY;
  for (const c of r.children || []) {
    const node = typeof c === 'object' && c?.['@id'] ? c : ctx.index.byId.get(refId(c));
    if (!node) continue;
    const life = deriveLifecycle(node, ctx.domain, ctx.index).lifecycle;
    const k = life === 'deferred' ? 'frozen' : life;
    s[k] = (s[k] || 0) + 1;
    if (k === 'done' && (ts(node['pl:closedAt']) || 0) >= cutoff) s.closed14++;
  }
  s.total = r.total ?? (r.children || []).length;
  s.finished = s.done + s.canceled;
  return s;
}
export function progressBar(s) {
  if (!s.total) return '<div class="bar" title="No member issues"></div>';
  const w = (n) => `${(100 * (n || 0)) / s.total}%`;
  return `<div class="bar" title="${s.done} done · ${s.working} in progress · ${s.blocked} blocked · ${(s.todo || 0) + (s.frozen || 0)} not started${s.canceled ? ` · ${s.canceled} canceled` : ''}"><i class="b-done" style="width:${w(s.done)}"></i><i class="b-canceled" style="width:${w(s.canceled)}"></i><i class="b-wip" style="width:${w(s.working)}"></i><i class="b-blocked" style="width:${w(s.blocked)}"></i><i class="b-todo" style="width:${w((s.todo || 0) + (s.frozen || 0))}"></i></div>`;
}
const rollupKind = (r) => r.kind || 'rollup';
const rollupKindLabel = (r) => human(rollupKind(r));
const rollupLabel = (r) => r.labelKey ? `label ${rollupKind(r) === 'milestone' ? 'milestone:' : ''}${r.labelKey}` : '';
function rollupWhen(r) {
  if (r.closed) return { text: r.headerCanceled ? 'Canceled' : 'Done', cls: '', why: r.headerCanceled ? 'This rollup was canceled' : 'Closed' };
  const date = absDate(r.due);
  if (date) { const over = isOverdue(r.due); return { text: `${over ? 'Overdue · ' : 'Due '}${date}`, cls: over ? ' over' : '', why: 'Due date recorded in the ledger' }; }
  if (r.pace) return { text: `~${r.pace} wk at current pace`, cls: '', why: 'Projection: remaining records ÷ records closed in the last 14 days. Not a commitment.' };
  return { text: '—', cls: ' none', why: 'No due date is recorded' };
}
export function rollupRow(r, ctx) {
  const s = rollupStats(r, ctx);
  const kind = rollupKind(r);
  const head = r.header ? (r.header['@id'] ? r.header : ctx.index.byId.get(refId(r.header))) : null;
  const name = r.title || facts(head)?.title || facts(r.node)?.title || r.label || localName(r.id);
  const pct = r.progress != null ? Math.round(r.progress * 100) : (s.total - (s.canceled || 0) ? Math.round((100 * s.done) / (s.total - (s.canceled || 0))) : 0);
  const ident = facts(head)?.displayId || rollupLabel(r) || facts(r.node)?.displayId;
  const sub = [rollupKindLabel(r), ident].filter(Boolean).map(esc);
  const ext = (r.externalBlockers || []).length;
  if (ext) sub.push(`<span class="t-blocked">${plural(ext, 'outside blocker')}</span>`);
  const w = rollupWhen(r);
  const sel = ctx.rollupSelected?.(r) ? ' sel' : '';
  return `<a class="mrow${sel}" href="${esc(ctx.rollupHref(r))}" data-nav="m:${esc(r.rollupId || r.id)}" data-k="${ctx.nextKey()}" tabindex="-1" role="listitem">${icon(kind === 'milestone' ? 'milestone' : 'project', 'kind-ic')}<div class="m-name"><div class="m-title" title="${esc(name)}">${esc(name)}</div><div class="m-sub">${sub.join(' · ')}</div></div>${progressBar(s)}<span class="pct">${s.total ? `${pct}%` : '—'}</span><div class="m-stats"><span><b>${s.finished}</b>/${s.total}</span>${s.blocked ? `<span class="t-blocked">${s.blocked} blocked</span>` : ''}${s.working ? `<span class="t-wip">${s.working} active</span>` : ''}</div><div class="m-when${w.cls}" title="${esc(w.why)}">${esc(w.text)}</div></a>`;
}
function renderRollups(view, ctx, header) {
  const scope = ctx.prefs?.msScope === 'all' ? 'all' : 'active';
  const rollups = (view.rollups || []).filter((r) => scope === 'all' || r.active !== false);
  const buckets = new Map(), kindOrder = new Map();
  for (const r of rollups) {
    const scopeId = refId(r.scopeNode) || facts(r.node)?.scope || '';
    const kind = rollupKind(r);
    const key = JSON.stringify([kind, scopeId]);
    if (!kindOrder.has(kind)) kindOrder.set(kind, kindOrder.size);
    if (!buckets.has(key)) buckets.set(key, { kind, scopeId, list: [] });
    buckets.get(key).list.push(r);
  }
  const scopeName = (id) => facts(ctx.index.byId.get(id))?.title || '';
  const ordered = [...buckets].sort(([, a], [, b]) => kindOrder.get(a.kind) - kindOrder.get(b.kind) || scopeName(a.scopeId).localeCompare(scopeName(b.scopeId)));
  const body = ordered.map(([key, { kind, scopeId, list }]) => {
    const name = scopeName(scopeId);
    const kindLabel = kind === 'milestone' ? 'Milestones' : kind === 'epic' ? 'Epics' : rollupKindLabel(list[0]);
    const label = `${name && !ctx.scopeId ? `<span class="proj-dot" style="background:${ctx.projColor(scopeId)}"></span>${esc(name)} ` : ''}<span class="g-kind">${esc(kindLabel)}</span>`;
    const dated = list.filter((r) => r.due).length;
    const groupKey = kind === 'milestone' ? `0|${scopeId}` : kind === 'epic' ? `1|${scopeId}` : key;
    return ctx.group(`r:${groupKey}`, label, list, { count: list.length, why: dated ? `${dated} with a target date` : 'No target dates recorded', limit: kind === 'milestone' ? 200 : 8, renderRow: (r) => rollupRow(r, ctx) });
  }).join('');
  const seg = `<div class="seg"><button class="${scope === 'active' ? 'on' : ''}" data-pref="msScope" data-val="active">Active</button><button class="${scope === 'all' ? 'on' : ''}" data-pref="msScope" data-val="all">All</button></div>`;
  return { html: header({ count: rollups.length }) + `<div class="subbar">${seg}<span class="note">${esc(view.description || 'Progress counts direct members. Canceled work is left out of the percentage.')}</span></div>` + scroller(body || ctx.empty('milestone', view.emptyTitle || 'Nothing here', esc(view.emptyText || 'No rollups in the displayed data match this view.'))) };
}

// ---------------------------------------------------------------- feed
const FEED_KINDS = { all: 'All', created: 'Created', closed: 'Closed', comment: 'Comments', status: 'Updates' };
const UPDATE_KINDS = new Set(['status', 'field', 'labels', 'link', 'removed']);
export function eventFacts(ev) {
  const s = ev.raw?.['pl:sourceEvent'] || ev.raw?.sourceEvent || {};
  const kind = ev.kind || s.kind;
  const summary = ev.text && ev.text !== kind ? ev.text : null;
  return {
    linkTarget: refId(ev.raw?.['pl:linkTarget']), scopeNode: ev.scopeNode,
    id: ev.id, kind, time: ev.time || s.time, nodeId: ev.nodeId || refId(ev.raw?.['pl:target']),
    from: ev.from ?? s.from, to: ev.to ?? s.to, field: ev.field ?? s.field, op: ev.op ?? s.op,
    linkKind: ev.linkKind ?? s.linkKind, text: s.text ?? summary, who: ev.who ?? s.who,
    canceled: ev.canceled ?? s.canceled, observed: ev.observed ?? s.observed,
    added: ev.added ?? s.added, removed: ev.removed ?? s.removed, count: 1,
    fieldLabel: ev.fieldLabel ?? s.fieldLabel, title: ev.title ?? s.title ?? titleOf(ev.raw),
    displayId: s.id || localName(ev.nodeId || refId(ev.raw?.['pl:target'])),
  };
}
const visibleTarget = (id, ctx) => typeof id === 'string' ? ctx.index.byId.get(id) || ctx.byDisplayId?.(id) : null;
const nodeRefText = (v, ctx) => { const id = refId(v); return facts(visibleTarget(id, ctx))?.displayId || (typeof id === 'string' ? localName(id) : ''); };
function eventLine(e, ctx) {
  switch (e.kind) {
    case 'created': return ['plus', 'ek-created', 'Created'];
    case 'closed': return [e.canceled ? 'close' : 'check', 'ek-closed', `${e.canceled ? 'Canceled' : 'Closed'}${e.text ? ` · ${esc(e.text)}` : ''}${e.observed ? ' <span class="muted">(seen by the console)</span>' : ''}`];
    case 'comment': return ['comment', 'ek-comment', `${(e.count || 1) > 1 ? `<b>${e.count} comments</b> · latest: ` : e.who ? `<b>${esc(e.who)}</b> ` : ''}${esc(String(e.text || '').replace(/\\n|\n/g, ' '))}`];
    case 'status': return ['dot', 'ek-status', `<b>${esc(human(e.from))}</b> → <b>${esc(human(e.to))}</b>`];
    case 'field': {
      const name = String(e.field || '').split(/[.:]/).pop();
      if (name === 'priority') return ['dot', 'ek-status', `Priority <b>${esc(PRIORITY_NAMES[e.from] ?? '—')}</b> → <b>${esc(PRIORITY_NAMES[e.to] ?? '—')}</b>`];
      if (name === 'parent') return ['dot', 'ek-status', `Moved under <b>${esc(nodeRefText(e.to, ctx) || 'no parent')}</b>`];
      if (name === 'title' || name === 'name') return ['dot', 'ek-status', `Renamed from “${esc(e.from)}”`];
      const val = (v) => (v == null || v === '' ? '—' : esc(typeof v === 'object' ? nodeRefText(v, ctx) : String(v)));
      return ['dot', 'ek-status', `${esc(e.fieldLabel || human(name))} <b>${val(e.from)}</b> → <b>${val(e.to)}</b>`];
    }
    case 'labels': return ['label', 'ek-status', [...(e.added || []).map((l) => `+${esc(l)}`), ...(e.removed || []).map((l) => `−${esc(l)}`)].join(' ')];
    case 'link': {
      const id = refId(e.to);
      const typed = ctx.index.typed;
      const record = e.linkTarget ? ctx.index.byId.get(e.linkTarget) : visibleTarget(id, ctx);
      const target = !typed || admittedRecordScopes(record, ctx.index).size ? record : null;
      const tf = facts(target);
      let name = 'an unavailable target';
      if (tf) {
        name = `<b>${esc(tf.displayId)}</b> ${esc(tf.title)}`;
        if (typed) {
          const href = ctx.issueHref(tf.id, ctx.scopeId ?? e.scopeNode);
          name = `<a href="${esc(href)}" data-open="${esc(tf.id)}">${name}</a>`;
        }
      } else if (!typed && typeof id === 'string') {
        name = `<b>${esc(localName(id) || id)}</b>`;
      }
      const kind = localName(e.linkKind || 'related').toLowerCase();
      const dependency = kind === 'conditional-blocks' ? 'conditional dependency' : ['blocks', 'waits-for'].includes(kind) ? 'dependency' : null;
      const removed = e.op === 'removed';
      if (dependency) {
        // A stored link edit is not evidence that an effective wait began or ended.
        const life = target && deriveLifecycle(target, ctx.domain, ctx.index);
        const note = life?.terminal ? ` <span class="muted">(currently ${life.lifecycle === 'canceled' ? 'canceled' : 'closed'})</span>` : '';
        return ['link', 'ek-status', `${removed ? 'Removed' : 'Added'} ${dependency} on ${name}${note}`];
      }
      return ['link', 'ek-status', `${removed ? 'Unlinked' : 'Linked'} (${esc(human(e.linkKind || 'related'))}) ${name}`];
    }
    case 'removed': return ['close', 'ek-status', 'Removed from the ledger'];
    default: return ['dot', 'ek-status', esc(human(e.kind))];
  }
}
function renderFeed(view, ctx, header) {
  const kind = Object.prototype.hasOwnProperty.call(FEED_KINDS, ctx.prefs?.changesKind) ? ctx.prefs.changesKind : 'all';
  const match = (e) => kind === 'all' || (kind === 'status' ? UPDATE_KINDS.has(e.kind) : e.kind === kind);
  // The compiler already merges comment bursts into `events`; `rawEvents` keeps
  // every event for counts and unread markers. Older models only send `events`.
  const premerged = Array.isArray(view.rawEvents);
  const raw = (premerged ? view.rawEvents : view.events || []).map(eventFacts);
  const rows = premerged ? (view.events || []).map((e) => ({ ...eventFacts(e), count: e.mergedCount || e.count || 1 })).filter(match) : mergeBursts(raw.filter(match));
  const counted = raw.filter(match);
  const days = new Map();
  for (const e of rows) { const d = new Date(ts(e.time) || 0).toDateString(); if (!days.has(d)) days.set(d, []); days.get(d).push(e); }
  const today = new Date().toDateString(), yest = new Date(Date.now() - DAY).toDateString();
  let body = '';
  for (const [d, list] of days) {
    const label = d === today ? 'Today' : d === yest ? 'Yesterday' : new Date(d).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
    body += `<div class="day">${esc(label)}<span class="c">${list.length}</span></div>${list.map((e) => feedRow(e, ctx, view)).join('')}`;
  }
  const unread = ctx.unreadCount?.(view) ?? raw.filter((e) => ctx.eventUnread?.(e)).length;
  const seg = Object.entries(FEED_KINDS).map(([k, l]) => `<button class="${kind === k ? 'on' : ''}" data-pref="changesKind" data-val="${k}">${l}</button>`).join('');
  return {
    html: header({ count: counted.length, right: unread ? `<button class="btn" data-act="read-all" title="Mark ${unread} as read">${icon('check')}<span class="btn-label">Mark ${unread} as read</span></button>` : '' }) +
      `<div class="subbar"><div class="seg">${seg}</div><span class="note">${esc(view.description || 'Last 14 days. Comments on one issue within two hours are grouped.')}</span></div>` +
      scroller(body || ctx.empty('changes', 'No changes', 'Nothing in this filter changed in the last two weeks.')),
  };
}
function mergeBursts(evs) {
  const merged = [];
  for (const e of evs) {
    const prev = merged[merged.length - 1];
    if (e.kind === 'comment' && prev && prev.kind === 'comment' && prev.nodeId === e.nodeId && (ts(prev.time) || 0) - (ts(e.time) || 0) < 2 * 3600000) { prev.count += 1; continue; }
    merged.push({ ...e });
  }
  return merged;
}
function feedRow(e, ctx, view) {
  const node = ctx.index.byId.get(e.nodeId);
  const f = facts(node);
  const [ic, cls, what] = eventLine(e, ctx);
  const sel = f && ctx.peek === e.nodeId ? ' sel' : '';
  const unread = ctx.eventUnread?.(e, view) ? '<span class="unread"></span>' : '';
  // Unavailable records keep the title and ID reported by the event.
  const displayId = f?.displayId || e.displayId || e.nodeId || 'This record';
  const title = f?.title || e.title || displayId;
  const unavailable = `${displayId} ${e.kind === 'removed' ? 'was removed from the ledger' : "isn't visible to this console"}`;
  const action = f ? `data-open="${esc(e.nodeId)}"` : `data-unavailable="${esc(unavailable)}" aria-label="${esc(unavailable)}"`;
  return `<div class="ev${sel}" ${action} data-nav="${esc(e.nodeId || '')}" data-event-key="${esc(ctx.eventKey?.(e, view) || JSON.stringify(e.id))}" data-k="${ctx.nextKey()}" tabindex="-1">${unread}<span class="${cls}">${icon(ic)}</span><span class="rid">${esc(displayId)}</span><div class="e-main"><div class="e-title" title="${esc(title)}">${esc(title)}</div><div class="e-what">${what}</div></div><div class="e-tail">${ctx.scoped || !f ? '' : scopeChip(f.scope, ctx)}<span class="age" title="${esc(absTime(e.time))}">${rel(e.time)}</span></div></div>`;
}

// ---------------------------------------------------------------- generic node page (project overview and any scope-like node)
export function renderNodePage(page, ctx) {
  const node = page.node;
  if (!node) return { html: ctx.topbar(ctx.crumb('Not found')) + ctx.banner() + ctx.empty('project', 'Not found', 'Plug did not return this node.') };
  // The compiler skips malformed relation entries but keeps the other panels.
  // The configuration notice explains the omitted entries without hiding the page.
  const blocking = (page.configErrors || []).filter((e) => e.code !== 'invalid_relation_panel');
  if (blocking.length) return { html: ctx.topbar(ctx.crumb(esc(page.titleValue || ''))) + ctx.banner() + configNotice(ctx) + configErrorPanel(blocking, page.titleValue || 'This page') };
  const f = facts(node);
  const id = node['@id'];
  const { tiles, panels } = nodePageChildren(page, ctx);
  const meta = [];
  if (node['pl:recordCount'] != null) meta.push(plural(node['pl:recordCount'], ctx.memberNoun?.(node) || 'record'));
  if (node['pl:fetchedAt']) meta.push(`read ${relLong(node['pl:fetchedAt'])}`);
  const fields = (page.fields || []).filter((x) => hasValue(x.raw) && widgetName(x.widget) !== 'title');
  const props = fields.length ? `<dl class="props">${fields.map((x) => `<dt>${esc(x.label || human(localName(x.field)))}</dt><dd>${renderCell(x, ctx, { f, place: 'detail' })}</dd>`).join('')}</dl>` : '';
  const relations = (page.resolvedRelations || []).map((r) => relationPanel(r, ctx, id)).join('');
  const html = `<div class="overview"><div class="ov-head"><h1><span class="proj-dot big" style="background:${ctx.projColor(id)}"></span>${esc(page.titleValue || f.title)}</h1><p>${esc(meta.join(' · '))}</p></div>${tiles}${props}${relations}${panels}</div>`;
  return { html: ctx.topbar(`<span class="proj-dot" style="background:${ctx.projColor(id)}"></span><span class="ttl">${esc(page.titleValue || f.title)}</span><span class="sep">›</span><span class="muted">Overview</span>`, { right: ctx.pageActions?.(page) || '' }) + ctx.banner() + configNotice(ctx) + scroller(html) };
}
// Scope overviews and record details share the declared tiles/panels. Use the
// page's node rather than whichever scope happens to be open behind a Peek.
export function nodePageChildren(page, ctx, { compact = false } = {}) {
  const views = page?.views || [];
  if (!views.length) return { tiles: '', panels: '' };
  const scopeId = page.nodeId || page.node?.['@id'];
  const scoped = { ...ctx, scopeId, scoped: Boolean(scopeId) };
  const tones = { blocked: 'blocked', inbox: 'accent' };
  const tiles = views.filter((v) => v.tile === true).map((v) => {
    const n = v.countValue ?? v.count ?? (v.rollups || v.events || v.rows || []).length;
    const tone = n ? v.tone || (Object.hasOwn(tones, v.opens) ? tones[v.opens] : null) : null;
    const href = ctx.viewHref?.(v, page);
    const tile = `<span class="n${tone ? ` t-${esc(tone)}` : ''}">${esc(fmtN(n))}</span><span class="l">${esc(v.title || human(v.id))}</span>`;
    return href ? `<a class="stat" href="${esc(href)}">${tile}</a>` : `<div class="stat static">${tile}</div>`;
  }).join('');
  return {
    tiles: tiles ? `<div class="stats${compact ? ' psec' : ''}">${tiles}</div>` : '',
    panels: views.filter((v) => v.tile !== true).map((v) => nodePagePanel(v, scoped, page, compact)).join(''),
  };
}

// A target the console can't see stays a readable, non-interactive row.
function relationPanel(rel, ctx, nodeId) {
  const rows = rowsOf(rel);
  const hidden = rel.hidden || 0;
  if (!rows.length && !hidden) return '';
  const key = `rel:${JSON.stringify([nodeId, rel.id || rel.relation])}`;
  const shown = ctx.isExpanded?.(key) ? rows : rows.slice(0, 8);
  const body = shown.map((r) => {
    const id = refId(r.id || r);
    const node = r.node === null ? null : r.node || ctx.index.byId.get(id);
    if (!node) return `<div class="row static-row"><span class="rid" title="${esc(id)}">${esc(localName(id) || id)}</span><span class="title muted">Not visible to this console</span></div>`;
    return rowHTML({ ...r, id, node }, ctx, { reason: 'none' });
  }).join('');
  const more = rows.length > shown.length ? `<button class="mini-more" data-expand="${esc(key)}">Show ${fmtN(rows.length - shown.length)} more</button>` : '';
  return `<div><div class="section-h">${esc(rel.title && rel.title !== rel.id ? rel.title : human(rel.relation))}<span class="c">${fmtN(rel.count ?? rows.length + hidden)}</span></div><div class="panel">${body}${hidden ? `<div class="group-empty">+${fmtN(hidden)} more you can't see</div>` : ''}${more}</div></div>`;
}
function nodePagePanel(v, ctx, page, compact) {
  const layout = layoutOf(v);
  const title = esc(v.title || human(v.id));
  const href = ctx.viewHref?.(v, page);
  const open = href ? `<a class="linkish" href="${esc(href)}">Open</a>` : '';
  const desc = v.description ? `<span class="r-desc">${esc(v.description)}</span>` : '';
  const tail = desc || open ? `<span class="r">${desc}${desc && open ? '<span class="r-desc"> · </span>' : ''}${open}</span>` : '';
  const wrapper = (count, body) => `<div${compact ? ' class="psec"' : ''}><div class="section-h">${title}${count == null ? '' : `<span class="c">${fmtN(count)}</span>`}${tail}</div>${body}</div>`;
  if (v.configErrors?.length) return wrapper(null, `<div class="panel-error">${configErrorList(v.configErrors, v.title || 'This panel')}</div>`);
  if (layout === 'rollup') {
    const list = (v.rollups || []).filter((r) => r.active !== false);
    return list.length ? wrapper(list.length, `<div class="panel">${list.map((r) => rollupRow(r, ctx)).join('')}</div>`) : '';
  }
  const feed = layout === 'feed';
  const rows = feed ? (v.events || []).map(eventFacts) : rowsOf(v);
  if (feed && !rows.length) return '';
  const key = `panel:${JSON.stringify([page.nodeId, v['@id'] || v.id])}`;
  const expanded = !href && ctx.isExpanded?.(key);
  const displayed = expanded ? rows : rows.slice(0, 8);
  const overflow = rows.length > 8 ? href
    ? `<a class="panel-more" href="${esc(href)}">Show all ${fmtN(rows.length)}</a>`
    : `<button class="mini-more" data-expand="${esc(key)}" aria-expanded="${Boolean(expanded)}">${expanded ? 'Show fewer' : `Show ${fmtN(rows.length - displayed.length)} more`}</button>` : '';
  const render = feed ? (e) => feedRow(e, ctx, v) : (r) => rowHTML(r, ctx, { reason: v.reason ?? 'parent' });
  const body = displayed.map(render).join('') || `<div class="group-empty">${esc(v.emptyText || 'Nothing here.')}</div>`;
  return wrapper(feed ? null : v.countValue ?? v.count ?? rows.length, `<div class="panel">${body}${overflow}</div>`);
}

// ---------------------------------------------------------------- rollup detail (one milestone or epic)
// The same compiled numbers as its row in the list, then the outside work it
// waits on, then its members grouped by lifecycle.
const DETAIL_ORDER = ['working', 'blocked', 'todo', 'deferred', 'frozen', 'done', 'canceled'];
export function renderRollupDetail(d, ctx) {
  const r = d.rollup;
  const crumbsBase = `<a href="${esc(d.listHref)}" class="muted crumb-link">${esc(d.listTitle || 'Milestones')}</a>`;
  if (!r) return { html: ctx.topbar(crumbsBase) + ctx.banner() + ctx.empty('milestone', 'Not found', 'This rollup may have been closed, renamed or removed.') };
  const s = rollupStats(r, ctx);
  const kind = rollupKind(r);
  const kindLabel = rollupKindLabel(r);
  const head = r.header ? (r.header['@id'] ? r.header : ctx.index.byId.get(refId(r.header))) : null;
  const hf = facts(head);
  const name = r.title || hf?.title || facts(r.node)?.title || r.labelKey || localName(r.id);
  const pct = r.progress != null ? Math.round(r.progress * 100) : (s.total - s.canceled ? Math.round((100 * s.done) / (s.total - s.canceled)) : 0);
  const w = rollupWhen(r);
  const scopeId = refId(r.scopeNode);
  const where = scopeId && ctx.index.byId.get(scopeId) ? ` in ${scopeChip(scopeId, ctx, { col: false })}` : '';
  const label = rollupLabel(r);
  const headLink = hf ? ` · <a href="#/i/${encodeURIComponent(hf.id)}" data-open="${esc(hf.id)}" class="linkish">${esc(hf.displayId)}</a>` : label ? ` · <span class="muted">${esc(label)}</span>` : '';
  const stat = (n, l) => `<div class="stat static"><span class="n">${esc(String(n))}</span><span class="l">${esc(l)}</span></div>`;
  let body = `<div class="overview" style="padding-bottom:8px"><div class="ov-head"><h1>${icon(kind === 'milestone' ? 'milestone' : 'project')}${esc(name)}</h1><p>${esc(kindLabel)}${where}${headLink}</p></div>` +
    `<div class="ms-bar">${progressBar(s)}<span class="pct">${s.total ? `${pct}%` : '—'}</span></div>` +
    `<div class="stats">${stat(s.done, 'Done')}${stat(s.working, 'In progress')}${stat(s.blocked, 'Blocked')}${stat((s.todo || 0) + (s.frozen || 0), 'Not started')}${stat(s.closed14 || 0, 'Closed in 14 days')}<div class="stat static"><span class="n when${w.cls}">${esc(w.text)}</span><span class="l">${esc(r.due ? 'Recorded due date' : r.pace ? 'Projection, not a commitment' : 'Target')}</span></div></div>`;
  const ext = d.externalBlockers || [];
  if (ext.length) {
    body += `<div><div class="section-h">Blocking this ${esc(kindLabel.toLowerCase())}<span class="c">${ext.length}</span><span class="r"><span class="r-desc">Outside work its open members wait on</span></span></div><div class="panel">${ext.map((b) => {
      const node = b.node && b.node['@id'] ? b.node : ctx.index.byId.get(refId(b.id));
      if (!node) return `<div class="row static-row"><span class="rid">${esc(localName(refId(b.id)))}</span><span class="title muted">Not visible to this console</span></div>`;
      const n = b.count ?? b.n;
      return rowHTML({ id: node['@id'], node, lifecycle: b.lifecycle, cells: b.cells, reason: 'none' }, ctx, { tail: n ? `<span class="w-count tnum">holds up <b>${plural(n, 'member')}</b> here</span>` : '' });
    }).join('')}</div></div>`;
  }
  if (!s.total) body += `<div class="note-line">Nothing is in this ${esc(kindLabel.toLowerCase())} yet.</div>`;
  body += '</div>';
  const groups = [...(d.groups || [])].sort((a, b) => DETAIL_ORDER.indexOf(String(a.key)) - DETAIL_ORDER.indexOf(String(b.key)));
  body += groups.filter((g) => rowsOf(g).length).map((g) => ctx.group(`rd:${r.rollupId || r.id}:${g.key}`, groupTitle({ ...g, kind: 'lifecycle' }, ctx), rowsOf(g), {
    count: g.count ?? rowsOf(g).length, limit: 200, startClosed: g.key === 'done' || g.key === 'canceled',
    renderRow: (row) => rowHTML(row, ctx, { reason: row.lifecycle?.blocked ? 'blockers' : 'none' }),
  })).join('');
  return { html: ctx.topbar(`${crumbsBase}<span class="sep">›</span><span class="ttl">${esc(name)}</span>`) + ctx.banner() + scroller(body) };
}


// ---------------------------------------------------------------- ontology explorer
// What Plug records: record types, their fields, and the workflow their
// statuses follow. The compiled model (view.ontologies) is the source; older
// compilers fall back to reading the ontology nodes in the domain graph.
// Identical ontologies collapse into one shape that names the scopes sharing it.
const refsOf = (v) => [].concat(v ?? []).map(refId).filter(Boolean);
const LANES = [
  { key: 'todo', label: 'Not started', cats: ['triage', 'backlog', 'unstarted', 'active', 'open', 'todo'] },
  { key: 'working', label: 'In progress', cats: ['started', 'wip', 'in_progress'] },
  { key: 'done', label: 'Done', cats: ['completed', 'done', 'closed'] },
  { key: 'canceled', label: 'Canceled', cats: ['canceled', 'cancelled'] },
  { key: 'frozen', label: 'Deferred', cats: ['frozen', 'deferred'] },
];
const laneOf = (category) => LANES.find((l) => l.cats.includes(String(category || '').toLowerCase())) || null;
// DOM ids derived from the ontology's stable IDs, so headings and regions keep
// their identity across renders.
const stableKey = (s) => { let h = 2166136261; for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return (h >>> 0).toString(36); };
const label = (x) => cap(human(localName(String(x ?? ''))));

// Scope declarations arrive as maps keyed by selector or relation name.
const declEntries = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v) : [])
  .map(([name, spec]) => ({ name: String(name), ...(spec && typeof spec === 'object' ? spec : {}) }))
  .sort((a, b) => a.name.localeCompare(b.name));
function compiledOntologies(list) {
  return list.map((o) => {
    const statusByName = new Map((o.statuses || []).map((st) => [String(st.name), st]));
    const workflows = new Map((o.workflows || []).map((w) => [w.id, {
      id: w.id, name: String(w.name ?? localName(w.id)), initial: w.initial ?? null, slots: w.slots ?? null,
      statuses: [].concat(w.statuses || []).map((n) => { const st = statusByName.get(String(n?.name ?? n)) || {}; return { id: st.id || `${w.id}#${n}`, name: String(n?.name ?? n), category: String(st.category || ''), outcome: st.outcome ?? null }; }),
      transitions: [].concat(w.transitions || []).map((t, i) => ({ id: t.id || `${w.id}#t${i}`, from: [].concat(t.from ?? []).map(String), to: String(t.to ?? '') })),
    }]));
    return {
      id: o.id, scopeId: o.scopeId ?? null, scopeName: o.scopeName ?? null, raw: o,
      scopeError: o.scopeError ?? null, unresolved: [].concat(o.unresolved || []),
      edgeKinds: [].concat(o.edgeKinds || []).map((e) => String(e?.name ?? localName(e?.id ?? e))),
      statuses: [].concat(o.statuses || []).map((st) => ({ name: String(st.name), category: String(st.category || ''), archived: st.archived === true })),
      scopeTypes: declEntries(o.scopeTypes), scopeRelations: declEntries(o.scopeRelations),
      types: [].concat(o.types || []).map((t) => ({
        id: t.id, name: String(t.name ?? localName(t.id)), workflow: workflows.get(t.workflowId) || null, workflowRef: t.workflowId ?? null,
        flags: { archived: t.archived === true, degraded: t.degraded === true, notReady: t.readyEligible === false },
        fields: [].concat(t.fields || []).map((f) => ({ id: f.id, name: String(f.name ?? localName(f.id)), label: f.label ?? null, datatype: f.datatype == null ? null : String(f.datatype), required: f.required === true, values: [].concat(f.values ?? []).map((v) => String(refId(v) ?? v)), targets: [].concat(f.targetTypes ?? []).map((x) => String(x?.name ?? refId(x) ?? x)) })),
      })),
    };
  });
}
// Older compilers: read pl:Ontology rows (or, in a scope, the scope's own
// ontology) straight from the graph.
function graphOntologies(view, ctx) {
  const node = (id) => ctx.index.byId.get(id);
  let rows = rowsOf(view).map((r) => (r.node && r.node['@id'] ? r.node : node(r.id))).filter(Boolean);
  if (ctx.scopeId && !rows.length) rows = ctx.index.nodes.filter((n) => [].concat(n['@type'] || []).some((t) => /(^|[:#/])Ontology$/.test(String(t))) && refId(n['pl:scope']) === ctx.scopeId);
  return rows.map((o) => {
    const scopeId = refId(o['pl:scope']);
    const statusOf = (id) => { const st = node(id); return st ? { id, name: String(st['pl:name']), category: String(st['pl:category'] || ''), outcome: st['pl:outcome'] ?? null } : null; };
    return {
      id: o['@id'], scopeId, scopeName: facts(node(scopeId))?.title || null, raw: null, scopeError: null, unresolved: [], edgeKinds: [], statuses: [], scopeTypes: [], scopeRelations: [],
      types: refsOf(o['pl:nodeTypes']).map(node).filter(Boolean).map((t) => {
        const w = node(refId(t['pl:workflow']));
        return {
          id: t['@id'], name: String(t['pl:name'] || localName(t['@id'])), flags: {},
          fields: refsOf(t['pl:fields']).map(node).filter(Boolean).map((f) => ({ id: f['@id'], name: String(f['pl:name'] || localName(f['@id'])), label: null, datatype: f['pl:datatype'] == null ? null : String(f['pl:datatype']), required: f['pl:required'] === true, values: [].concat(f['pl:values'] ?? []).map((v) => String(refId(v) ?? v)), targets: [].concat(f['pl:targetTypes'] ?? []).map((x) => String(node(refId(x))?.['pl:name'] ?? refId(x) ?? x)) })),
          workflow: w ? { id: w['@id'], name: String(w['pl:name'] || localName(w['@id'])), initial: w['pl:initial'] ?? null, slots: w['pl:slots'] ?? null, statuses: refsOf(w['pl:statuses']).map(statusOf).filter(Boolean), transitions: refsOf(w['pl:transitions']).map(node).filter(Boolean).map((x) => ({ id: x['@id'], from: [].concat(x['pl:from'] ?? []).map(String), to: String(x['pl:to'] ?? '') })) } : null,
        };
      }),
    };
  });
}
// What makes two ontologies the same, ignoring their per-scope IDs.
function shapeSignature(o) {
  return JSON.stringify([o.scopeTypes, o.scopeRelations]) + JSON.stringify([o.scopeError, o.unresolved.map((u) => [u.field, u.id]).sort(), o.edgeKinds.slice().sort(), o.statuses.map((st) => [st.name, st.category, st.archived]).sort(), o.types.map((t) => [t.flags])]) + JSON.stringify(o.types.map((t) => [t.name, t.fields.map((f) => [f.name, f.label, f.datatype, f.required, f.values, f.targets]).sort(),
    t.workflow && [t.workflow.name, t.workflow.initial, t.workflow.slots, t.workflow.statuses.map((st) => [st.name, st.category, st.outcome]).sort(), t.workflow.transitions.map((x) => [x.from.slice().sort(), x.to]).sort()]]).sort());
}

// How many of something: "exactly 1", "at most 1", "at least 2".
function cardinality(c) {
  const min = Number.isSafeInteger(c?.min) ? c.min : 0, max = Number.isSafeInteger(c?.max) ? c.max : null;
  if (max === min) return `exactly ${fmtN(min)}`;
  if (max == null) return min ? `at least ${fmtN(min)}` : 'any number';
  return min ? `${fmtN(min)} to ${fmtN(max)}` : `at most ${fmtN(max)}`;
}
// Which scopes exist and how records belong to them, in plain words.
function scopingSection(o, key) {
  if (!o.scopeTypes.length && !o.scopeRelations.length) return '';
  const names = (xs) => [].concat(xs || []).map((x) => esc(label(x))).join(', ') || '<span class="muted">nothing declared</span>';
  const kinds = o.scopeTypes.map((t) => {
    const cats = [].concat(t.active?.status_categories || []).map((c) => esc(human(String(c))));
    return `<li class="onto-trans" data-scope-type="${esc(t.name)}"><span class="chip">${esc(label(t.name))}</span><span class="muted">${t.node_type && t.node_type !== t.name ? `${esc(label(t.node_type))} nodes, ` : ''}selected as</span> <code>--scope ${esc(t.name)}/&lt;id&gt;</code>${cats.length ? `<span class="muted">· open while</span> ${cats.join(', ')}` : ''}${t.archived ? '<span class="muted">· archived</span>' : ''}</li>`;
  });
  const rels = o.scopeRelations.map((r) => {
    const m = r.membership || {};
    const pair = (p) => `${esc(String(p.property))} = ${esc(String(p.equals))}`;
    const preds = [].concat(m.predicates || []).filter((p) => p?.property).map((p) => `${cardinality(p)} with ${pair(p)}`);
    const home = m.overlay?.property ? `home is the one with ${pair(m.overlay)}` : '';
    const declared = m.active && (Number.isSafeInteger(m.active.min) || Number.isSafeInteger(m.active.max));
    const rules = [declared ? `${cardinality(m.active)} per record` : '', ...preds, home, m.allow_nested_scopes ? 'nested projects allowed' : 'no nesting'].filter(Boolean);
    return `<li class="onto-trans" data-scope-relation="${esc(r.name)}"><span class="chip">${esc(label(r.name))}</span>${names(r.source_types)}<span class="ot-arrow" aria-label="belong to">→</span>${names(r.target_scope_types)}<span class="muted">${r.edge_kind ? ` via <code>${esc(String(r.edge_kind))}</code> edges` : ''} · ${rules.join(' · ')}</span>${r.archived ? '<span class="muted">· archived</span>' : ''}</li>`;
  });
  const count = [o.scopeTypes.length ? plural(o.scopeTypes.length, 'scope type') : '', o.scopeRelations.length ? plural(o.scopeRelations.length, 'relation') : ''].filter(Boolean).join(' · ');
  return `<section aria-labelledby="onto-${key}-scoping"><h2 class="section-h" id="onto-${key}-scoping">Scoping<span class="c">${count}</span><span class="r"><span class="r-desc">How records belong to projects</span></span></h2><ul class="panel onto-moves">${[...kinds, ...rels].join('')}</ul></section>`;
}
function renderOntology(view, ctx, header) {
  const all = Array.isArray(view.ontologies) ? compiledOntologies(view.ontologies) : graphOntologies(view, ctx);
  const nameOf = (o) => o.scopeName || facts(ctx.index.byId.get(o.scopeId))?.title || localName(o.scopeId || o.id);
  if (!all.length) return { html: header({ count: 0 }) + subbar(view, ctx) + scroller(ctx.empty('ontology', 'No ontology', 'Plug returned no ontology for this scope.')) };
  // Shapes: identical ontologies together, the most widely shared first.
  const bySig = new Map();
  for (const o of all) { const sig = shapeSignature(o); if (!bySig.has(sig)) bySig.set(sig, []); bySig.get(sig).push(o); }
  const shapes = [...bySig.values()].sort((a, b) => b.length - a.length || nameOf(a[0]).localeCompare(nameOf(b[0])));
  // Legacy bookmarks select their scope. Workspace views group identical projections.
  const pinned = ctx.scopeId ? all.find((o) => o.scopeId === ctx.scopeId) : null;
  const si = Math.min(Math.max(0, Number(ctx.prefs?.ontologyShape) || 0), shapes.length - 1);
  const members = pinned ? [pinned] : shapes[si];
  const shown = members[0];
  const inScope = new Set(members.map((o) => o.scopeId).filter(Boolean));
  // Live counts: records of each type, and per status of each type, in scope.
  // Records match a type by their native pl:typeKey when they carry one (the
  // adapter can coerce custom types to pl:Issue); older records fall back to
  // their @type. A catalog that belongs to no scope has no records to count.
  const counted = inScope.size > 0;
  const perType = new Map(), perStatus = new Map();
  const exact = new Map(shown.types.map((t) => [t.name, t.name.toLowerCase()]));
  const loose = new Map(shown.types.map((t) => [t.name.toLowerCase(), t.name.toLowerCase()]));
  for (const n of counted ? ctx.index.nodes : []) {
    const f = facts(n);
    // A shared typed record contributes once to the displayed set of scopes.
    const member = ctx.index.typed ? scopeMemberships(n, ctx.index).some(edge => inScope.has(edge.target)) : inScope.has(f?.scope);
    if (!member) continue;
    const native = n['pl:typeKey'] ?? n['pl:fields']?.typeKey;
    const t = native != null ? exact.get(String(native))
      : [].concat(n['@type'] || []).map((x) => loose.get(String(x).split(/[#:/]/).pop().toLowerCase())).find(Boolean);
    if (!t) continue;
    perType.set(t, (perType.get(t) || 0) + 1);
    const m = perStatus.get(t) || new Map(); m.set(String(f.status), (m.get(String(f.status)) || 0) + 1); perStatus.set(t, m);
  }
  const recordsOf = (t) => perType.get(t.name.toLowerCase()) || 0;
  const types = [...shown.types].sort((a, b) => recordsOf(b) - recordsOf(a) || a.name.localeCompare(b.name));
  const type = types.find((t) => t.name === ctx.prefs?.ontologyType) || types[0];

  // Pre-G reports are scoped projections, so do not label one of them the universal base.
  let variant = '';
  if (!pinned && shapes.length > 1) {
    const choices = shapes.map((group, i) => `<option value="${i}" ${i === si ? 'selected' : ''}>${esc(group.map(nameOf).join(', '))}</option>`);
    variant = `<label class="schema-variant">Schema variant <select class="select" data-pref-select="ontologyShape">${choices.join('')}</select></label>`;
  }
  const doc = {
    types: Object.fromEntries(types.map(t => [t.name, { name: label(t.name) }])),
    edge_kinds: Object.fromEntries(shown.edgeKinds.map(k => [k, {}])),
    scope_types: Object.fromEntries(shown.scopeTypes.map(s => [s.name, s])),
    scope_relations: Object.fromEntries(shown.scopeRelations.map(r => [r.name, r])),
  };
  const key = stableKey(shown.id);
  const cards = types.map((t) => {
    const on = t === type;
    const flags = [t.flags?.archived && 'Archived', t.flags?.degraded && 'Degraded', t.flags?.notReady && 'Not ready-eligible'].filter(Boolean).map((x) => `<span class="os-tag">${x}</span>`).join('');
    const meta = [counted ? plural(recordsOf(t), 'record') : null, plural(t.fields.length, 'field'), t.workflow ? `workflow <b>${esc(t.workflow.name)}</b>` : t.workflowRef ? `workflow <b>${esc(localName(t.workflowRef))}</b> <span class="t-blocked">unresolved</span>` : null].filter(Boolean).join(' · ');
    return `<button class="onto-type${on ? ' on' : ''}" data-pref="ontologyType" data-val="${esc(t.name)}" aria-pressed="${on}" aria-controls="onto-${key}-detail"><span class="ot-name">${esc(label(t.name))}${flags}</span><span class="ot-meta">${meta}</span></button>`;
  }).join('');
  const incomplete = shown.scopeError || shown.unresolved.length;
  const missing = shown.unresolved.slice(0, 5).map((u) => `<li><code>${esc(u.field)}</code> on <code>${esc(localName(u.ownerId))}</code>${u.id ? `: <code>${esc(localName(u.id))}</code>` : ''}</li>`).join('');
  const notice = incomplete ? `<div class="callout onto-incomplete" role="status">${icon('warning')}<div><b>This ontology is incomplete.</b> ${shown.scopeError ? `Its project reported an error: ${esc(shown.scopeError)}. ` : ''}${shown.unresolved.length ? `${plural(shown.unresolved.length, 'declaration')} could not be resolved, so the sections below may be missing types, fields, statuses or rules.${missing ? `<ul>${missing}</ul>` : ''}${shown.unresolved.length > 5 ? `<p class="muted">+${shown.unresolved.length - 5} more in the published declarations below.</p>` : ''}` : 'What is shown may be partial.'}</div></div>` : '';
  let body = `<div class="overview onto" data-ontology="${esc(shown.id)}">${notice}${variant}${relationshipMap(doc, type?.name)}<section aria-labelledby="onto-${key}-types"><h2 class="section-h" id="onto-${key}-types">Record types<span class="c">${fmtN(types.length)}</span></h2><div class="onto-types" role="group" aria-label="Record types">${cards}</div></section>`;
  if (type) {
    const tk = stableKey(type.id || type.name);
    const counts = perStatus.get(type.name.toLowerCase()) || new Map();
    const fieldRow = (f) => {
      const extra = f.values.length ? f.values.slice(0, 8).map((v) => `<span class="chip">${esc(v)}</span>`).join('') + (f.values.length > 8 ? `<span class="muted">+${f.values.length - 8}</span>` : '')
        : f.targets.length ? `<span class="muted">→</span> ${f.targets.map((x) => `<span class="chip">${esc(label(x))}</span>`).join('')}` : '';
      const named = f.label && f.label !== f.name ? ` <span class="muted">${esc(f.label)}</span>` : '';
      return `<div class="onto-field" role="row" data-field="${esc(f.id || f.name)}"><span class="of-name" role="cell">${esc(f.name)}${f.required ? '<span class="of-req" title="Required" aria-label="required">*</span>' : ''}${named}</span><span class="of-type" role="cell">${f.datatype ? esc(f.datatype) : '<span class="muted">untyped</span>'}</span><span class="of-extra" role="cell">${extra}</span></div>`;
    };
    body += `<div id="onto-${key}-detail" class="onto-detail" data-type="${esc(type.id || type.name)}">`;
    body += `<section aria-labelledby="onto-${tk}-fields"><h2 class="section-h" id="onto-${tk}-fields">${esc(label(type.name))} fields<span class="c">${fmtN(type.fields.length)}</span></h2><div class="panel onto-fields" role="table" aria-labelledby="onto-${tk}-fields">${type.fields.map(fieldRow).join('') || `<div class="group-empty">${shown.unresolved.some((u) => u.ownerId === type.id && u.field === 'fields') ? 'This type’s fields could not be resolved; see the published declarations below.' : incomplete ? 'No fields resolved. This ontology is incomplete, so fields may be missing.' : 'This type publishes no fields.'}</div>`}${type.fields.length && shown.unresolved.some((u) => u.ownerId === type.id && u.field === 'fields') ? '<div class="group-empty">Some fields could not be resolved; see the published declarations below.</div>' : ''}</div></section>`;
    const w = type.workflow;
    if (w) {
      const byLane = new Map(); const other = [];
      for (const st of w.statuses) { const l = laneOf(st.category); if (l) { if (!byLane.has(l.key)) byLane.set(l.key, []); byLane.get(l.key).push(st); } else other.push(st); }
      const lanes = [...LANES.filter((l) => byLane.has(l.key)).map((l) => [l, byLane.get(l.key)]), ...(other.length ? [[{ key: 'other', label: 'Other' }, other]] : [])];
      const pill = (st) => {
        const l = laneOf(st.category); const n = counted ? counts.get(st.name) || 0 : 0;
        const tags = `${st.name === w.initial ? '<span class="os-tag" title="New records start here">Start</span>' : ''}${st.outcome ? `<span class="os-tag" title="Outcome">${esc(human(st.outcome))}</span>` : ''}`;
        return `<li class="onto-status" data-status="${esc(st.id || st.name)}" title="${esc(`${st.name}: category ${st.category || 'none'}`)}">${statusIcon({ cls: l?.key || 'todo', status: st.name }, false)}<span class="os-name">${esc(human(st.name))}</span>${tags}<span class="os-n tnum" aria-label="${plural(n, 'record')}">${n ? fmtN(n) : ''}</span></li>`;
      };
      const slots = w.slots && typeof w.slots === 'object' ? (Array.isArray(w.slots) ? w.slots.map((x) => esc(human(String(x?.name ?? x)))).join(', ') : Object.entries(w.slots).map(([k, v]) => `${esc(human(k))} → ${esc(human(String(v?.name ?? v)))}`).join(' · ')) : '';
      body += `<section aria-labelledby="onto-${tk}-workflow"><h2 class="section-h" id="onto-${tk}-workflow">Workflow<span class="c">${esc(w.name)} · ${plural(w.statuses.length, 'status', 'statuses')}</span>${counted ? `<span class="r"><span class="r-desc">Counts are current ${esc(human(type.name).toLowerCase())} records</span></span>` : ''}</h2>${slots ? `<p class="note-line onto-slots">Slots: ${slots}</p>` : ''}<div class="onto-lanes">${lanes.map(([l, ss]) => { const lk = `onto-${tk}-lane-${l.key}`; return `<section class="onto-lane" aria-labelledby="${lk}"><h3 id="${lk}">${esc(l.label)}</h3><ul>${ss.map(pill).join('')}</ul></section>`; }).join('')}</div></section>`;
      const rank = (name) => { const st = w.statuses.find((x) => x.name === name); const i = LANES.indexOf(laneOf(st?.category)); return i < 0 ? LANES.length : i; };
      const moves = [...w.transitions].sort((a, b) => rank(a.to) - rank(b.to) || a.to.localeCompare(b.to) || a.from.join().localeCompare(b.from.join()));
      const st = (name) => { const s0 = w.statuses.find((x) => x.name === name); return `<span class="onto-st">${statusIcon({ cls: laneOf(s0?.category)?.key || 'todo', status: name }, false)}${esc(human(name))}</span>`; };
      body += `<section aria-labelledby="onto-${tk}-moves"><h2 class="section-h" id="onto-${tk}-moves">Transitions<span class="c">${fmtN(moves.length)}</span><span class="r"><span class="r-desc">Published rules; guards may still apply</span></span></h2><ul class="panel onto-moves">${moves.map((x) => `<li class="onto-trans" data-transition="${esc(x.id)}">${x.from.length ? `<span class="muted">From</span> ${x.from.map(st).join('<span class="muted">,</span> ')}` : '<span class="muted">From any other status</span>'}<span class="ot-arrow" aria-label="to">→</span>${x.to ? st(x.to) : '<span class="muted">no target published</span>'}</li>`).join('') || `<li class="group-empty">${incomplete ? 'No transition rules resolved. This ontology is incomplete.' : 'This workflow publishes no transition rules.'}</li>`}</ul></section>`;
    }
    body += '</div>';
  }
  body += scopingSection(shown, key);
  const used = new Set(shown.types.flatMap((t) => (t.workflow?.statuses || []).map((st) => st.name)));
  const standalone = shown.statuses.filter((st) => !used.has(st.name));
  if (standalone.length || shown.edgeKinds.length) {
    body += `<section aria-labelledby="onto-${key}-more"><h2 class="section-h" id="onto-${key}-more">Also declared</h2><div class="panel onto-more">${standalone.length ? `<div class="onto-trans"><span class="muted">Statuses no workflow uses</span> ${standalone.map((st) => `<span class="chip">${esc(human(st.name))}${st.archived ? ' · archived' : ''}</span>`).join('')}</div>` : ''}${shown.edgeKinds.length ? `<div class="onto-trans"><span class="muted">Edge kinds</span> ${shown.edgeKinds.map((e) => `<span class="chip">${esc(human(e))}</span>`).join('')}</div>` : ''}</div></section>`;
  }
  // Everything the scope publishes, verbatim (escaped), for what the sections
  // above summarise or leave out: flags, long lists, unresolved references.
  const published = shown.raw ?? { id: shown.id, scopeId: shown.scopeId, types: shown.types.map(({ workflow, ...t }) => ({ ...t, workflowId: workflow?.id ?? null })) };
  body += `<details class="onto-raw"><summary>Published declarations · ${esc(nameOf(shown))}${members.length > 1 ? ` <span class="muted">(identical for all ${fmtN(members.length)} projects shown)</span>` : ''}${incomplete ? ' <span class="t-blocked">incomplete</span>' : ''}</summary><pre tabindex="0">${esc(JSON.stringify(published, null, 2))}</pre></details>`;
  body += '</div>';
  return { html: header({ count: plural(types.length, 'type') }) + scroller(body) };
}
