# View models for the console presentation

The compiler takes a domain document from `GET /api/graph` and a UI document from `GET /api/ui`. It returns ordinary JavaScript objects. A renderer uses node IDs for links, semantic widget names for cells, and the compiled row sets for both lists and counts. Examples below show the relevant fields of each object.

## Choosing a compiler entry point

```js
import { compileWorkspace, compileScoped } from '../static/model/compiler.js';

const params = { me: 'alice', groupBy: 'status' };
const workspace = compileWorkspace(domain, ui, params);
const inbox = workspace.views['needs-you'];
const scopeId = selectedNode['@id'];
const scoped = compileScoped(domain, ui, {
  pageId: 'ui:page/project',
  currentNode: scopeId,
  params
});
const overview = scoped.nodePageModels[0];
```

| Call | Renderable results |
| --- | --- |
| `compileWorkspace(domain, ui, params)` | All workspace-scope views, including their rows, cells, groups, sections and layout-specific data. `nodePageModels` is empty. `manifest.nodePages` contains page *declarations* for choosing a route. |
| `compileScoped(domain, ui, {viewId, currentNode, params})` | One view, evaluated against the selected node's scope. A reference to an unscoped workspace view can reuse the workspace result when `currentNode` is omitted. |
| `compileScoped(domain, ui, {pageId, currentNode, params})` | One node page. Its `views` array contains the child views declared by that page. |
| `compileScoped(domain, ui, {rollupId, params})` | The bookmarked rollup in `rollupDetail`, including its scope and member rows. Optional `viewId` and `currentNode` constrain the lookup. |
| `compileGraph(domain, ui, params)` / `compileManifest` | Compatibility entry point that also evaluates embedded declarations and returns page models. The browser can use the two calls above to avoid evaluating other routes. |

Select one route in a `compileScoped` call. A selected node can be its opaque ID or a graph object bearing that ID. Both workspace and scoped results expose `manifest`, `viewModels`, `views` keyed by the view's short `id`, `nodePageModels`, `nodePages` keyed by the page's full ID, and `configErrors` (alias `errors`). **A scoped result keeps the workspace sidebar and its workspace counts.** Render the selected view, node page or rollup detail. For an unknown selection, show the returned error.

The pair of immutable domain and UI objects identifies a revision. The compiler builds indexes and captures a default clock on first use of that pair. Parameter defaults first read the domain envelope field named by `ui:domainField`, then fall back to `ui:default` when that value is null or missing. Omitting `me` uses the default resolved from `pl:me`. A supplied `me` (including null or an empty string) overrides it. Arbitrary named preferences can override their defaults in the same way. An explicit ISO `now` overrides the clock for reproducible date filters, stalling and closure projections. The latest workspace result is memoized for the complete resolved preference set. A different preference value or explicit clock triggers reevaluation. Loading a new graph or configuration means passing a new object. `manifest.params` contains the resolved parameters, and `manifest.generatedAt` is the evaluation clock.

## Navigation, freshness and counts

`manifest.workspace` contains the workspace `id`, `title` and `defaultView`. On initial navigation without a route, resolve the full `defaultView` ID (for example `ui:view/incidents`) to its compiled workspace view. An omitted default is represented by null.

`manifest.sidebar` contains nav item declarations. Each has an `id` and can specify `title`, `icon`, `view`, `alternateViews`, `href`, `hrefTemplate`, `nodePage`, `titleField` and `count`. `manifest.sidebarSections` contains `{id, title, items, dynamic, sourceTypes}`. Resolve the section's ordered item IDs against the sidebar. A dynamic section expands its nav template for matching domain nodes.

`manifest.freshness` is the graph's `pl:freshness` or null. Compiled workspace views, scoped views and pages expose freshness. The adapter supplies the latest available `status`, `lastCheckAt`, `lastOkAt`, `error`, `errorSince`, `restored` and `bootId`. The stream heartbeat separately describes connection health between changes. Use a stale last-good result with its timestamp. An unavailable source, absent timestamp or invalid config cannot establish that a query has zero matches.

Every `ui:Count` becomes `{id, view, section, kind, label, filter, value, configErrors}` in `manifest.counts`. `view` and `section` are normalized IDs. A rows declaration counts a whole result, a named section or matching rows. An unread declaration leaves `value` null for the local read-marker calculation. A section hidden by its parameter contributes zero. A misspelled view, section or filter field adds a global configuration error with the count ID and path. Its badge value is null, and the view remains available. For example, Needs you counts its first section in navigation while the open view also includes other sections.

