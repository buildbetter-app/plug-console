# Plug console JSON-LD vocabulary

The console reads two same-origin documents using a local subset of JSON-LD. `GET /api/graph` serves the domain graph projected from Plug. `GET /api/ui` (alias `/api/ui-graph`) serves the UI graph from `ui/default.jsonld` or the file named by `PLUG_CONSOLE_UI`. Both use `application/ld+json`. The prefixes identify terms in an embedded context. The console resolves terms locally.

```json
{"@context":{"pl":"https://plug.dev/ontology#","ui":"https://plug.dev/ui#"}}
```

A document's `@graph` contains resources. A resource has an `@id` and an `@type`. A reference has the form `{"@id":"..."}`. Treat IDs as opaque. A display label can change independently of a typed node's identity.

## Domain terms

| Resource or property | Meaning |
| --- | --- |
| Ontology-typed node, e.g. `pl:Issue`, `pl:Gate`, `pl:Project` or `pl:Incident` | A ledger record or scope. Stored records carry the exact native type key in `pl:typeKey`. Use `pl:fields.<name>` for approved field values. The legacy adapter also supplies top-level aliases for core fields. |
| `pl:Edge` | A resource with endpoints `pl:from` and `pl:to`, relation `pl:relation`, `pl:kind`, approved public `pl:properties` and derivation/provenance. |
| `scope` relation | Membership from a node to a scope node. Today's adapter synthesizes the project and a membership with `pl:properties.home: true`. |
| `blocks`, `conditional-blocks`, `waits-for` | Stored dependency links retain provenance. Effective blocker resources have `pl:derived: true` and point from blocker to blocked record. A hidden blocker count is carried on the record as `pl:blockedHidden`. |
| `parent-child`, `related` | Hierarchy and related-item relations. Parent-child runs from parent to child. Scope membership is independent of hierarchy. |
| `pl:Ontology`, `pl:NodeType`, `pl:Field`, `pl:Status`, `pl:Workflow`, `pl:Transition` | The scope's ontology and its declarations. Fields carry datatypes and can have enum values. Statuses carry categories. Workflows describe statuses and transitions. |
| `pl:Change`, `pl:Milestone` | Read-model resources for activity and milestone membership. |
| `pl:DomainGraph` | The graph envelope includes `pl:revision`, `pl:incarnation`, `pl:version`, `pl:generatedAt`, `pl:me`, and `pl:freshness`. |

For example, this membership fact can be indexed in either direction while preserving its home property.

```json
{"@id":"plug://legacy/edge/2468","@type":"pl:Edge","pl:from":{"@id":"plug://legacy/i-1"},"pl:to":{"@id":"plug://legacy/project/8cb4"},"pl:relation":"scope","pl:properties":{"home":true},"pl:derived":true,"pl:source":"legacy.project"}
```

### Effective workflows

A `pl:Ontology` identifies its scope and references its statuses, node types and workflows. Each `pl:NodeType` points to its workflow, and each workflow references its member statuses and transitions. A transition carries `pl:from` (source status names) and `pl:to` (target status name). The public workflow can also supply `pl:initial`, named status slots and archive state. Resolve names within this ontology. Two scopes may assign different lifecycle categories to the same status spelling.

The compiler follows a record’s `pl:ontology` reference, otherwise uses the ontology of its active home scope or an unambiguous base ontology. Ready requires an eligible, active type and a nonarchived status in its assigned nonarchived workflow. A type marked degraded or `readyEligible: false` is ineligible. An active or unstarted status category can qualify, subject to blocker, template and open-child checks. Triage stays open and ineligible. Backlog and frozen are deferred. The native completed category counts as done. Transition guards play no role in Ready. An explicit false eligibility flag on the record excludes it. When the graph lacks type and workflow declarations, the adapter’s saved positive eligibility fact can supply this check.

### Referencing a node and traversing an edge