## List, rows and cells

```json
{
  "id": "ready", "@id": "ui/view/ready", "title": "Ready to start",
  "layout": "list", "count": 1, "visibleCount": 1, "countKind": "rows", "countValue": 1,
  "columns": [{"field":"pl:fields.title","widget":"title","label":"Title"}],
  "rows": [{
    "id": "plug://legacy/i-1", "type": "Issue", "node": {"@id":"plug://legacy/i-1","@type":"pl:Issue"},
    "lifecycle": {"lifecycle":"todo","terminal":false,"blocked":false,"effectiveBlockers":[],"holdingUp":[]},
    "reason": "parent",
    "cells": [{"field":"pl:fields.title","widget":"title","label":"Title","raw":"Audit aliases","display":"Audit aliases","tone":null}]
  }]
}
```

Common view members also include `sourceTypes`, `scope`, `description`, `reason`, `params`, `freshness`, `empty`, `sections`, `groups`, `groupOptions`, `hiddenCounts`, `countSection`, `tile`, `opens` and `configErrors`. For lists, `visibleCount` counts distinct visible records after filters and section assignment. `count` can use a declared section or filter. For the number of rows in one section or group, use that section's or group's `count`.

A cell retains the raw typed value and a display string. An absent raw value can be `undefined`. Choose the widget from the column override, matching `ui:FieldPresentation`, or the default `text`. The default graph uses `text`, `identity`, `title`, `status`, `priority`, `labels`, `scope`, `node-ref`, `date`, `markdown`, `person`, `progress`, `blockers`, `count` and `kind`. Custom widgets receive the same fields. Escape text during rendering and pass markdown through the console's safe Markdown renderer.

Lifecycle values are `todo`, `working`, `blocked`, `deferred`, `done` and `canceled`. Separate flags preserve overlapping facts such as recorded work and an effective blocker. `effectiveBlockers` holds incoming effective edges and `holdingUp` holds outgoing effective edges. Normalized edge entries include `id`, `source`, `target`, `relation`, `properties`, `archived` and `derived`. A positive `blockedHidden` can establish an effective block even when there is no visible blocker node. `markedBlocked` is the adapter’s explicit flag for a legacy blocked status requiring attention. A row may have this flag and no effective edges.

## Exclusive sections

```json
{
  "id":"ui/view/needs-you/waiting-on-me","title":"Waiting on you",
  "description":"Labelled waiting:alice in Plug","count":1,"exclusive":true,
  "reason":null,"hiddenCounts":{},"limit":null,"collapsed":false,"rows":[{"id":"plug://legacy/i-1","reason":null}]
}
```

Each exclusive section claims its members before later exclusive sections run. A section may define its own sort and a required parameter. Section title/description templates may interpolate a parameter and supply a fallback. A row's `reason` comes from the first matching `ui:reasonBy` rule, followed by the declaration's `ui:reason` default. A section's resolved reason can override the view's. In the default UI, moving and stalled rows in In progress carry `owner`, the blocked section carries `blockers`, and a cleanup row with a marked status and no effective blocker carries `marked-blocked`. Waiting on you leaves the token null for the ordinary row treatment. `none` explicitly suppresses a reason line.

For an ordered section, `limit` is the suggested initial number of displayed rows and `collapsed` is its initial disclosure state. Both come from the section’s `ui:limit` and `ui:collapsed` declarations. The model includes all matching rows and the full count regardless of either display preference.

`view.headerSections` is null when the configuration leaves the summary to the renderer. Otherwise it lists `{id, title, count}` in section order. A section declaring `ui:summary: "always"` appears even when empty. A section declaring `"nonempty"` appears when its count is positive.

## Grouped list and board

Both layouts return groups with `key`, `label`, `count`, `nodes` and `rows`. A relation group also carries its target `node` when available. Resolve relations using the opaque group key. A label may change while the key identifies the same scope. The compiler normalizes `ui:groupedList` to `grouped`.