A field of type `node_ref` can hold `{"@id":"pl:service/storage"}`. Display the referenced node's title when visible, and use the ID for filtering, sorting and grouping. A reference identifies the field value. It contributes no edge to a relation panel. Use a dedicated `pl:Edge` for membership, a dependency or another traversable relation. Indexed edges may also come from an explicit edge collection on the envelope or an embedded edge object on its source. Each explicit edge ID enters the index once.

A current-node view normally selects records with an active incoming membership edge to the selected scope. `ui:scopeEdges` selects the relation(s), `ui:scopeDirection` selects the direction relative to the scope, and `ui:scopeProperties` tests typed edge values. For example, this declaration selects only direct home members.

```json
{"ui:scope":"ui:currentNode","ui:scopeEdges":["scope"],"ui:scopeDirection":"in","ui:scopeProperties":{"home":true}}
```

Outgoing and bidirectional traversal are available for explicitly configured relations. `ui:scopeArchived` defaults to false for active edges and selects archived edges only when true. A resource is archived if it has `pl:archived: true`, `pl:active: false` or `pl:properties.archived: true`. `ui:scopeProperties` and `ui:scopeArchived` can also constrain relation panels.

A view requiring nested membership needs authorized scope closure from an adapter. The current compiler reports `unsupported_scope_selector` for `ui:scopeNested: true`. Set `ui:scopeNested: false` to select direct members when the ontology permits nesting, or when a second active membership hop is visible without a declared policy.

## Exposing a custom field

An ontology declaration determines a field's type. The adapter's local export policy determines whether its values reach the console. To expose a declared severity field on an `incident` type, configure the console instance with the exact type and field keys.

```sh
PLUG_CONSOLE_EXPORT_FIELDS='{"incident":["severity"]}'
```

Then include `"pl:fields.severity"` in the view's `ui:columns` or use it for grouping. In the effective ontology, `types.incident.fields.severity.type` must declare a supported datatype. Supported types are `string`, `enum`, `integer`/`int`, `number`, `boolean`, `strings`/`string_list`, `date`, `datetime`, `timestamp` and `node_ref`. The value must match the expected JSON shape. A node reference publishes an `@id` and a string list requires strings throughout. Invalid JSON or a non-object policy exports no custom fields. Within a valid policy object, each type requires its own list of field keys.

A UI edit selects fields from the published graph. The adapter publishes public schema identifiers and labels, datatypes, allowed enum values and declared field target types. The store’s source documents, opaque metadata, private defaults and guards stay on the Plug side of the export boundary.

## Navigation and declarations

| Resource | Main terms |
| --- | --- |
| `ui:Workspace` | `ui:title`, `ui:sidebar`, `ui:defaultView`, parameters and node pages. |
| `ui:Sidebar` / `ui:SidebarSection` | Ordered `ui:sections` and `ui:items` references. A dynamic section has `ui:dynamic` and `ui:sourceType`. |
| `ui:NavItem` | `ui:title`, optional `ui:icon`, `ui:view`, `ui:href`, optional `ui:count` and `ui:alternateViews`. A node template uses `ui:nodePage`, `ui:titleField` and `ui:hrefTemplate`. |
| `ui:View` | `ui:sourceType`, `ui:scope`, `ui:layout`, `ui:filter`, `ui:sort`, `ui:columns`, optional groups and sections. A source may be an array of types. `ui:currentNode` scopes a child view to the selected node. |
| `ui:NodePage` | `ui:sourceType`, `ui:titleField`, `ui:fields`, `ui:views`, `ui:relations` and `ui:actions`. The page uses the same layout contract for project, record and other types. |
| `ui:RelationPanel` | A panel declared in `ui:relations` has an ID, title, `ui:edge` and `ui:direction` (`in`, `out` or `both`). `pl:edges.effectiveBlocker` selects effective edges. `ui:otherAssertedEdges` admits other observed edge kinds, and `ui:excludeEdges` excludes the named kinds. |
| `ui:FieldPresentation` | Maps `ui:field` to `ui:widget` and `ui:label`. A column object can override the widget and label. Other columns can use just the field path. |
| `ui:Count` | A `ui:view` reference plus an optional `ui:section` or `ui:filter`. `ui:kind` defaults to `rows`. The special `unread` count uses browser-local read markers. |
| `ui:Parameter` | `ui:name`, `ui:datatype`, optional `ui:domainField`, `ui:default`, `ui:options` and `ui:optionSource`. Runtime values override defaults. |
| `ui:Action` | Describes a possible operation. Compiled actions have `enabled: false`. |