```json
{"layout":"grouped","groupOptions":[{"value":"status","label":"Status"}],"groups":[{"key":"working","label":"working","count":1,"nodes":[{"@id":"plug://legacy/i-1"}],"rows":[{"id":"plug://legacy/i-1"}]}]}
```

In a board, a group is one column. The same filtered and sorted row models supply the cards.

```json
{"layout":"board","groups":[{"key":"critical","label":"critical","count":1,"nodes":[{"@id":"pl:incident/INC-101"}],"rows":[{"id":"pl:incident/INC-101"}]}]}
```

Render the selector from `groupOptions` (`{value,label}`). The preference key is `groupParameter`. `groupValue` is the resolved canonical selection after alias and default handling. Fixed grouping has null `groupParameter` and `groupValue`, with no selectable options. `groupKind` and each group's `kind` describe the grouping as `field`, `lifecycle`, `label-namespace`, `relation` or null. All issues declares lifecycle, priority, parent and workspace-only project grouping, plus discovered label namespaces. `hidden` comes from `ui:hideFilters` and reports the actual number excluded per active rule, e.g. `{"done":12,"deferred":4}`. The default `done` rule covers both terminal lifecycle values. Enabling `showDone` makes that rule's count zero. `hiddenCounts` separately reports explicitly declared tallies, such as urgent deferred blockers.

## Bottleneck

```json
{
  "layout":"bottleneck","count":1,
  "groups":[{"key":"plug://legacy/i-2","label":"Review plan","node":{"@id":"plug://legacy/i-2"},
    "description":null,"downstream":3,"direct":1,"blockerBlocked":false,"count":1,
    "rows":[{"id":"plug://legacy/i-1"}]}]
}
```

`direct` counts members of this group. `downstream` counts transitive dependents. The default graph ranks groups by downstream count, direct count, blocker priority and ID. The model’s `bottleneck` describes the chosen relation, traversal direction and normalized sort rules. A custom ontology can provide its own ordering. A blocked row with two effective blockers can occur in both groups. Use the view count for distinct records. Incoming effective-blocker views can expose the synthetic `hidden-blocker` and `marked-blocked` groups with `node: null`.

## Rollup

```json
{
  "layout":"rollup","count":1,"activeCount":1,
  "rollups":[{
    "id":"plug://legacy/m1","rollupId":"rollup:ui%2Fview%2Fmilestones||plug%3A%2F%2Flegacy%2Fproject%2F8cb4|label|m1",
    "kind":"milestone","title":"M1 · Delivery","label":"m1","labelKey":"m1","legacyKey":"label:m1","node":{"@id":"plug://legacy/m1"},
    "header":"plug://legacy/m1","scopeNode":"plug://legacy/project/8cb4","due":null,
    "children":["plug://legacy/i-1","plug://legacy/i-2"],"total":2,
    "counts":{"done":1,"canceled":0,"working":0,"blocked":0,"todo":1,"frozen":0},
    "done":1,"canceled":0,"working":0,"blocked":0,"todo":1,"frozen":0,"completed":1,
    "progress":0.5,"externalBlockers":[],"blockers":[],"closed14":1,"pace":null,
    "active":true,"closed":false,"headerCanceled":false
  }]
}
```

Each rollup represents a label bucket or a parent and its children. For the default milestone convention, a header marked by its kind or label can match the start of a milestone name. The match uses a numeric boundary so M1 and M10 remain distinct. The member list combines labeled members and children, deduplicates by ID and excludes the header. A headerless bucket has `header: null`, `node: null` and a generated `id`. Use the opaque `rollupId` on every row to open its detail. Encode the entire ID once when placing it in a URL segment. `title` is the display title. `labelKey` is the lowercase namespace value, or null for a parent without a label bucket. `legacyKey` supports older parent/label routes. A label such as `milestone:M4` identifies the same bucket as `milestone:m4` within one scope. Native milestone nodes can supply the header even when they have no namespace label.

`progress` is done divided by total minus canceled, or null for a zero denominator. `closed14` is the number done within fourteen days. With at least three recent closures and outstanding work, `pace` estimates **weeks** to finish at that rate. `due` is the recorded date. `externalBlockers` (alias `blockers`) contains `{id,count,node}` entries for effective blockers outside the rollup. `rollups` retains all entries, `activeCount` counts active entries, and `count` follows the active/all choice.

A detail request resolves from the ID alone, including after a fresh page load. The detail carries all summary properties and the original summary in `rollupDetail.rollup`. Its `rows` use the same row model as a list, with columns and sort supplied by the rollup's `ui:memberView`. Its nonempty lifecycle `groups` contain `{key,label,count,rows}`. A scoped bookmark retains the member set of that view and scope. An unknown ID or conflicting view reports `unknown_rollup`.

```js
const chosen = workspace.views.milestones.rollups[0];
const { rollupDetail, configErrors } = compileScoped(domain, ui, {
  rollupId: chosen.rollupId, params
});
if (rollupDetail) {
  const { rollup, rows, groups } = rollupDetail;
  // A populated group might have {key: 'done', label: 'Done', count: 1, rows: [row]}.
}
```

## Collection panel

A view can display an independent collection alongside its ledger rows. `collectionPanel` is null when the view omits the declaration. Otherwise its rows refer to source scopes by immutable ID. The In progress panel contains the session's reported display name and an array of work IDs.

```json
{"collectionPanel":{"title":"Live sessions","complete":false,
 "rows":[{"scopeNode":"plug://legacy/project/8cb4","title":"Jane","detail":["i-17"]}],
 "emptyText":"No agent is reporting a live session to Plug right now.",
 "unknownText":"Live sessions could not be checked for every project."}}
```

Display the rows even when another scope was unavailable. Use `unknownText` whenever `complete` is false. Use `emptyText` only when `complete` is true and `rows` is empty. An unavailable, stale or restored graph yields an incomplete panel with no live rows. The parent view's counts refer to ledger rows.

## Feed

```json
{
  "layout":"feed",
  "rawEvents":[
    {"id":"e2","kind":"comment","nodeId":"plug://legacy/i-1","time":"2026-11-29T10:30:00Z"},
    {"id":"e1","kind":"comment","nodeId":"plug://legacy/i-1","time":"2026-11-29T10:10:00Z"}
  ],
  "events":[
    {"id":"e2","kind":"comment","nodeId":"plug://legacy/i-1","time":"2026-11-29T10:30:00Z","count":2,"oldest":"2026-11-29T10:10:00Z"}
  ]
}
```

`rawEvents` is the scoped, view-filtered, normalized, newest-first list **before** applying the selected change kind or merging comments. Use it to compute unread counts and read markers. `events` contains the displayed entries after `changesKind` and comment grouping. Use `events.length` for the number of visible feed entries. Repeated comments on one node within two hours of a group's newest comment can merge. With `ui:mergeComments: false`, the project Recent changes preview uses the individual events in `rawEvents`, independent of the workspace kind selection. Each normalized event also carries `from`, `to`, `field`, `op`, `linkKind`, `text`, `who`, `canceled`, `observed`, `scopeNode` and the published `raw` change resource. A field event uses `field` for its exported key, `fieldLabel` for its human-readable label and `from` / `to` for typed values. A missing value is null. Update entries include status, field, labels, link and removal events.

## Ontology explorer

The ontology layout adds `view.ontologies`. For example, a catalog may contain the following type and field. The other declaration lists follow the same scope boundary.

```json
{
  "layout": "ontology",
  "ontologies": [{
    "id": "pl:schema/support", "scopeId": "pl:team/support", "scopeName": "Support",
    "types": [{"id": "pl:type/incident", "name": "Incident", "workflowId": null,
      "fields": [{"id": "pl:field/severity", "name": "severity", "label": null,
        "datatype": "enum", "required": true, "values": ["low", "high"], "targetTypes": []}]}],
    "statuses": [], "workflows": [], "edgeKinds": [], "unresolved": []
  }]
}
```

Workflow entries carry their initial status, named slots, status names and transitions. A transition's `from` array contains source status names. An empty array means any other status in that workflow. The console displays the published rules read-only. A catalog can also carry a scope error or unresolved references, each with its owning ID and field. The view carries publication freshness.

## Node page, tiles and relation panels

```json
{
  "id":"ui:page/project","layout":"node-page","nodeId":"plug://legacy/project/8cb4",
  "node":{"@id":"plug://legacy/project/8cb4","@type":"pl:Project"},"titleValue":"Payments",
  "fields":[{"field":"pl:fields.title","widget":"title","label":"Title","raw":"Payments","display":"Payments","nodeId":"plug://legacy/project/8cb4"}],
  "views":[
    {"id":"project-blocked","title":"Blocked","tile":true,"opens":"blocked","layout":"list","count":3},
    {"id":"project-ready","title":"Up next","tile":false,"opens":"ready","layout":"list","count":2}
  ],
  "relations":[],"actions":[],"configErrors":[],"empty":false
}
```