The default project navigation uses `"ui:hrefTemplate": "/p/{slug}"`. The renderer substitutes the node’s slug when it is unique among scope nodes, otherwise its canonical `@id`. A slug that collides with a canonical scope ID also uses the node’s canonical ID. Use `{@id}` to always include the exact canonical ID. Both substitutions encode the value as one URL path segment.

Scope routes resolve an exact `@id` first, then a unique slug, then a unique exact legacy name. An ambiguous slug or name opens the not-found page.

Layout spellings in the graph include `ui:list`, `ui:groupedList`, `ui:board`, `ui:bottleneckGrouping`, `ui:rollup` and `ui:feed`. Node pages use `ui:overview` or `ui:detail`. The compiler normalizes these names for the presentation layer.

`ui:ontology` browses published schema declarations. The default `ui:view/ontology` selects `pl:Ontology` at workspace scope. Each catalog resolves its own types, fields, workflows and statuses by ID. On a scoped route the compiler selects the catalog whose `pl:scope` names the selected node.

## Parameters from the domain graph

A parameter can take its default from a field on the domain graph envelope. The shipped `me` declaration reads `pl:me`.

```json
{"@id":"ui:param/me","@type":"ui:Parameter","ui:name":"me","ui:datatype":"schema:Text","ui:domainField":"pl:me","ui:source":"PLUG_CONSOLE_ME"}
```

The server trims and lowercases `PLUG_CONSOLE_ME` and publishes the result as `pl:me`, or null when unset. `ui:source` documents its origin. `ui:domainField` names the graph value the compiler actually reads. When a caller omits `me`, the compiler uses that field. If the field is absent or null, it falls back to the declaration's `ui:default`, if supplied. Explicit values win, including an empty string or null to clear the parameter. For example, `compileWorkspace(domain, ui, {me: 'maya'})` uses `maya` for this compilation even if the graph lists another person. Other parameters may bind a different graph field.

## Filters, sorts, groups and visibility

A filter compares a field with a value or tests a derived fact. For example, this matches open records waiting for the configured person. Namespace lookup is case-insensitive and trims the value.

```json
{"ui:all":[{"ui:derived":"open"},{"ui:field":"pl:labels","ui:labelNamespace":"waiting","ui:eq":"$me"}]}
```

- Combine filters with `ui:all`, `ui:any` and `ui:not`. Select a field with `ui:field`, `ui:path` or `ui:property`. Use `ui:derived` for a computed name such as `lifecycle`, `ready`, `recordedWorking`, `stalled`, `effectiveBlocked` or `markedBlocked`.
- Use `ui:eq`, `ui:eqFolded`, `ui:neq`, `ui:in`, `ui:notIn`, `ui:lt`, `ui:lte`, `ui:gt`, `ui:gte`, `ui:exists`, `ui:contains`, `ui:containsPrefix`, `ui:containsTemplate` or `ui:withinDays`. A string like `"$me"` supplies a parameter value. A template such as `"waiting:{me}"` interpolates the value. `ui:eqFolded` compares a string or any string member of an array ignoring case.
- Sort by an ordered array such as `["pl:fields.priority","-pl:lastActivity","pl:@id"]`. A leading minus means descending. Append an immutable ID when it should break ties.
- An ordered `ui:sections` array assigns matches to sections. `ui:exclusive: true` prevents a record claimed earlier from entering a later exclusive section. A section can specify its own filter and sort. `ui:requiresParameter` can hide the section or an embedded view when the parameter is absent. Use a positive integer `ui:limit` to set the initial number of rows and `ui:collapsed: true` for an initially folded section. The count includes the entire section.
- `ui:reason` selects a semantic reason token. `ui:reasonBy` is an ordered array of `{"ui:filter":…,"ui:value":…}` rules. The first matching rule overrides the default. The shipped declarations use tokens including `blockers`, `parent`, `owner`, `waiting-on-others`, `stale` and `marked-blocked`. An omitted token leaves the ordinary row behavior in place.
- `ui:groupBy` accepts a field, derived fact, edge relation, label namespace or group-selection parameter. `ui:groupOptions` maps each selectable `ui:value` and `ui:label` to a concrete grouping. A declaration can include `ui:aliases`, `ui:workspaceOnly`, ordering, value labels and an empty label. `ui:optionSource: "labelNamespaces"` on a parameter adds `ns:<namespace>` choices from records, with optional exclusions. The default UI assigns a row with multiple labels in a selected namespace to its first matching label.
- `ui:hideFilters` declares visibility rules. Each rule names its counter, gives a filter and names the preference that reveals its members via `ui:unlessParameter`. `ui:hiddenCounts` declares additional tallies independent of those toggles.

For example, this group choice uses a relation and retains a display label for unparented rows.

```json
{"ui:value":"parent","ui:label":"Parent","ui:groupBy":{"ui:relation":"parent-child","ui:direction":"in","ui:emptyLabel":"No parent"}}
```

The default All issues `done` toggle hides both terminal lifecycle states using one count.

```json
{"ui:name":"done","ui:unlessParameter":"showDone","ui:filter":{"ui:not":{"ui:derived":"open"}}}
```

A section can request a header summary with `ui:summary: "always"` or `"nonempty"`. The latter includes its summary only when the section contains rows. The compiler preserves declaration order.

## Collection panels

A view's optional `ui:collectionPanel` reads a collection from each node of `ui:sourceType`, or just the selected scope on a scoped route. `ui:field` names the collection and `ui:availableField` names the source's boolean coverage flag. `ui:titleField` and `ui:detailField` select paths inside each collection entry. `ui:title`, `ui:emptyText` and `ui:unknownText` supply the panel's strings.

The In progress declaration reads `pl:presence` where `pl:presenceOk` is true. On a live graph it retains rows from reporting scopes when other scopes are unavailable. Coverage is complete only when at least one scope was selected and every selected scope returned a collection.

## Relation panels

Use `ui:otherAssertedEdges: true` to include asserted link records beyond the named relation. The default Related panel also sets `ui:direction: "both"` and excludes blocks, conditional-blocks, scope, parent-child and milestone membership through `ui:excludeEdges`. Duplicate and custom links retain their actual relation in the emitted row.

Waiting on and Holding up select the derived effective-blocker relation in opposite directions. Waiting on exposes a numeric `hidden` from Plug's `blockedHidden`. A panel with a known endpoint ID outside the visible graph still includes its row with `node: null`. Panel counts include both rows and unnamed hidden endpoints.

## Project tiles, rollups and feeds

A project overview lists the child views it uses in `ui:views`. Its Blocked child uses `ui:scope: "ui:currentNode"`, `ui:tile: true` and `ui:opens: "blocked"`. Its Up next child uses the same scope, `ui:tile: false` and `ui:opens: "ready"`. The current scope's ID accompanies the destination.

A tile can set a destination preference using `ui:opensPrefs`. For example, the Closed in 14 days tile pairs `"ui:opens": "changes"` with `"ui:opensPrefs": {"changesKind": "closed"}` to open the project's closure events.

For a rollup, set `ui:sourceType` to the header type and `ui:rollup.ui:memberEdges` to the outgoing relations that identify its members. This release view reads the date, title and kind from typed fields on the header, selects portfolio releases, and sorts by recorded date.

```json
{
  "@id":"ui/view/releases","@type":"ui:View","ui:sourceType":{"@id":"pl:Release"},
  "ui:layout":"ui:rollup","ui:filter":{"ui:field":"pl:fields.visibility","ui:eq":"portfolio"},
  "ui:rollup":{"ui:memberEdges":["addresses"],"ui:due":"pl:fields.target_date",
    "ui:titleField":"pl:fields.display_name","ui:kindField":"pl:fields.release_kind"},
  "ui:sort":["pl:fields.target_date","pl:@id"]
}
```