A node page contains typed field cells, relation declarations, resolved relations and compiled child views. Each child evaluates in the current node's scope. `tile: true` selects a count tile and `opens` gives the destination route token. For example, the project Blocked tile opens Blocked within the same project node ID. The Up next panel opens the scoped Ready list. `ui:requiresParameter` can omit a child, as the Waiting on you tile does when `me` is unset.

Read declaration labels from `relations` and linked rows from **`resolvedRelations`**. The default record page resolves Waiting on, Holding up, Sub-issues and Related. The first two panels use derived effective blockers. The semantic direction `out` on `effective-blocker` displays dependencies the record waits on. The physical edges point from blocker to blocked node.

```json
{"title":"Holding up","relation":"effective-blocker","direction":"in","count":1,"hidden":0,
 "rows":[{"id":"plug://legacy/i-1","node":{"@id":"plug://legacy/i-1"},"edge":{"source":"plug://legacy/i-2","target":"plug://legacy/i-1","relation":"blocks","derived":true}}]}
```

Every resolved panel reports numeric `hidden` and `count = rows.length + hidden`. Waiting on receives `hidden` from Plug's `blockedHidden` count. A known endpoint ID can also lack a visible node. That row remains in `rows` with its ID, original edge and `node: null`. Render an unavailable endpoint using the retained ID. When Plug supplies only a hidden count, show the count without inventing IDs.

```json
{"title":"Waiting on","relation":"effective-blocker","direction":"out","count":3,"hidden":2,
 "rows":[{"id":"plug://legacy/i-7","node":null,"edge":{"source":"plug://legacy/i-7","target":"plug://legacy/i-1","relation":"blocks","derived":true}}]}
```

The Related declaration accepts additional asserted edge resources with `ui:otherAssertedEdges` and excludes dependency, hierarchy and membership relations through `ui:excludeEdges`. This carries duplicate and custom link kinds into the same panel. Read each row's actual relation from `row.edge.relation`.

A page action has the shape `{"@id":"ui/action/future-edit","enabled":false}`. Keep that action disabled.

The issue page uses a `node-ref` widget for its parent and a `scope` widget for its scope. A JSON-LD reference in a cell retains its graph shape, e.g. `{"@id":"plug://legacy/i-7"}`, including inside an array. Resolve the referenced title through the graph index. An absent referenced node can still display its ID. The adapter may also supply a plain ID in an older graph. Filters and grouping compare the canonical ID. Relation panels traverse explicit edges.

A tile's optional `opensPrefs` contains the preference applied when opening its destination. For example, `{"opens":"changes","opensPrefs":{"changesKind":"closed"}}` selects closure events within the current project. The model returns null for an omitted declaration.

## Configuration errors

A semantic error identifies its declaration and field path, including indexes in nested rules. For example, a misspelled field in the first custom grouping option produces the following error.

```json
{"code":"unknown_field","view":"all-issues","path":"groupOptions[0].groupBy","value":"pl:fields.severtiy","message":"Unknown field pl:fields.severtiy on Issue"}
```

Other paths include `sourceType[0]`, `columns[1]`, `sections[0].filter.ui:not.ui:field`, `hideFilters[0].filter.ui:field` and `reasonBy[0].filter.ui:field`. A broken view exposes `configErrors` and may have null counts. Other valid views remain usable. Page and route errors can include `unknown_view`, `unknown_page`, `unknown_node`, `invalid_route` and `node_type_mismatch`. A malformed UI file with a previously valid version carries `ui:error`, which the compiler reports as `ui_graph_invalid`. Render the message even if stored rows or previous counts exist.

Each relation panel accepts a relation string or a panel object. An entry such as `null` produces `invalid_relation_panel` on its page, with the original index in `path` (for example, `relations[2]`). The page model includes the other panels in declaration order. Unrelated views keep their rows and counts.

[JSON-LD vocabulary and customization examples](vocabulary.md) · [Scope adapter and cutover](scope-adapter.md)