The default graph also declares `ui:labelField`, `ui:labelNamespace` and `ui:headerFilter` to combine `milestone:` label memberships and parent-child edges. `ui:closedAt` supplies the member date for recent closure counts and projected pace. `ui:memberView` selects the columns and sort for the member list in a detail. `ui:labelKind`, `ui:parentKind` and `ui:kindOrder` label and rank the summaries. Sort by ordinary header fields or the special `ui:rollup/kindRank`, `ui:rollup/closed`, `ui:rollup/labelOrder` and `ui:rollup/progress`. Label order compares the numbered labels of the configured label kind naturally.

Bottleneck views declare the grouping edge through `ui:groupBy`. For example, `{"ui:relation":"impedes","ui:direction":"in"}` groups a member by the sources of its incoming impedes edges. `ui:groupSort` orders the groups, while `ui:sort` orders rows within each group. The shipped Blocked view uses the effective-blocker relation. An asserted dependency alone does not enter that view.

Feeds select change resources. The compiler returns a normalized `rawEvents` list for read accounting and an `events` list for display after the selected kind and comment merging. The project Recent changes child sets `ui:mergeComments: false` to display individual events across all kinds. The two lists can have different lengths. Field changes include the exported key (`pl:field`), human-readable label (`pl:fieldLabel`), and typed `pl:from` and `pl:to` values. The adapter uses the field’s declared label when available and humanizes the key otherwise. Close history can refine an observed closure while preserving earlier closure cycles on the same record.

## Customize a layout and add a navigation item

In the shipped Incident/Team fixture, locate `ui:view/incidents` in `fixtures/ui-alternate.jsonld`. Replace its `ui:layout` and add its grouping as follows. Keep its existing filter, sort and columns. Its two active incidents then appear in critical and high severity columns.

```json
{"ui:layout":"ui:board","ui:groupBy":"pl:severity"}
```

To label the same columns with different text, keep the `ui:board` layout and replace the string `ui:groupBy` value with this object. The group keys remain `critical` and `high`.

```json
{"ui:field":"pl:severity","ui:valueLabels":{"critical":"Page now","high":"Next response"}}
```

To add an entry to an existing section, add this resource to the same fixture's `@graph`, then append `{"@id":"ui:nav/severity"}` to the `ui:items` array of `ui/sidebar/incidents`. It opens the existing `ui:view/incident-board` declaration.

```json
{"@id":"ui:nav/severity","@type":"ui:NavItem","ui:title":"By severity","ui:view":{"@id":"ui:view/incident-board"},"ui:href":"/severity"}
```

The same two edits work in a console UI file using its own declared types and field paths. For example, `ui/view/ready` in `ui/default.jsonld` can use `ui:board` with `ui:groupBy` set to `pl:fields.priority`. Only the configuration file changes.

## Reload and validation

`PLUG_CONSOLE_UI` selects a regular file of at most 4 MiB beneath the trusted UI directory. That directory defaults to the checkout’s `ui/`. An instance with a separate configuration directory can set `PLUG_CONSOLE_UI_ROOT` accordingly. Symlinked files and path components are rejected.

Saving the configured file triggers an SSE `ui-graph` update. The server verifies the file shape and IDs. A syntax error or duplicate ID retains the last good configuration, emits `ui-error` and exposes its error message. Restoring the identical valid bytes clears the error at the same revision. Responses, including conditional 304 responses, remain private and carry `Cache-Control: private, no-store`. The browser compiles a valid file against the current domain ontology. Validation includes types, layouts, field paths, nested group options and hide/section/reason filters. A misspelled field produces `unknown_field` with its declaration ID, value and path, for example `groupOptions[0].groupBy`. A valid field on an empty source type remains usable through its ontology declaration.

[View models and validation examples](view-models.md) · [Adapter boundary and typed-scope cutover](scope-adapter.md) · [Incident/Team fixture](../fixtures/ui-alternate.jsonld)
